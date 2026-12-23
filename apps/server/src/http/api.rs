//! Every /api route, /health and /mcp. Port of handleApi in server/index.mjs.
use super::{Ctx, DEFAULT_BODY, add_header, assets, is_websocket_upgrade, json_response, live};
use crate::{
    access,
    ai::{self, ChatRequest, Context},
    error::{Error, Result},
    model::*,
    mcp, now_ms, selection, store,
};
use axum::{
    body::Body,
    extract::{FromRequestParts, ws::WebSocketUpgrade},
    response::Response,
};
use bytes::Bytes;
use http::{HeaderValue, StatusCode, header};
use serde_json::{Map, Value, json};
use std::convert::Infallible;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;


fn ok(body: Value) -> Result<Response> {
    Ok(json_response(200, &body))
}
fn reply(status: u16, body: Value) -> Result<Response> {
    Ok(json_response(status, &body))
}
fn refuse(status: u16, message: &str) -> Result<Response> {
    reply(status, json!({"error": message}))
}
fn no_route(cx: &Ctx<'_>) -> Result<Response> {
    refuse(404, &format!("No route for {} {}", cx.info.method, cx.info.path))
}

fn string<'a>(body: &'a Value, key: &str) -> Option<&'a str> {
    body.get(key).and_then(Value::as_str)
}

/// `"edit"` (default) or `"view"`.
fn parse_role(body: &Value) -> Result<Option<String>> {
    match body.get("role") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(role)) if role == "edit" || role == "view" => Ok(Some(role.clone())),
        Some(_) => Err(Error::bad("Role must be \"edit\" or \"view\"")),
    }
}

fn valid_email(email: &str) -> bool {
    if email.len() > 254 || email.chars().any(char::is_whitespace) {
        return false;
    }
    let Some((local, domain)) = email.split_once('@') else { return false };
    let has_inner_dot = domain.char_indices().any(|(at, c)| c == '.' && at > 0 && at + 1 < domain.len());
    !local.is_empty() && !domain.contains('@') && has_inner_dot
}

/// Hosted members run the assistant on their own keys; the operator's keys stay owner-only.
fn assistant_allowed(cx: &Ctx<'_>, access: &Access) -> bool {
    access.owner || (cx.app.config.hosted && access.user_id.is_some())
}

/// Whose keys are used when Quanta runs on one person's own computer, without accounts.
const LOCAL_OWNER: &str = "local";

fn assistant_context(cx: &Ctx<'_>, access: &Access) -> Context {
    let hosted = cx.app.config.hosted;
    Context {
        local: !hosted && cx.info.is_local(),
        keys: match (&access.user_id, hosted) {
            (Some(user), true) => cx.app.connections.credentials(user),
            (_, false) if access.owner => cx.app.connections.credentials(LOCAL_OWNER),
            _ => Default::default(),
        },
        shared: access.owner,
    }
}

fn session_cookie(name: &str, value: &str, secure: bool) -> Result<String> {
    // Only what we generated ever goes into a cookie; never let a value add attributes.
    if value.is_empty() || !value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~' | '+' | '/' | '=')) {
        return Err(Error::forbidden("Open a valid folder invitation to access this workspace"));
    }
    Ok(format!("{name}={value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000{}", if secure { "; Secure" } else { "" }))
}

/// The asset file name when the path points below /assets, else None.
pub fn asset_name(path: &str) -> Result<Option<String>> {
    let parts = assets::clean_path(path)?;
    Ok((parts.first().map(String::as_str) == Some("assets")).then(|| parts[1..].join("/")))
}

/// /assets/<name>: CSP sandbox so an uploaded SVG or PDF never runs script with workspace cookies.
pub async fn asset(cx: &mut Ctx<'_>, name: &str, head: bool) -> Result<Response> {
    let app = cx.app.clone();
    let index = app.store.index();
    let access = access::access_for(&app, &cx.info, &index)?;
    let mut response = asset_response(cx, &index, &access, name, head).await?;
    response.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("sandbox; default-src 'none'; style-src 'unsafe-inline'"));
    Ok(response)
}

async fn asset_response(cx: &Ctx<'_>, index: &Index, access: &Access, name: &str, head: bool) -> Result<Response> {
    let path = (!name.is_empty() && !name.contains('/')).then(|| cx.app.store.asset_path(name)).flatten();
    let Some(path) = path else { return Ok(assets::not_found(false)) };
    if !cx.st.uploads.allowed(cx.app, index, access, name).await {
        return Err(Error::forbidden("Asset access denied"));
    }
    let Ok(file) = tokio::fs::File::open(&path).await else { return Ok(assets::not_found(true)) };
    let Ok(metadata) = file.metadata().await else { return Ok(assets::not_found(true)) };
    // File names are content hashes, so name and length identify the bytes.
    let etag = format!("\"{name}-{:x}\"", metadata.len());
    let mut response = Response::new(Body::empty());
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(assets::mime_for(name)));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    if let Ok(value) = HeaderValue::from_str(&etag) {
        headers.insert(header::ETAG, value);
    }
    if assets::etag_matches(cx.header("if-none-match"), &etag) {
        *response.status_mut() = StatusCode::NOT_MODIFIED;
        return Ok(response);
    }
    response.headers_mut().insert(header::CONTENT_LENGTH, HeaderValue::from(metadata.len()));
    if !head {
        *response.body_mut() = Body::from_stream(tokio_util::io::ReaderStream::new(file));
    }
    Ok(response)
}

// -------------------------------------------------------------------- MCP

/// MCP over HTTP: a personal token acts as its account; without one only the owner may call it.
pub async fn mcp(cx: &mut Ctx<'_>) -> Result<Response> {
    let app = cx.app.clone();
    let index = app.store.index();
    let bearer = cx.header("authorization").and_then(|v| {
        let (scheme, token) = v.split_once(' ')?;
        (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty() && !token.contains(char::is_whitespace)).then(|| token.to_string())
    });
    let in_path = cx.info.path.strip_prefix("/mcp/").filter(|t| !t.is_empty() && !t.contains('/')).map(str::to_string);
    let mcp_access = match bearer.or(in_path) {
        Some(token) => {
            let user = if app.config.hosted { app.connections.user_for_token(&token) } else { None };
            let Some(user) = user else {
                let mut response = json_response(401, &json!({"error": "This MCP connection is invalid or was revoked", "requestId": cx.id}));
                add_header(&mut response, header::WWW_AUTHENTICATE, "Bearer");
                return Ok(response);
            };
            app.auth.access_for_user(&user, &index)?
        }
        None if cx.info.path != "/mcp" => return Err(Error::not_found("Not found")),
        None => {
            access::require_owner(&access::access_for(&app, &cx.info, &index)?)?;
            Access::owner()
        }
    };
    let origin = cx.info.origin.clone();
    let mut response = if cx.method() == "OPTIONS" {
        let mut response = Response::new(Body::empty());
        *response.status_mut() = StatusCode::NO_CONTENT;
        add_header(&mut response, header::ACCESS_CONTROL_ALLOW_METHODS, "POST, GET, DELETE, OPTIONS");
        add_header(&mut response, header::ACCESS_CONTROL_ALLOW_HEADERS, "content-type, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name");
        add_header(&mut response, header::ACCESS_CONTROL_EXPOSE_HEADERS, "mcp-session-id");
        response
    } else {
        mcp_call(cx, &mcp_access).await?
    };
    if let Some(origin) = origin {
        add_header(&mut response, header::ACCESS_CONTROL_ALLOW_ORIGIN, &origin);
    }
    if !response.headers().contains_key(header::ACCESS_CONTROL_EXPOSE_HEADERS) {
        add_header(&mut response, header::ACCESS_CONTROL_EXPOSE_HEADERS, "mcp-session-id");
    }
    Ok(response)
}

fn rpc_error(status: u16, code: i32, message: &str) -> Response {
    json_response(status, &json!({"jsonrpc": "2.0", "error": {"code": code, "message": message}, "id": null}))
}

/// Stateless JSON transport: one POST is one JSON-RPC message or batch.
async fn mcp_call(cx: &mut Ctx<'_>, access: &Access) -> Result<Response> {
    if cx.method() != "POST" {
        let mut response = rpc_error(405, -32000, "Method not allowed.");
        add_header(&mut response, header::ALLOW, "POST, OPTIONS");
        return Ok(response);
    }
    if !cx.header("content-type").unwrap_or("").to_ascii_lowercase().starts_with("application/json") {
        return Ok(rpc_error(415, -32000, "Unsupported Media Type: Content-Type must be application/json"));
    }
    let raw = cx.raw_body(4 * 1024 * 1024).await?;
    let Some(message) = super::parse_json(raw).await else { return Ok(rpc_error(400, -32700, "Parse error: Invalid JSON")) };
    let id = || message.get("id").cloned().unwrap_or(Value::Null);
    let named = mcp::request_version(&message).map(str::to_string);
    if let Some(header) = cx.header("mcp-protocol-version") {
        if !mcp::known_version(header) {
            return Ok(json_response(400, &mcp::unsupported_version(id(), header)));
        }
        if named.as_deref().is_some_and(|named| named != header && mcp::known_version(named)) {
            let error = json!({"jsonrpc": "2.0", "id": id(), "error": {"code": mcp::HEADER_MISMATCH, "message": "Header mismatch: MCP-Protocol-Version differs from the version in _meta"}});
            return Ok(json_response(400, &error));
        }
    }
    match mcp::handle(cx.app, access, message).await {
        Some(answer) => {
            let status = match answer.pointer("/error/code").and_then(Value::as_i64) {
                Some(mcp::UNSUPPORTED_VERSION) => 400,
                // Clients that name the version in each request are told with the status too.
                Some(-32601) if named.is_some() => 404,
                _ => 200,
            };
            Ok(json_response(status, &answer))
        }
        None => {
            let mut response = Response::new(Body::empty());
            *response.status_mut() = StatusCode::ACCEPTED;
            Ok(response)
        }
    }
}

// -------------------------------------------------------------------- API

pub async fn route(cx: &mut Ctx<'_>) -> Result<Response> {
    let app = cx.app.clone();
    let path = cx.info.path.clone();
    let method = cx.info.method.clone();
    let hosted = app.config.hosted;
    let segments: Vec<String> = path.split('/').filter(|s| !s.is_empty()).map(str::to_string).collect();
    let seg = |n: usize| segments.get(n).map(String::as_str);
    let index = app.store.index();

    if let Some(action) = path.strip_prefix("/api/auth/") {
        let body = if hosted && method == "POST" && action != "logout" { cx.json_body(4096).await? } else { json!({}) };
        let answer = app.auth.handle(action, &cx.info, body, &index).await?;
        if method == "POST" {
            app.live.workspace_changed(cx.st.backend.as_ref());
        }
        let mut response = json_response(200, &answer.body);
        if let Some(cookie) = answer.cookie {
            add_header(&mut response, header::SET_COOKIE, &cookie);
        }
        return Ok(response);
    }
    if hosted && path == "/health" && method == "GET" && app.auth.current_user(&cx.info).is_none() {
        return ok(json!({"ok": true}));
    }
    if path == "/api/access" && method == "POST" {
        if hosted {
            return refuse(401, "Sign in to accept this invitation");
        }
        let body = cx.json_body(2048).await?;
        let secure = cx.secure();
        if let Some(owner) = body.get("owner") {
            let matches = owner.as_str().is_some_and(|token| access::owner_token_matches(&app, token));
            let cookie = if matches { session_cookie("quanta_owner", owner.as_str().unwrap_or_default(), secure).ok() } else { None };
            let Some(cookie) = cookie else { return refuse(403, "This owner link is invalid or has expired") };
            let mut response = json_response(200, &json!({"owner": true}));
            add_header(&mut response, header::SET_COOKIE, &cookie);
            return Ok(response);
        }
        let token = string(&body, "token").unwrap_or_default();
        let granted = access::invitation_access(&index, token)?;
        let cookie = session_cookie("quanta_folder", token, secure)?;
        let mut response = json_response(200, &serde_json::to_value(&granted)?);
        add_header(&mut response, header::SET_COOKIE, &cookie);
        return Ok(response);
    }
    if path == "/api/access" && method == "DELETE" {
        let mut response = json_response(200, &json!({"ok": true}));
        add_header(&mut response, header::SET_COOKIE, "quanta_folder=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
        add_header(&mut response, header::SET_COOKIE, "quanta_owner=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
        return Ok(response);
    }

    let access = access::access_for(&app, &cx.info, &index)?;

    if path == "/health" || path == "/api/health" {
        return health(cx, &access);
    }

    // Who can reach this server. Accounts mode is deployed, not switched from the app.
    if path == "/api/sharing" && !hosted && (method == "GET" || method == "POST") {
        return sharing_route(cx, &access).await;
    }

    if path == "/api/events" && method == "GET" {
        return events(cx, &access, &index).await;
    }
    if path == "/api/workspace" && method == "GET" {
        return ok(access::visible_workspace(&index, &access));
    }
    if path == "/api/trash" && method == "GET" {
        access::require_owner(&access)?;
        return ok(json!({"boards": app.store.deleted_boards().await?}));
    }
    if path == "/api/presence" && method == "POST" {
        let body = cx.json_body(512 * 1024).await?;
        access::require_board(&index, &access, string(&body, "boardId").unwrap_or_default())?;
        if body.get("clientId").is_none_or(|id| id.is_null() || id.as_str() == Some("")) {
            return refuse(400, "clientId required");
        }
        return refuse(426, "Send presence through the board WebSocket");
    }
    if path == "/api/assets" && method == "POST" {
        access::require_edit(&access)?;
        let content_type = cx.header("content-type").unwrap_or("").to_string();
        let bytes = cx.raw_body(40 * 1024 * 1024).await?;
        let owner_key = access.user_id.as_deref().or(access.invitation_id.as_deref()).unwrap_or_default();
        if !access.owner && !cx.st.uploads.within_limit(owner_key, bytes.len() as u64) {
            return refuse(429, "That is a lot of files at once. Try again in an hour.");
        }
        let asset = app.store.save_asset(&bytes, &content_type).await?;
        if !access.owner {
            cx.st.uploads.remember(owner_key, string(&asset, "url").unwrap_or_default());
        }
        return ok(asset);
    }
    if path == "/api/search" && method == "GET" {
        let allowed: Vec<String> = index.boards.iter().filter(|b| access::can_board(&index, &access, &b.id)).map(|b| b.id.clone()).collect();
        let hits = app.store.search(cx.param("q").unwrap_or(""), 40, Some(&allowed)).await?;
        return ok(json!({"hits": hits}));
    }

    if path == "/api/folders" && method == "POST" {
        access::require_owner(&access)?;
        let body = cx.json_body(8 * 1024).await?;
        return ok(app.store.create_folder(string(&body, "name").unwrap_or(""), string(&body, "parentId")).await?);
    }
    if seg(0) == Some("api") && seg(1) == Some("folders") && seg(2).is_some() {
        access::require_owner(&access)?;
        let id = segments[2].clone();
        if seg(3) == Some("invitations") {
            return folder_invitations(cx, &index, &id, seg(4)).await;
        }
        if method == "PATCH" {
            let patch = cx.json_body(8 * 1024).await?;
            return ok(app.store.patch_folder(&id, patch).await?.unwrap_or_else(|| json!({})));
        }
        if method == "DELETE" {
            app.store.delete_folder(&id).await?;
            return ok(json!({"ok": true}));
        }
    }

    if path == "/api/boards" && method == "POST" {
        return create_board(cx, &index, &access).await;
    }
    if seg(0) == Some("api") && seg(1) == Some("boards") && seg(2).is_some() {
        let id = segments[2].clone();
        if seg(3) == Some("restore") && method == "POST" {
            access::require_owner(&access)?;
            return match app.store.restore_board(&id).await? {
                Some(board) => ok(serde_json::to_value(&*board)?),
                None => refuse(404, "Deleted board not found"),
            };
        }
        access::require_board(&index, &access, &id)?;
        if seg(3) == Some("invitations") {
            return board_invitations(cx, &index, &access, &id, seg(4)).await;
        }
        if seg(3) == Some("links") && (method == "POST" || method == "DELETE") {
            access::require_edit_board(&index, &access, &id)?;
            let body = cx.json_body(2048).await?;
            let target = string(&body, "targetId").unwrap_or_default();
            access::require_edit_board(&index, &access, target)?;
            app.store.set_link(&id, target, method == "POST").await?;
            return ok(json!({"ok": true}));
        }
        if seg(3) == Some("markdown") && method == "GET" {
            let Some(board) = app.store.board(&id).await? else { return refuse(404, "Board not found") };
            let mut response = Response::new(Body::from(store::board_to_markdown(&board)));
            response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/markdown; charset=utf-8"));
            return Ok(response);
        }
        if method == "GET" && segments.len() == 3 {
            return match app.store.board(&id).await? {
                Some(board) => board_json(&board).await,
                None => refuse(404, "Board not found"),
            };
        }
        if seg(3) == Some("ops") && method == "POST" {
            access::require_edit_board(&index, &access, &id)?;
            let body = cx.json_body(24 * 1024 * 1024).await?;
            let ops = body.get("ops").cloned().unwrap_or_else(|| json!({}));
            return match app.store.apply_ops(&id, ops, string(&body, "clientId").map(str::to_string)).await? {
                Some(result) => ok(result),
                None => refuse(404, "Board not found"),
            };
        }
        if method == "PUT" && segments.len() == 3 {
            access::require_edit_board(&index, &access, &id)?;
            let body = cx.json_body(24 * 1024 * 1024).await?;
            let doc = body.get("doc").cloned().unwrap_or_else(|| json!({}));
            return match app.store.save_board(&id, doc, string(&body, "clientId").map(str::to_string)).await? {
                Some(saved) => ok(json!({"rev": saved.rev})),
                None => refuse(404, "Board not found"),
            };
        }
        if method == "PATCH" && segments.len() == 3 {
            access::require_edit_board(&index, &access, &id)?;
            let patch = cx.json_body(16 * 1024).await?;
            if let Some(folder) = patch.get("folderId") {
                access::require_edit_folder(&index, &access, folder.as_str())?;
            }
            return match app.store.patch_board(&id, patch).await? {
                Some(saved) => ok(saved),
                None => refuse(404, "Board not found"),
            };
        }
        if method == "DELETE" && segments.len() == 3 {
            access::require_owner(&access)?;
            app.store.delete_board(&id).await?;
            return ok(json!({"ok": true}));
        }
    }

    if path == "/api/run" && method == "POST" {
        access::require_owner(&access)?;
        if hosted {
            return refuse(403, "Hosted code cards run in your browser");
        }
        if !cx.info.is_local() && !app.config.remote_run {
            return refuse(403, "Code execution is limited to this machine");
        }
        let body = cx.json_body(1024 * 1024).await?;
        let lang = string(&body, "lang").unwrap_or("");
        if !app.exec.available().get(lang).copied().unwrap_or(false) {
            return refuse(400, &format!("{} is not available here", if lang.is_empty() { "that language" } else { lang }));
        }
        return ok(app.exec.run(lang, string(&body, "code").unwrap_or("")).await?);
    }

    if path == "/api/ai/providers" && method == "GET" {
        if !assistant_allowed(cx, &access) {
            return ok(json!({"available": false, "providers": []}));
        }
        let context = assistant_context(cx, &access);
        if cx.param("refresh").is_some() && !hosted && cx.info.is_local() {
            app.ai.refresh_providers().await;
        }
        return ok(app.ai.status(&context));
    }

    if path == "/api/connections" || path.starts_with("/api/connections/") {
        return connections(cx, &access, seg(2), seg(3)).await;
    }

    if path == "/api/ai" && method == "POST" {
        return assistant(cx, &index, &access).await;
    }

    // What the person has selected, for an assistant that works beside them over MCP.
    if path == "/api/selection" && method == "POST" {
        let body = cx.json_body(4 * 1024 * 1024).await?;
        let board_id = string(&body, "boardId").unwrap_or_default().to_string();
        if !access::can_board(&index, &access, &board_id) {
            return refuse(404, "No such board");
        }
        selection::set(selection::key(access.user_id.as_deref(), &board_id), selection::parse(&body));
        return ok(json!({ "ok": true }));
    }

    no_route(cx)
}

/// A board as JSON. Large boards are serialized off the async threads.
async fn board_json(board: &std::sync::Arc<Board>) -> Result<Response> {
    let board = board.clone();
    let bytes = tokio::task::spawn_blocking(move || serde_json::to_vec(&*board)).await.map_err(|e| Error::internal(e.to_string()))??;
    let mut response = Response::new(Body::from(bytes));
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

fn health(cx: &Ctx<'_>, access: &Access) -> Result<Response> {
    let app = cx.app;
    let hosted = app.config.hosted;
    // Python runs as a process on this machine, so only this machine (or an
    // explicitly trusted LAN) may use it; everyone else runs Python in-browser.
    let local = !hosted && access.owner && (cx.info.is_local() || app.config.remote_run);
    let runtimes: Map<String, Value> = app.exec.available().into_iter().map(|(lang, ok)| {
        let visible = ok && (lang == "javascript" || local);
        (lang, Value::Bool(visible))
    }).collect();
    let sharing = app.sharing.get();
    ok(json!({
        "ok": true,
        "runtimes": runtimes,
        "ai": if assistant_allowed(cx, access) { app.ai.status(&assistant_context(cx, access)) } else { json!({"available": false, "providers": []}) },
        "mcp": "/mcp",
        "clients": app.live.client_count(),
        // Guests have no use for this computer's addresses on its own network.
        "lan": sharing.filter(|_| access.owner).map(|s| s.lan_urls()).unwrap_or_default(),
        "shared": policy_is_shared(cx),
        "hosted": hosted,
        "publicUrl": if hosted { Value::String(app.config.public_url.clone()) } else { Value::Null },
        // The owner builds invitation links on localhost; they must use the tunnel address.
        "tunnelUrl": if !hosted && access.owner { sharing.and_then(|s| s.tunnel_url()).map_or(Value::Null, Value::String) } else { Value::Null },
        "version": crate::VERSION,
    }))
}

fn policy_is_shared(cx: &Ctx<'_>) -> bool {
    super::policy::is_wildcard(&cx.st.policy.bind_host())
}

async fn sharing_route(cx: &mut Ctx<'_>, access: &Access) -> Result<Response> {
    access::require_owner(access)?;
    let Some(sharing) = cx.app.sharing.get() else { return refuse(503, "Sharing is not available yet") };
    let local = cx.info.is_local();
    if cx.method() == "POST" {
        // Opening this computer to others: only from this computer, and only from our
        // own page (a cross-site form cannot send this header or content type).
        if !local {
            return refuse(403, "Change sharing from the computer running Quanta.");
        }
        let json_type = cx.header("content-type").unwrap_or("").to_ascii_lowercase().starts_with("application/json");
        if cx.header("x-quanta-request") != Some("sharing") || !json_type {
            return refuse(403, "Sharing can only be changed from the Quanta app.");
        }
        let body = cx.json_body(1024).await?;
        sharing.change(body).await?;
    }
    let mut status = sharing.status();
    let busy = !status["busy"].is_null();
    let reason = status["reason"].clone();
    if let Some(fields) = status.as_object_mut() {
        fields.insert("canControl".into(), Value::Bool(local && reason.is_null()));
        fields.insert("reason".into(), if local { reason } else { "Change sharing from the computer running Quanta.".into() });
    }
    reply(if cx.method() == "POST" && busy { 202 } else { 200 }, status)
}

/// Upgrades to a WebSocket for the live board, or answers 426 to a plain request.
async fn events(cx: &mut Ctx<'_>, access: &Access, index: &Index) -> Result<Response> {
    let board = cx.param("board").filter(|b| !b.is_empty()).map(str::to_string);
    if let Some(board) = &board {
        access::require_board(index, access, board)?;
    }
    if !is_websocket_upgrade(&cx.parts.headers, &cx.parts.method) {
        let mut response = json_response(426, &json!({"error": "Use a WebSocket connection for live events"}));
        add_header(&mut response, header::UPGRADE, "websocket");
        return Ok(response);
    }
    let app = cx.app.clone();
    if app.live.is_shutting_down() {
        return Err(Error::new(503, "Server shutting down"));
    }
    let id = cx.param("client").filter(|c| !c.is_empty()).map(str::to_string).unwrap_or_else(|| store::uid("c"));
    if id.chars().count() > 128 {
        return Err(Error::bad("Invalid client identity"));
    }
    let identity = access.identity();
    if app.live.identity_taken(&id, &identity) {
        return Err(Error::new(409, "Client identity is already in use"));
    }
    // An invited guest says once, when connecting, what to be called. Accounts keep their own name.
    let guest_name = cx.param("as").map(|name| name.trim().chars().take(40).collect::<String>()).filter(|name| !name.is_empty());
    let upgrade = WebSocketUpgrade::from_request_parts(&mut cx.parts, &()).await.map_err(|_| Error::bad("Invalid WebSocket handshake"))?;
    let join = live::Join { id, request: cx.info.clone(), board_id: board, guest_name, identity };
    let backend = cx.st.backend.clone();
    let conn = cx.conn.clone();
    let token = conn.as_ref().map(|c| c.token.clone()).unwrap_or_default();
    if let Some(conn) = &conn {
        conn.upgraded.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    Ok(upgrade
        .max_message_size(live::MAX_MESSAGE)
        .max_frame_size(live::MAX_MESSAGE)
        .on_upgrade(move |socket| async move { app.live.serve(backend, socket, join, token).await }))
}

async fn folder_invitations(cx: &mut Ctx<'_>, index: &Index, id: &str, invite: Option<&str>) -> Result<Response> {
    let app = cx.app.clone();
    let hosted = app.config.hosted;
    let Some(folder) = index.folders.iter().find(|f| f.id == id) else { return refuse(404, "Folder not found") };
    match cx.method() {
        "GET" => {
            let invitations = if hosted { app.auth.invitation_members(folder) } else { folder.invitations.iter().map(public_invitation).collect() };
            ok(json!({"invitations": invitations}))
        }
        "POST" => {
            let body = cx.json_body(2048).await?;
            let role = parse_role(&body)?;
            if hosted {
                let email = string(&body, "email").unwrap_or("").trim().to_lowercase();
                if !valid_email(&email) {
                    return refuse(400, "Enter the email address of the person you want to invite");
                }
                let name = string(&body, "name").filter(|n| !n.is_empty()).unwrap_or(&email).to_string();
                let invite = store::NewInvitation { name, email: Some(email), expires_at: Some((now_ms() + 7 * 86_400_000) as f64), role };
                return ok(app.store.create_invitation(id, invite).await?);
            }
            let invite = store::NewInvitation { name: string(&body, "name").unwrap_or("").to_string(), role, ..Default::default() };
            ok(app.store.create_invitation(id, invite).await?)
        }
        "DELETE" if invite.is_some() => {
            app.store.revoke_invitation(id, invite.unwrap_or_default()).await?;
            ok(json!({"ok": true}))
        }
        _ => no_route(cx),
    }
}

/// An invitation as the owner sees it: everything but the hash.
fn public_invitation(invitation: &Invitation) -> Value {
    let mut value = serde_json::to_value(invitation).unwrap_or(Value::Null);
    if let Some(fields) = value.as_object_mut() {
        fields.remove("hash");
    }
    value
}

/// Links to one board: GET lists, POST makes one, DELETE revokes one. Owner only.
async fn board_invitations(cx: &mut Ctx<'_>, index: &Index, access: &Access, id: &str, invite: Option<&str>) -> Result<Response> {
    access::require_owner(access)?;
    let app = cx.app.clone();
    if app.config.hosted {
        return refuse(409, "Invite people to a folder in accounts mode");
    }
    if !index.boards.iter().any(|b| b.id == id) {
        return refuse(404, "Board not found");
    }
    match cx.method() {
        "GET" => {
            let list: Vec<Value> = index.invitations.iter().filter(|i| i.board_id.as_deref() == Some(id)).map(public_invitation).collect();
            ok(json!({"invitations": list}))
        }
        "POST" => {
            let body = cx.json_body(2048).await?;
            let role = parse_role(&body)?;
            let name: String = string(&body, "name").map(str::trim).filter(|n| !n.is_empty()).unwrap_or("Guest").chars().take(80).collect();
            ok(app.store.create_board_invitation(id, store::NewInvitation { name, role, ..Default::default() }).await?)
        }
        "DELETE" if invite.is_some() => {
            app.store.revoke_board_invitation(id, invite.unwrap_or_default()).await?;
            ok(json!({"ok": true}))
        }
        _ => no_route(cx),
    }
}

async fn create_board(cx: &mut Ctx<'_>, index: &Index, access: &Access) -> Result<Response> {
    let mut body = cx.json_body(DEFAULT_BODY).await?;
    access::require_edit(access)?;
    let requested = match body.get("folderId") {
        None | Some(Value::Null) => None,
        Some(Value::String(id)) => Some(id.clone()),
        Some(_) => return Err(Error::bad("folderId must be a text")),
    };
    // A guest's boards go in their own folder; a single-board link cannot create boards.
    // Someone with several folders gets the first one they may change.
    let first_editable = || access.folder_ids.iter().flatten().find(|id| access::can_edit_folder(index, access, Some(id))).cloned();
    let folder = requested.or_else(|| if access.owner { None } else { first_editable().or_else(|| access.folder_id.clone()) });
    if !access.owner && access.board_id.is_some() {
        return Err(Error::forbidden("Folder access denied"));
    }
    access::require_edit_folder(index, access, folder.as_deref())?;
    let doc = body.get_mut("doc").map(Value::take);
    let new = store::NewBoard { name: string(&body, "name").map(str::to_string), folder_id: folder, doc };
    let board = cx.app.store.create_board(new).await?;
    ok(serde_json::to_value(&*board)?)
}

async fn connections(cx: &mut Ctx<'_>, access: &Access, kind: Option<&str>, id: Option<&str>) -> Result<Response> {
    let app = cx.app.clone();
    // Without accounts the keys belong to the owner, and are only ever typed on the computer itself.
    let local = !app.config.hosted && access.owner && cx.info.is_local();
    let user = if local { Some(LOCAL_OWNER.to_string()) } else { access.user_id.clone().filter(|_| app.config.hosted) };
    let Some(user) = user else {
        return Err(Error::forbidden(if app.config.hosted { "Assistant connections need a signed-in account" } else { "Connect an assistant on the computer Quanta runs on" }));
    };
    if local && kind == Some("tokens") {
        return no_route(cx);
    }
    let mcp_url = if local { format!("http://localhost:{}/mcp", app.config.port) } else { format!("{}/mcp", app.config.public_url) };
    let with_url = |mut list: Value| {
        if let Some(fields) = list.as_object_mut() {
            fields.insert("mcpUrl".into(), mcp_url.clone().into());
            if local {
                let program = std::env::current_exe().unwrap_or_default();
                let mut server = json!({"command": program.to_string_lossy(), "args": ["mcp"]});
                // Started by another program, `quanta mcp` looks in the usual place.
                if app.config.home != crate::config::default_home() {
                    server["env"] = json!({"QUANTA_HOME": app.config.home.to_string_lossy()});
                }
                fields.insert("program".into(), server);
            }
        }
        list
    };
    match (kind, id, cx.method()) {
        (None, _, "GET") => ok(with_url(app.connections.list(&user))),
        (Some("providers"), Some(provider), "PUT") => {
            let body = cx.json_body(4096).await?;
            if !crate::connections::BYO_PROVIDERS.contains(&provider) {
                return refuse(400, "Unknown provider");
            }
            let Some(key) = string(&body, "key") else { return refuse(400, "Paste the full API key") };
            let key = key.trim();
            let models = match app.ai.fetch_models(provider, key).await {
                Ok(models) => models,
                Err(error) => return refuse(400, key_failure(&error.message)),
            };
            app.connections.save_key(&user, provider, key, models).await?;
            ok(app.connections.list(&user))
        }
        (Some("providers"), Some(provider), "DELETE") => {
            app.connections.remove_key(&user, provider).await?;
            ok(app.connections.list(&user))
        }
        (Some("tokens"), None, "POST") => {
            let body = cx.json_body(1024).await?;
            // The token is shown once; only its hash is stored.
            let created = app.connections.create_token(&user, string(&body, "name")).await?;
            let mut list = with_url(app.connections.list(&user));
            if let Some(fields) = list.as_object_mut() {
                fields.insert("created".into(), created);
            }
            ok(list)
        }
        (Some("tokens"), Some(token), "DELETE") => {
            app.connections.revoke_token(&user, token).await?;
            ok(app.connections.list(&user))
        }
        _ => no_route(cx),
    }
}

/// What to tell a person whose provider key did not work.
fn key_failure(message: &str) -> &'static str {
    let lower = message.to_ascii_lowercase();
    let rejected = ["(401)", "(403)", "authentication", "invalid", "permission", "incorrect"].iter().any(|word| lower.contains(word));
    if rejected { "That provider rejected this key. Check it and try again." } else { "Could not reach the provider to check this key. Try again shortly." }
}

/// The assistant: NDJSON, one line per event, until it finishes or the browser leaves.
async fn assistant(cx: &mut Ctx<'_>, index: &Index, access: &Access) -> Result<Response> {
    if !assistant_allowed(cx, access) {
        return Err(Error::forbidden("Sign in to use the assistant"));
    }
    // A browser on another origin must never drive a logged-in local CLI.
    if let Some(origin) = cx.info.origin.clone() {
        let origin = origin.to_ascii_lowercase();
        let host = cx.info.host.trim().to_ascii_lowercase();
        let own = if cx.app.config.hosted {
            url::Url::parse(&cx.app.config.public_url).map(|u| u.origin().ascii_serialization()).unwrap_or_default()
        } else if cx.st.policy.host_allowed(&cx.info.hostname()) {
            format!("https://{host}")
        } else {
            String::new()
        };
        if origin != own && (cx.app.config.hosted || origin != format!("http://{host}")) {
            return refuse(403, "Assistant requests must come from this app");
        }
    }
    let body = cx.json_body(9 * 1024 * 1024).await?;
    let board_id = string(&body, "boardId").unwrap_or_default().to_string();
    access::require_edit_board(index, access, &board_id)?;
    let mut look = ai::context::Look::from_json(body.get("look"));
    // The 0.99 client sends its read-only flag outside the board context.
    look.teach |= body.get("tutor").and_then(Value::as_bool).unwrap_or(false);
    let request = ChatRequest {
        board_id,
        messages: body.get("messages").cloned().unwrap_or_else(|| json!([])),
        provider: string(&body, "provider").map(str::to_string),
        model: string(&body, "model").map(str::to_string),
        context: assistant_context(cx, access),
        look,
    };
    let (out, lines) = mpsc::channel::<Value>(64);
    let cancel = CancellationToken::new();
    let guard = cancel.clone().drop_guard();
    let app = cx.app.clone();
    tokio::spawn(async move {
        let failed = ai::chat(&app, request, out.clone(), cancel).await;
        if let Err(error) = failed {
            let _ = out.send(json!({"type": "error", "error": error.message})).await;
        }
    });
    // Dropping the response (the browser left) drops the guard and cancels the run.
    let lines = futures_util::stream::unfold((lines, guard), |(mut lines, guard)| async move {
        let line = lines.recv().await?;
        let mut text = serde_json::to_vec(&line).unwrap_or_default();
        text.push(b'\n');
        Some((Ok::<Bytes, Infallible>(Bytes::from(text)), (lines, guard)))
    });
    let mut response = Response::new(Body::from_stream(lines));
    response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/x-ndjson; charset=utf-8"));
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}
