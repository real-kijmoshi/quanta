//! Routes, status codes, headers and the security rules, against the real server.
mod http_common;
use http_common::*;
use serde_json::{Value, json};

#[tokio::test]
async fn health_unknown_routes_and_errors() {
    let server = Server::start().await;
    for path in ["/health", "/api/health"] {
        let health = server.call("GET", path, None).await;
        assert_eq!(health.status, 200);
        assert_eq!(health.json()["ok"], true);
        assert_eq!(health.json()["version"], quanta::VERSION);
        assert_eq!(health.json()["runtimes"]["javascript"], true);
        assert_eq!(health.json()["mcp"], "/mcp");
        assert_eq!(health.json()["hosted"], false);
        assert_eq!(health.json()["tunnelUrl"], Value::Null);
    }
    // Every response carries the security headers and a request id.
    let reply = server.call("GET", "/api/workspace", None).await;
    assert_eq!(reply.header("x-content-type-options"), Some("nosniff"));
    assert_eq!(reply.header("x-frame-options"), Some("DENY"));
    assert_eq!(reply.header("referrer-policy"), Some("same-origin"));
    assert!(reply.header("content-security-policy").is_some_and(|v| v.contains("frame-ancestors 'none'")));
    assert!(reply.header("permissions-policy").is_some());
    assert!(reply.header("x-request-id").is_some_and(|id| id.len() >= 32));
    assert_eq!(reply.header("cache-control"), Some("no-store"));

    let missing = server.call("GET", "/api/nothing", None).await;
    assert_eq!(missing.status, 404);
    assert_eq!(missing.json(), json!({"error": "No route for GET /api/nothing"}));
    let wrong = server.call("PUT", "/api/workspace", None).await;
    assert_eq!((wrong.status, wrong.error()), (404, "No route for PUT /api/workspace".to_string()));
    assert_eq!(server.call("POST", "/", None).await.status, 405);
    assert_eq!(server.call("GET", "/api/boards/does-not-exist", None).await.status, 404);
    assert_eq!(server.call("GET", "/api/boards/does-not-exist", None).await.error(), "Board not found");
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn bodies_are_limited_and_must_be_json() {
    let server = Server::start().await;
    let post = |path: &'static str, kind: &'static str, body: Vec<u8>| {
        let server = &server;
        async move { server.try_call("POST", path, &[], Some((kind, body))).await.expect("request") }
    };
    assert_eq!(post("/api/folders", "text/plain", b"{}".to_vec()).await.status, 415);
    assert_eq!(post("/api/folders", "text/plain", b"{}".to_vec()).await.error(), "Content-Type must be application/json");
    assert_eq!(post("/api/folders", "application/json", b"{nope".to_vec()).await.error(), "Malformed JSON body");
    assert_eq!(post("/api/folders", "application/json", b"[1]".to_vec()).await.error(), "JSON body must be an object");
    // Small routes refuse big bodies before reading them.
    let big = serde_json::to_vec(&json!({"name": "x".repeat(20_000)})).expect("json");
    let refused = post("/api/folders", "application/json", big).await;
    assert_eq!((refused.status, refused.error()), (413, "Payload too large".to_string()));
    assert_eq!(post("/api/access", "application/json", vec![b' '; 3000]).await.status, 413);
    // Unsafe keys never get as far as the store.
    let unsafe_key = post("/api/folders", "application/json", br#"{"name":"a","__proto__":{"x":1}}"#.to_vec()).await;
    assert_eq!(unsafe_key.status, 400);
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn the_host_origin_and_site_rules() {
    let server = Server::start().await;
    for (headers, status) in [
        (vec![("host", "evil.test")], 403),
        (vec![("host", "evil.test:4173")], 403),
        (vec![("origin", "https://evil.test")], 403),
        (vec![("origin", "null")], 403),
        (vec![("sec-fetch-site", "cross-site")], 403),
        (vec![("sec-fetch-site", "cross-site"), ("sec-fetch-mode", "navigate"), ("sec-fetch-dest", "document")], 403),
        (vec![("host", "user@127.0.0.1")], 400),
        (vec![("sec-fetch-site", "same-origin")], 200),
    ] {
        let reply = server.with("GET", "/api/workspace", &headers, None).await;
        assert_eq!(reply.status, status, "{headers:?}: {}", reply.text());
    }
    // A link into the app from another site works for pages, not for the API.
    let navigation = [("sec-fetch-site", "cross-site"), ("sec-fetch-mode", "navigate"), ("sec-fetch-dest", "document")];
    assert_eq!(server.with("GET", "/", &navigation, None).await.status, 200);
    let own_origin = format!("http://127.0.0.1:{}", server.port);
    assert_eq!(server.with("GET", "/api/workspace", &[("origin", own_origin.as_str())], None).await.status, 200);
    // The same checks apply to a tunnel name, which has its own HTTPS origin.
    assert_eq!(server.with("GET", "/health", &[("host", TUNNEL_HOST)], None).await.status, 403, "reaches the host check, then is not the owner");
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn owner_only_from_this_computer_or_with_the_owner_link() {
    let server = Server::start().await;
    let folder = server.folder("Shared").await;
    // A tunnel name from this computer is not "this computer".
    let via_tunnel = server.with("GET", "/api/workspace", &[("host", TUNNEL_HOST)], None).await;
    assert_eq!(via_tunnel.status, 403);
    assert_eq!(server.call("POST", "/api/access", Some(json!({"owner": "wrong"}))).await.status, 403);
    assert_eq!(server.call("POST", "/api/access", Some(json!({"owner": "x".repeat(43)}))).await.error(), "This owner link is invalid or has expired");
    let granted = server.call("POST", "/api/access", Some(json!({"owner": OWNER_TOKEN}))).await;
    assert_eq!(granted.status, 200);
    assert_eq!(granted.json(), json!({"owner": true}));
    let set = granted.header("set-cookie").expect("cookie");
    assert!(set.starts_with("quanta_owner=") && set.contains("HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000"), "{set}");
    assert!(!set.contains("Secure"), "plain HTTP");
    let cookie = granted.cookie();
    let owner = server.as_guest(&cookie, TUNNEL_HOST, "GET", "/api/workspace", None).await;
    assert_eq!((owner.status, owner.json()["access"]["owner"].clone()), (200, json!(true)));
    let secure = server.with("POST", "/api/access", &[("x-forwarded-proto", "https")], Some(json!({"owner": OWNER_TOKEN}))).await;
    assert!(secure.header("set-cookie").is_some_and(|c| c.ends_with("; Secure")));

    // Invitations: cookie, scope, no hash in anything the guest sees.
    let invitation = server.call("POST", &format!("/api/folders/{}/invitations", folder["id"].as_str().unwrap_or("")), Some(json!({"name": "Alice"}))).await.json();
    let token = invitation["token"].as_str().unwrap_or("");
    assert_eq!(token.len(), 43);
    let redeemed = server.as_guest("", TUNNEL_HOST, "POST", "/api/access", Some(json!({"token": token}))).await;
    assert_eq!(redeemed.status, 200);
    assert_eq!(redeemed.json()["name"], "Alice");
    assert!(redeemed.header("set-cookie").is_some_and(|c| c.starts_with("quanta_folder=") && !c.contains("Secure")));
    let guest = redeemed.cookie();
    let view = server.as_guest(&guest, TUNNEL_HOST, "GET", "/api/workspace", None).await;
    assert_eq!(view.status, 200);
    assert!(!view.text().contains("\"hash\""));
    assert_eq!(server.as_guest(&guest, TUNNEL_HOST, "GET", "/api/trash", None).await.status, 403);
    assert_eq!(server.as_guest(&guest, TUNNEL_HOST, "POST", "/api/folders", Some(json!({"name": "x"}))).await.status, 403);
    assert_eq!(server.as_guest(&guest, TUNNEL_HOST, "GET", "/mcp", None).await.status, 403);
    assert_eq!(server.call("DELETE", "/api/access", None).await.headers_named("set-cookie").len(), 2);
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn a_view_only_guest_cannot_write_anywhere() {
    let server = Server::start().await;
    let folder = server.folder("Class").await;
    let folder_id = folder["id"].as_str().unwrap_or("").to_string();
    let board = server.board("Notes", Some(&folder_id)).await;
    let board_id = board["id"].as_str().unwrap_or("").to_string();
    let other = server.board("Other", Some(&folder_id)).await;
    let invite = server.call("POST", &format!("/api/folders/{folder_id}/invitations"), Some(json!({"name": "Visitor", "role": "view"}))).await.json();
    let token = invite["token"].as_str().unwrap_or("").to_string();
    let cookie = format!("quanta_folder={token}");
    let workspace = server.as_guest(&cookie, TUNNEL_HOST, "GET", "/api/workspace", None).await.json();
    assert_eq!(workspace["access"]["readOnly"], true);
    assert_eq!(server.as_guest(&cookie, TUNNEL_HOST, "GET", &format!("/api/boards/{board_id}"), None).await.status, 200);
    let message = "You can view this board but not change it";
    for (method, path, body) in [
        ("POST", format!("/api/boards/{board_id}/ops"), json!({"ops": {"objects": {"n": note("n", "x")}}})),
        ("PUT", format!("/api/boards/{board_id}"), json!({"doc": {}})),
        ("PATCH", format!("/api/boards/{board_id}"), json!({"name": "Renamed"})),
        ("POST", "/api/boards".to_string(), json!({"name": "New", "folderId": folder_id})),
        ("POST", format!("/api/boards/{board_id}/links"), json!({"targetId": other["id"]})),
        ("DELETE", format!("/api/boards/{board_id}/links"), json!({"targetId": other["id"]})),
    ] {
        let reply = server.as_guest(&cookie, TUNNEL_HOST, method, &path, Some(body)).await;
        assert_eq!((reply.status, reply.error()), (403, message.to_string()), "{method} {path}");
    }
    // Guests without an account never reach the assistant at all.
    assert_eq!(server.as_guest(&cookie, TUNNEL_HOST, "POST", "/api/ai", Some(json!({"boardId": board_id, "messages": []}))).await.status, 403);
    let upload = server.try_call("POST", "/api/assets", &[("cookie", cookie.as_str()), ("host", TUNNEL_HOST), ("origin", "https://tunnel.test")], Some(("image/png", vec![0x89, b'P', b'N', b'G']))).await.expect("request");
    assert_eq!((upload.status, upload.error()), (403, message.to_string()));
    assert_eq!(server.call("GET", &format!("/api/boards/{board_id}"), None).await.json()["name"], "Notes", "nothing changed");
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn single_board_links() {
    let server = Server::start().await;
    let folder = server.folder("Elsewhere").await;
    let board = server.board("Just this", Some(folder["id"].as_str().unwrap_or(""))).await;
    let sibling = server.board("Its neighbour", Some(folder["id"].as_str().unwrap_or(""))).await;
    let id = board["id"].as_str().unwrap_or("").to_string();
    let path = format!("/api/boards/{id}/invitations");

    assert_eq!(server.call("GET", &path, None).await.json(), json!({"invitations": []}));
    assert_eq!(server.call("POST", "/api/boards/nope/invitations", Some(json!({}))).await.status, 404);
    let bad = server.call("POST", &path, Some(json!({"role": "admin"}))).await;
    assert_eq!(bad.status, 400);
    let made = server.call("POST", &path, Some(json!({}))).await;
    assert_eq!(made.status, 200);
    let edit = made.json();
    assert_eq!(edit["name"], "Guest", "name defaults to Guest");
    assert_eq!(edit["boardId"], id.as_str());
    let listed = server.call("GET", &path, None).await.json();
    assert_eq!(listed["invitations"].as_array().map(Vec::len), Some(1));
    assert!(!listed.to_string().contains("hash") && !listed.to_string().contains(edit["token"].as_str().unwrap_or("?")));
    let viewer = server.call("POST", &path, Some(json!({"name": "Reader", "role": "view"}))).await.json();

    let cookie = format!("quanta_folder={}", edit["token"].as_str().unwrap_or(""));
    let workspace = server.as_guest(&cookie, TUNNEL_HOST, "GET", "/api/workspace", None).await.json();
    assert_eq!(workspace["access"]["boardId"], id.as_str());
    assert_eq!(workspace["boards"].as_array().map(Vec::len), Some(1), "exactly that board, wherever it is filed");
    assert_eq!(server.as_guest(&cookie, TUNNEL_HOST, "GET", &format!("/api/boards/{}", sibling["id"].as_str().unwrap_or("")), None).await.status, 403);
    assert_eq!(server.as_guest(&cookie, TUNNEL_HOST, "POST", "/api/boards", Some(json!({"name": "mine"}))).await.status, 403, "no new boards");
    assert_eq!(server.as_guest(&cookie, TUNNEL_HOST, "POST", &format!("/api/boards/{id}/ops"), Some(json!({"ops": {"objects": {"n": note("n", "hi")}}}))).await.status, 200);
    assert_eq!(server.as_guest(&cookie, TUNNEL_HOST, "POST", &path, Some(json!({}))).await.status, 403, "guests cannot make links");
    let view_cookie = format!("quanta_folder={}", viewer["token"].as_str().unwrap_or(""));
    assert_eq!(server.as_guest(&view_cookie, TUNNEL_HOST, "POST", &format!("/api/boards/{id}/ops"), Some(json!({"ops": {}}))).await.status, 403);

    // Revoking closes a live socket; deleting the board drops its links.
    let mut live = Live::open(server.port, &format!("board={id}&client=g"), &[("cookie", cookie.as_str()), ("host", TUNNEL_HOST), ("origin", "https://tunnel.test")]).await.expect("guest socket");
    let revoked = server.call("DELETE", &format!("{path}/{}", edit["id"].as_str().unwrap_or("")), None).await;
    assert_eq!(revoked.json(), json!({"ok": true}));
    live.next(|m| m["type"] == "access-revoked").await;
    assert_eq!(live.close_code().await, Some(1008));
    assert_eq!(server.as_guest(&cookie, TUNNEL_HOST, "GET", "/api/workspace", None).await.status, 403);
    assert_eq!(server.call("DELETE", &format!("/api/boards/{id}"), None).await.status, 200);
    assert_eq!(server.as_guest(&view_cookie, TUNNEL_HOST, "GET", "/api/workspace", None).await.status, 403, "deleting a board drops its links");
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn folders_boards_and_the_rest_of_the_routes() {
    let server = Server::start().await;
    let folder = server.folder("Physics").await;
    let fid = folder["id"].as_str().unwrap_or("").to_string();
    let board = server.board("Mechanics", Some(&fid)).await;
    let id = board["id"].as_str().unwrap_or("").to_string();
    assert_eq!(board["folderId"], fid.as_str());
    // ops, PUT, markdown, search, PATCH, links, trash, restore, delete.
    let ops = server.call("POST", &format!("/api/boards/{id}/ops"), Some(json!({"clientId": "c1", "ops": {"objects": {"n1": note("n1", "F = ma")}}}))).await;
    assert_eq!(ops.status, 200);
    assert!(ops.json()["rev"].as_u64().is_some());
    let markdown = server.call("GET", &format!("/api/boards/{id}/markdown"), None).await;
    assert_eq!((markdown.status, markdown.header("content-type")), (200, Some("text/markdown; charset=utf-8")));
    assert!(markdown.text().contains("F = ma"));
    let hits = server.call("GET", "/api/search?q=ma", None).await.json();
    assert!(hits["hits"].as_array().is_some_and(|h| !h.is_empty()));
    let saved = server.call("PUT", &format!("/api/boards/{id}"), Some(json!({"doc": {"objects": {"n2": note("n2", "second")}}, "clientId": "c1"}))).await;
    assert!(saved.json()["rev"].as_u64().is_some());
    assert_eq!(server.call("PATCH", &format!("/api/boards/{id}"), Some(json!({"name": "Renamed"}))).await.status, 200);
    let other = server.board("Other", None).await;
    let link = server.call("POST", &format!("/api/boards/{id}/links"), Some(json!({"targetId": other["id"]}))).await;
    assert_eq!(link.json(), json!({"ok": true}));
    assert_eq!(server.call("GET", "/api/workspace", None).await.json()["links"].as_array().map(Vec::len), Some(1));
    assert_eq!(server.call("DELETE", &format!("/api/boards/{id}"), None).await.json(), json!({"ok": true}));
    assert_eq!(server.call("GET", &format!("/api/boards/{id}"), None).await.status, 404);
    assert_eq!(server.call("GET", "/api/trash", None).await.json()["boards"].as_array().map(Vec::len), Some(1));
    assert_eq!(server.call("POST", &format!("/api/boards/{id}/restore"), None).await.status, 200);
    assert_eq!(server.call("POST", "/api/boards/missing/restore", None).await.error(), "Deleted board not found");
    // Folders: patch, nested invitations, delete.
    assert_eq!(server.call("PATCH", &format!("/api/folders/{fid}"), Some(json!({"name": "Physics 2"}))).await.status, 200);
    assert_eq!(server.call("GET", "/api/folders/missing/invitations", None).await.error(), "Folder not found");
    let invitation = server.call("POST", &format!("/api/folders/{fid}/invitations"), Some(json!({"name": "Sam", "role": "edit"}))).await.json();
    assert_eq!(server.call("GET", &format!("/api/folders/{fid}/invitations"), None).await.json()["invitations"].as_array().map(Vec::len), Some(1));
    assert_eq!(server.call("DELETE", &format!("/api/folders/{fid}/invitations/{}", invitation["id"].as_str().unwrap_or("")), None).await.status, 200);
    assert_eq!(server.call("DELETE", &format!("/api/folders/{fid}"), None).await.json(), json!({"ok": true}));
    // Presence over HTTP is retired.
    let presence = server.call("POST", "/api/presence", Some(json!({"boardId": other["id"], "clientId": "old"}))).await;
    assert_eq!((presence.status, presence.error()), (426, "Send presence through the board WebSocket".to_string()));
    assert_eq!(server.call("POST", "/api/presence", Some(json!({"boardId": other["id"]}))).await.error(), "clientId required");
    assert_eq!(server.call("GET", "/api/events", None).await.status, 426);
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn assets_are_sandboxed_and_scoped() {
    let server = Server::start().await;
    let folder = server.folder("Pics").await;
    let fid = folder["id"].as_str().unwrap_or("").to_string();
    let board = server.board("Gallery", Some(&fid)).await;
    let png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
    let upload = server.try_call("POST", "/api/assets", &[], Some(("image/png", png.clone()))).await.expect("upload");
    assert_eq!(upload.status, 200);
    let url = upload.json()["url"].as_str().unwrap_or("").to_string();
    assert!(url.starts_with("/assets/"));
    let fetched = server.call("GET", &url, None).await;
    assert_eq!(fetched.status, 200);
    assert_eq!(fetched.body, png);
    assert_eq!(fetched.header("content-security-policy"), Some("sandbox; default-src 'none'; style-src 'unsafe-inline'"));
    assert_eq!(fetched.header("cache-control"), Some("private, no-store"));
    assert_eq!(server.call("GET", "/assets/..%2f..%2fCargo.toml", None).await.status, 404);
    assert_eq!(server.call("GET", "/assets/nothing.png", None).await.status, 404);
    assert_eq!(server.try_call("POST", "/api/assets", &[], Some(("text/html", b"<script>".to_vec()))).await.expect("upload").status, 415);

    // A guest sees an asset only when a board they can open uses it.
    let invite = server.call("POST", &format!("/api/folders/{fid}/invitations"), Some(json!({"name": "Guest"}))).await.json();
    let cookie = format!("quanta_folder={}", invite["token"].as_str().unwrap_or(""));
    assert_eq!(server.as_guest(&cookie, TUNNEL_HOST, "GET", &url, None).await.status, 403);
    let image = json!({"id": "i1", "type": "image", "x": 0, "y": 0, "w": 10, "h": 10, "src": url, "updatedAt": quanta::now_ms()});
    server.call("POST", &format!("/api/boards/{}/ops", board["id"].as_str().unwrap_or("")), Some(json!({"ops": {"objects": {"i1": image}}}))).await;
    assert_eq!(server.as_guest(&cookie, TUNNEL_HOST, "GET", &url, None).await.status, 200);
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn static_files_have_etags_encodings_and_no_traversal() {
    let server = Server::start().await;
    let page = server.with("GET", "/", &[("accept-encoding", "br, gzip")], None).await;
    assert_eq!((page.status, page.header("content-encoding"), page.header("vary")), (200, Some("br"), Some("accept-encoding")));
    let etag = page.header("etag").expect("etag").to_string();
    assert_eq!(server.with("GET", "/", &[("if-none-match", etag.as_str())], None).await.status, 304);
    let head = server.with("HEAD", "/", &[], None).await;
    assert!(head.status == 200 && head.body.is_empty() && head.header("content-length").is_some());
    let versioned = server.call("GET", "/?v=3", None).await;
    assert_eq!(versioned.header("cache-control"), Some("public, max-age=31536000, immutable"));
    assert_eq!(server.call("GET", "/vendor/katex/katex.min.css", None).await.status, 200);
    assert_eq!(server.call("GET", "/vendor/pdfjs/pdf.min.mjs", None).await.header("content-type"), Some("text/javascript; charset=utf-8"));
    for path in ["/../Cargo.toml", "/..%2f..%2fCargo.toml", "/%2e%2e/Cargo.toml", "/.git/config", "/src/../../Cargo.toml", "/vendor/../Cargo.toml"] {
        let reply = server.call("GET", path, None).await;
        assert!(reply.status == 404 || reply.status == 400, "{path} -> {}", reply.status);
        assert!(!reply.text().contains("[package]"), "{path}");
    }
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn code_runs_only_for_the_owner_on_this_machine() {
    let server = Server::start().await;
    let run = server.call("POST", "/api/run", Some(json!({"lang": "javascript", "code": "1 + 1"}))).await;
    assert_eq!(run.status, 200);
    assert_eq!(server.call("POST", "/api/run", Some(json!({"lang": "cobol", "code": ""}))).await.error(), "cobol is not available here");
    assert_eq!(server.call("POST", "/api/run", Some(json!({"code": ""}))).await.error(), "that language is not available here");
    let granted = server.call("POST", "/api/access", Some(json!({"owner": OWNER_TOKEN}))).await.cookie();
    let remote = server.as_guest(&granted, TUNNEL_HOST, "POST", "/api/run", Some(json!({"lang": "javascript", "code": "1"}))).await;
    assert_eq!(remote.status, 403, "the owner link opens boards from afar, it does not run programs here");
    server.stop().await.expect("clean stop");
}
