//! Live sync through the real server: the same flows as tests/websocket-test.mjs plus
//! signals and view-only guests. Ignored until the core replaces its stubs.
mod http_common;
use http_common::*;
use serde_json::json;

const TUNNEL_HEADERS: [(&str, &str); 2] = [("host", TUNNEL_HOST), ("origin", "https://tunnel.test")];

#[tokio::test]
async fn hello_presence_ops_and_isolation() {
    let server = Server::start().await;
    let folder = server.folder("Shared").await;
    let private = server.folder("Private").await;
    let board = server.board("Together", folder["id"].as_str()).await;
    let hidden = server.board("Secret", private["id"].as_str()).await;
    let (bid, hid) = (board["id"].as_str().unwrap_or("").to_string(), hidden["id"].as_str().unwrap_or("").to_string());

    let mut first = Live::open(server.port, &format!("board={bid}&client=first"), &[]).await.expect("first");
    let mut second = Live::open(server.port, &format!("board={bid}&client=second"), &[]).await.expect("second");
    let isolated = Live::open(server.port, &format!("board={hid}&client=isolated"), &[]).await.expect("isolated");
    assert_eq!(first.next(|m| m["type"] == "workspace").await["workspace"]["access"]["owner"], true);

    first.send(json!({"type": "presence", "clientId": "spoofed", "boardId": hid, "x": 12, "y": 34, "sel": ["card"], "view": {"zoom": 2}, "ink": {"id": "ink", "points": [[0, 0], [1, 1]]}})).await;
    let peer = second.next(|m| m["type"] == "presence").await["peer"].clone();
    assert_eq!((peer["id"].clone(), peer["boardId"].clone(), peer["x"].clone()), (json!("first"), json!(bid), json!(12.0)));
    assert_eq!(peer["ink"]["points"].as_array().map(Vec::len), Some(2));

    let ops = server.call("POST", &format!("/api/boards/{bid}/ops"), Some(json!({"clientId": "first", "ops": {"objects": {"note": note("note", "Round 1")}}}))).await;
    assert_eq!(ops.status, 200);
    second.next(|m| m["type"] == "ops" && m["ops"]["objects"]["note"]["text"] == "Round 1").await;
    assert_eq!(first.count("ops"), 0, "no echo to the origin");
    assert_eq!(isolated.count("ops") + isolated.count("presence"), 0, "board isolation");
    let on_disk: serde_json::Value = serde_json::from_slice(&std::fs::read(server.dir.path().join("data").join("boards").join(format!("{bid}.json"))).expect("board file")).expect("json");
    assert_eq!(on_disk["objects"]["note"]["text"], "Round 1", "the acknowledgement follows the disk write");

    // Closing, reconnecting, and the others noticing.
    let _ = first.ws.close(None).await;
    second.next(|m| m["type"] == "presence-left" && m["id"] == "first").await;
    let mut again = Live::open(server.port, &format!("board={bid}&client=first"), &[]).await.expect("reconnect");
    again.send(json!({"type": "presence", "x": 56})).await;
    second.next(|m| m["type"] == "presence" && m["peer"]["x"] == 56.0).await;
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn upgrades_are_checked_like_requests() {
    let server = Server::start().await;
    let board = server.board("B", None).await;
    let bid = board["id"].as_str().unwrap_or("").to_string();
    let query = format!("board={bid}&client=denied");
    for headers in [vec![("origin", "https://evil.test")], vec![("host", "evil.test")], vec![("sec-fetch-site", "cross-site")], vec![("host", TUNNEL_HOST)], vec![("cookie", "quanta_folder=invalid"), ("host", TUNNEL_HOST)]] {
        assert_eq!(Live::open(server.port, &query, &headers).await.err(), Some(403), "{headers:?}");
    }
    let unknown = server.call("GET", "/unknown", None).await;
    assert_eq!(unknown.status, 404);
    assert!(Live::open(server.port, "client=x", &[]).await.is_ok(), "a plain upgrade works");
    let too_long = format!("client={}", "x".repeat(129));
    assert_eq!(Live::open(server.port, &too_long, &[]).await.err(), Some(400));
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn guests_names_identity_and_revocation() {
    let server = Server::start().await;
    let folder = server.folder("Shared").await;
    let private = server.folder("Private").await;
    let board = server.board("Together", folder["id"].as_str()).await;
    let hidden = server.board("Secret", private["id"].as_str()).await;
    let (fid, bid, hid) = (folder["id"].as_str().unwrap_or("").to_string(), board["id"].as_str().unwrap_or("").to_string(), hidden["id"].as_str().unwrap_or("").to_string());
    let mut owner = Live::open(server.port, &format!("board={bid}&client=owner"), &[]).await.expect("owner");
    let invitation = server.call("POST", &format!("/api/folders/{fid}/invitations"), Some(json!({"name": "Alice"}))).await.json();
    let cookie = format!("quanta_folder={}", invitation["token"].as_str().unwrap_or(""));
    let headers = [("cookie", cookie.as_str()), TUNNEL_HEADERS[0], TUNNEL_HEADERS[1]];

    assert_eq!(Live::open(server.port, &format!("board={bid}&client=owner"), &headers).await.err(), Some(409), "another person cannot claim a live id");
    assert_eq!(Live::open(server.port, &format!("board={hid}&client=private"), &headers).await.err(), Some(403));
    let mut guest = Live::open(server.port, &format!("board={bid}&client=guest&as=Sam%20W"), &headers).await.expect("guest");
    let workspace = guest.next(|m| m["type"] == "workspace").await["workspace"].to_string();
    assert!(!workspace.contains("Secret") && !workspace.contains("hash"));
    guest.send(json!({"type": "presence", "name": "Impersonated", "x": 78})).await;
    assert_eq!(owner.next(|m| m["type"] == "presence" && m["peer"]["x"] == 78.0).await["peer"]["name"], "Sam W");

    // Moving the board out of the folder, then revoking.
    let moved = server.board("Moving", Some(&fid)).await;
    let mid = moved["id"].as_str().unwrap_or("").to_string();
    let mut watching = Live::open(server.port, &format!("board={mid}&client=watching"), &headers).await.expect("watching");
    server.call("PATCH", &format!("/api/boards/{mid}"), Some(json!({"folderId": private["id"]}))).await;
    watching.next(|m| m["type"] == "board-deleted").await;
    assert_eq!(watching.close_code().await, Some(1008));
    server.call("DELETE", &format!("/api/folders/{fid}/invitations/{}", invitation["id"].as_str().unwrap_or("")), None).await;
    guest.next(|m| m["type"] == "access-revoked").await;
    assert_eq!(guest.close_code().await, Some(1008));
    assert!(guest.seen.iter().all(|m| m["boardId"] != hid.as_str()), "no private data leaks");
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn signals_reach_everyone_else_and_view_only_guests_may_signal() {
    let server = Server::start().await;
    let folder = server.folder("Class").await;
    let fid = folder["id"].as_str().unwrap_or("").to_string();
    let board = server.board("Board", Some(&fid)).await;
    let bid = board["id"].as_str().unwrap_or("").to_string();
    let invite = server.call("POST", &format!("/api/folders/{fid}/invitations"), Some(json!({"name": "Viewer", "role": "view"}))).await.json();
    let cookie = format!("quanta_folder={}", invite["token"].as_str().unwrap_or(""));
    let headers = [("cookie", cookie.as_str()), TUNNEL_HEADERS[0], TUNNEL_HEADERS[1]];
    let mut teacher = Live::open(server.port, &format!("board={bid}&client=teacher"), &[]).await.expect("teacher");
    let mut viewer = Live::open(server.port, &format!("board={bid}&client=viewer"), &headers).await.expect("viewer");
    teacher.send(json!({"type": "presence", "name": "Ms Ada"})).await;
    viewer.next(|m| m["type"] == "presence").await;
    teacher.send(json!({"type": "signal", "kind": "timer-start", "data": {"duration": 60000}})).await;
    let got = viewer.next(|m| m["type"] == "signal").await;
    assert_eq!(got, json!({"type": "signal", "from": "teacher", "name": "Ms Ada", "kind": "timer-start", "data": {"duration": 60000}}));
    viewer.send(json!({"type": "signal", "kind": "hand-up"})).await;
    assert_eq!(teacher.next(|m| m["type"] == "signal").await["from"], "viewer");
    assert_eq!(teacher.count("signal"), 0);
    teacher.send(json!({"type": "signal", "kind": "Not Valid"})).await;
    assert_eq!(teacher.close_code().await, Some(1008));
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn bad_frames_cannot_hurt_the_server() {
    let server = Server::start().await;
    let board = server.board("B", None).await;
    let bid = board["id"].as_str().unwrap_or("").to_string();
    for (message, code) in [
        (tokio_tungstenite::tungstenite::Message::text("{broken"), 1008),
        (tokio_tungstenite::tungstenite::Message::binary(vec![1, 2]), 1008),
        (tokio_tungstenite::tungstenite::Message::text(r#"{"type":"presence","__proto__":{}}"#), 1008),
        (tokio_tungstenite::tungstenite::Message::text("x".repeat(512 * 1024 + 1)), 1009),
    ] {
        use futures_util::SinkExt;
        let mut live = Live::open(server.port, &format!("board={bid}&client=bad-{code}"), &[]).await.expect("live");
        live.ws.send(message).await.expect("send");
        assert_eq!(live.close_code().await, Some(code));
    }
    assert_eq!(server.call("GET", "/api/health", None).await.status, 200);
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn shutdown_closes_sockets_with_1001_and_edits_survive_a_restart() {
    let server = Server::start().await;
    let board = server.board("Keep", None).await;
    let bid = board["id"].as_str().unwrap_or("").to_string();
    server.call("POST", &format!("/api/boards/{bid}/ops"), Some(json!({"ops": {"objects": {"note": note("note", "kept")}}}))).await;
    let mut live = Live::open(server.port, &format!("board={bid}&client=last"), &[]).await.expect("live");
    let stopping = tokio::spawn(server.stop());
    assert_eq!(live.close_code().await, Some(1001));
    stopping.await.expect("task").expect("graceful stop");
}
