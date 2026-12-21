//! Routing, request policy and every /api route. Port of server/index.mjs.
//!
//! Every request goes through one pipeline: request id, Host/Origin/Sec-Fetch policy,
//! then MCP, the JSON API, or static files. Errors become JSON with the request id;
//! a 5xx is logged with that id and answered "Internal server error".
pub mod api;
pub mod assets;
pub mod live;
pub mod policy;

use crate::{App, error::{Error, Result}, model::*};
use axum::{
    Router,
    body::Body,
    extract::{ConnectInfo, Request, State},
    response::Response,
};
use bytes::Bytes;
use futures_util::FutureExt;
use http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header, request::Parts};
use http_body_util::{BodyExt, Limited};
use serde_json::{Value, json};
use std::{net::SocketAddr, panic::AssertUnwindSafe, sync::{Arc, atomic::AtomicBool}, time::Duration};
use tokio_util::sync::{CancellationToken, DropGuard};

pub use policy::Policy;

/// The default limit for a JSON body.
pub const DEFAULT_BODY: usize = 12 * 1024 * 1024;
/// Whole-request limit for reading a body, like the old server's request timeout.
const BODY_TIMEOUT: Duration = Duration::from_secs(30);

/// What the server knows about the connection a request arrived on. server.rs
/// adds it to every request; without it (tests that use another server) the peer
/// comes from axum's ConnectInfo.
#[derive(Clone)]
pub struct Conn {
    pub peer: SocketAddr,
    /// Accepted on the listener that only internet links use.
    pub public: bool,
    /// Cancelled when the connection must be dropped (sharing went back to local).
    pub token: CancellationToken,
    /// Set when the socket becomes a WebSocket: the live hub then owns it.
    pub upgraded: Arc<AtomicBool>,
}

pub struct HttpState {
    pub app: App,
    pub policy: Arc<Policy>,
    pub statics: assets::Statics,
    pub uploads: assets::Uploads,
    pub backend: Arc<dyn live::Backend>,
    /// Stops the live hub's store listener when the router is dropped.
    _live: DropGuard,
}

/// The complete application, ready to be served on any listener. Handlers read
/// the peer address from the `Conn` extension, or axum's ConnectInfo<SocketAddr>.
pub fn router(app: App) -> Router {
    let policy = Arc::new(Policy::new(&app.config));
    router_with(app, policy)
}

/// Like `router`, with a policy the caller keeps hold of (sharing changes it while running).
pub fn router_with(app: App, policy: Arc<Policy>) -> Router {
    let backend: Arc<dyn live::Backend> = Arc::new(live::AppBackend(app.clone()));
    let stop = CancellationToken::new();
    if tokio::runtime::Handle::try_current().is_ok() {
        // Subscribe now, not when the task first runs, so no early event is missed.
        let (hub_app, hub_backend, hub_stop, events) = (app.clone(), backend.clone(), stop.clone(), backend.subscribe());
        tokio::spawn(async move { hub_app.live.run(hub_backend, events, hub_stop).await });
    }
    let state = Arc::new(HttpState {
        app,
        policy,
        statics: assets::Statics::new(),
        uploads: assets::Uploads::default(),
        backend,
        _live: stop.drop_guard(),
    });
    Router::new().fallback(entry).with_state(state)
}

async fn entry(State(state): State<Arc<HttpState>>, request: Request) -> Response {
    handle(&state, request).await
}

pub fn text_header(headers: &HeaderMap, name: impl http::header::AsHeaderName) -> Option<&str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

/// A JSON response. API replies are never cached.
pub fn json_response(status: u16, body: &Value) -> Response {
    let mut response = Response::new(Body::from(serde_json::to_vec(body).unwrap_or_default()));
    *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub fn add_header(response: &mut Response, name: HeaderName, value: &str) {
    if let Ok(value) = HeaderValue::from_str(value) {
        response.headers_mut().append(name, value);
    }
}

fn error_response(error: &Error, id: &str, info: &RequestInfo) -> Response {
    let status = if (400..600).contains(&error.status) { error.status } else { 500 };
    let message = if status >= 500 {
        eprintln!("{}", json!({"requestId": id, "method": info.method, "path": info.path, "error": error.message}));
        "Internal server error".to_string()
    } else {
        error.message.clone()
    };
    json_response(status, &json!({"error": message, "requestId": id}))
}

/// Added by nginx, Caddy, ngrok, cloudflared and the like. A browser cannot send them to
/// this server by itself, so the person at this computer never has them.
const PROXY_HEADERS: [&str; 7] = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "forwarded", "cf-connecting-ip", "via"];

fn request_info(parts: &Parts, peer: Option<SocketAddr>, public: bool) -> RequestInfo {
    let get = |name: &str| text_header(&parts.headers, name).map(str::to_string);
    let host = get("host").or_else(|| parts.uri.authority().map(|a| a.to_string())).unwrap_or_default();
    let cookie = parts.headers.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok()).collect::<Vec<_>>().join("; ");
    RequestInfo {
        method: parts.method.as_str().to_string(),
        path: parts.uri.path().to_string(),
        host,
        origin: get("origin"),
        cookie,
        sec_fetch_site: get("sec-fetch-site"),
        sec_fetch_mode: get("sec-fetch-mode"),
        sec_fetch_dest: get("sec-fetch-dest"),
        // Internet links are always HTTPS, and not every tunnel says so.
        forwarded_proto: if public { Some("https".into()) } else { get("x-forwarded-proto") },
        forwarded_for: parts.headers.get_all("x-forwarded-for").iter().next_back()
            .and_then(|value| value.to_str().ok()?.rsplit(',').next()?.trim().parse().ok()),
        remote: peer.map(|addr| addr.ip()),
        public,
        proxied: PROXY_HEADERS.iter().any(|name| parts.headers.contains_key(*name)),
    }
}

/// Everything a route handler needs, with the body still unread.
pub struct Ctx<'a> {
    pub st: &'a HttpState,
    pub app: &'a App,
    pub id: &'a str,
    pub info: RequestInfo,
    pub parts: Parts,
    pub query: Vec<(String, String)>,
    pub conn: Option<Conn>,
    /// In a Mutex only so a `&Ctx` can be held across an await.
    body: std::sync::Mutex<Option<Body>>,
}

impl Ctx<'_> {
    pub fn method(&self) -> &str {
        &self.info.method
    }
    pub fn param(&self, name: &str) -> Option<&str> {
        self.query.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        text_header(&self.parts.headers, name)
    }
    pub fn secure(&self) -> bool {
        self.info.forwarded_proto.as_deref() == Some("https")
    }

    /// The whole body, at most `limit` bytes (413 beyond that).
    pub async fn raw_body(&mut self, limit: usize) -> Result<Bytes> {
        let declared = self.header("content-length").and_then(|v| v.parse::<usize>().ok());
        if declared.is_some_and(|length| length > limit) {
            return Err(Error::new(413, "Payload too large"));
        }
        let body = self.body.get_mut().map_or(None, Option::take).unwrap_or_else(Body::empty);
        match tokio::time::timeout(BODY_TIMEOUT, Limited::new(body, limit).collect()).await {
            Err(_) => Err(Error::new(408, "Request timeout")),
            Ok(Ok(collected)) => Ok(collected.to_bytes()),
            Ok(Err(error)) if error.is::<http_body_util::LengthLimitError>() => Err(Error::new(413, "Payload too large")),
            Ok(Err(_)) => Err(Error::bad("The request body could not be read")),
        }
    }

    /// A JSON object body. Empty is {}; other content types are refused.
    pub async fn json_body(&mut self, limit: usize) -> Result<Value> {
        let raw = self.raw_body(limit).await?;
        if raw.is_empty() {
            return Ok(json!({}));
        }
        if !self.header("content-type").unwrap_or("").to_ascii_lowercase().starts_with("application/json") {
            return Err(Error::new(415, "Content-Type must be application/json"));
        }
        let body = parse_json(raw).await.ok_or_else(|| Error::bad("Malformed JSON body"))?;
        if !body.is_object() {
            return Err(Error::bad("JSON body must be an object"));
        }
        crate::validation::validate_json(&body)?;
        Ok(body)
    }
}

/// Parse off the async threads when it is big enough to matter.
pub async fn parse_json(raw: Bytes) -> Option<Value> {
    if raw.len() < 256 * 1024 {
        return serde_json::from_slice(&raw).ok();
    }
    tokio::task::spawn_blocking(move || serde_json::from_slice(&raw).ok()).await.ok().flatten()
}

async fn handle(state: &HttpState, request: Request) -> Response {
    let id = uuid::Uuid::new_v4().to_string();
    let (parts, body) = request.into_parts();
    let conn = parts.extensions.get::<Conn>().cloned();
    let peer = conn.as_ref().map(|c| c.peer).or_else(|| parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0));
    let info = request_info(&parts, peer, conn.as_ref().is_some_and(|c| c.public));
    let query = parts.uri.query().map(|q| url::form_urlencoded::parse(q.as_bytes()).into_owned().collect()).unwrap_or_default();
    let mut cx = Ctx {
        st: state,
        app: &state.app,
        id: &id,
        info,
        parts,
        query,
        conn,
        body: std::sync::Mutex::new(Some(body)),
    };
    let info = cx.info.clone();
    // A bug in one handler must cost one request, not the connection.
    let outcome = AssertUnwindSafe(process(&mut cx)).catch_unwind().await;
    let mut response = match outcome {
        Ok(Ok(response)) => response,
        Ok(Err(error)) => error_response(&error, &id, &info),
        Err(_) => error_response(&Error::internal("handler panicked"), &id, &info),
    };
    policy::security_headers(response.headers_mut(), &id);
    response
}

async fn process(cx: &mut Ctx<'_>) -> Result<Response> {
    cx.st.policy.check(&cx.info)?;
    let path = cx.info.path.clone();
    if path == "/mcp" || path.starts_with("/mcp/") {
        return api::mcp(cx).await;
    }
    if path.starts_with("/api/") || path == "/health" {
        return api::route(cx).await;
    }
    let head = cx.info.method == "HEAD";
    if cx.info.method != "GET" && !head {
        let mut response = Response::new(Body::from("Method Not Allowed"));
        *response.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
        return Ok(response);
    }
    if let Some(name) = api::asset_name(&path)? {
        return api::asset(cx, &name, head).await;
    }
    let versioned = cx.param("v").is_some();
    cx.st.statics.serve(&path, versioned, &cx.parts.headers, head).await
}

pub fn is_websocket_upgrade(headers: &HeaderMap, method: &Method) -> bool {
    *method == Method::GET
        && text_header(headers, header::UPGRADE).is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
}
