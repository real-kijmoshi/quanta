//! /api/sharing end to end: who may change it, the app header, moving the listener.
mod http_common;
use http_common::*;
use serde_json::{Value, json};

const APP: [(&str, &str); 1] = [("x-quanta-request", "sharing")];

fn lan_ip() -> Option<std::net::IpAddr> {
    // The address Quanta itself recommends: home networks before VPN adapters.
    quanta::sharing::lan_urls(1).first()?.strip_prefix("http://")?.strip_suffix(":1")?.parse().ok()
}

async fn share(server: &Server, body: Value, extra: &[(&str, &str)]) -> Reply {
    let mut headers: Vec<(&str, &str)> = APP.to_vec();
    headers.extend_from_slice(extra);
    server.with("POST", "/api/sharing", &headers, Some(body)).await
}

#[tokio::test]
async fn only_this_computer_and_only_the_app_can_change_sharing() {
    let server = Server::start().await;
    let status = server.call("GET", "/api/sharing", None).await.json();
    assert_eq!((status["mode"].clone(), status["canControl"].clone(), status["busy"].clone()), (json!("local"), json!(true), Value::Null));
    let own_origin = format!("http://127.0.0.1:{}", server.port);
    assert_eq!(server.call("POST", "/api/sharing", Some(json!({"mode": "lan"}))).await.status, 403, "the app header is required");
    assert_eq!(share(&server, json!({"mode": "lan"}), &[("origin", "http://evil.example")]).await.status, 403);
    assert_eq!(share(&server, json!({"mode": "lan"}), &[("origin", "http://127.0.0.1:1")]).await.status, 403);
    assert_eq!(share(&server, json!({"mode": "lan"}), &[("sec-fetch-site", "cross-site")]).await.status, 403);
    let text = server.try_call("POST", "/api/sharing", &[("x-quanta-request", "sharing")], Some(("text/plain", b"{\"mode\":\"lan\"}".to_vec()))).await.expect("request");
    assert_eq!((text.status, text.error()), (403, "Sharing can only be changed from the Quanta app.".to_string()));
    assert_eq!(share(&server, json!({"mode": "everyone"}), &[]).await.status, 400);
    assert_eq!(share(&server, json!({"mode": "lan", "remember": "yes"}), &[]).await.status, 400);
    assert_eq!(share(&server, json!({"mode": "local"}), &[("origin", own_origin.as_str())]).await.status, 200);
    // Not even the owner, by way of a tunnel name.
    let granted = server.call("POST", "/api/access", Some(json!({"owner": OWNER_TOKEN}))).await.cookie();
    let remote = server.as_guest(&granted, TUNNEL_HOST, "POST", "/api/sharing", Some(json!({"mode": "lan"}))).await;
    assert_eq!(remote.status, 403);
    assert_eq!(server.as_guest(&granted, TUNNEL_HOST, "GET", "/api/sharing", None).await.json()["canControl"], false);
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn the_network_opens_and_closes_without_a_restart() {
    let server = Server::start().await;
    let Some(ip) = lan_ip() else {
        eprintln!("SKIP: no network interface");
        let refused = share(&server, json!({"mode": "lan"}), &[]).await;
        assert!(refused.error().starts_with("No network connection"));
        return;
    };
    let folder = server.folder("Physics").await;
    let board = server.board("Mechanics", folder["id"].as_str()).await;
    let bid = board["id"].as_str().unwrap_or("").to_string();
    let host = format!("{ip}:{}", server.port);
    let before = request(server.port, "GET", "/health", &[("host", host.as_str())], None).await;
    assert_eq!(before.map(|r| r.status).ok(), Some(403), "the host check refuses the network name while local only");

    let on = share(&server, json!({"mode": "lan"}), &[]).await;
    assert_eq!(on.status, 200);
    assert_eq!(on.json()["mode"], "lan");
    let lan = format!("http://{host}");
    assert_eq!(on.json()["url"], lan.as_str());
    assert_eq!(server.call("GET", "/health", None).await.json()["shared"], true);

    let invite = server.call("POST", &format!("/api/folders/{}/invitations", folder["id"].as_str().unwrap_or("")), Some(json!({"name": "Sam"}))).await.json();
    let redeemed = request(server.port, "POST", "/api/access", &[("host", host.as_str())], Some(("application/json", json!({"token": invite["token"]}).to_string().into_bytes()))).await.expect("redeem");
    assert_eq!(redeemed.status, 200);
    let cookie = redeemed.cookie();
    let seen = request(server.port, "GET", &format!("/api/boards/{bid}"), &[("host", host.as_str()), ("cookie", cookie.as_str())], None).await.expect("board");
    assert_eq!(seen.status, 200);
    let nothing = request(server.port, "GET", "/api/workspace", &[("host", host.as_str())], None).await.expect("workspace");
    assert_eq!(nothing.status, 403, "the network gets nothing without an invitation");
    let mut owner = Live::open(server.port, &format!("board={bid}&client=owner"), &[]).await.expect("owner socket");
    let friend_headers = [("cookie", cookie.as_str()), ("host", host.as_str())];
    let mut friend = Live::open_at(&ip.to_string(), server.port, &format!("board={bid}&client=friend"), &friend_headers).await.expect("friend socket");
    let changed = request(server.port, "POST", "/api/sharing", &[("host", host.as_str()), ("cookie", cookie.as_str()), ("x-quanta-request", "sharing")], Some(("application/json", b"{\"mode\":\"local\"}".to_vec()))).await.expect("request");
    assert_eq!(changed.status, 403, "a friend cannot switch sharing off");

    let off = share(&server, json!({"mode": "local"}), &[]).await;
    assert_eq!(off.json()["mode"], "local");
    assert_eq!(off.json()["url"], Value::Null);
    assert_eq!(friend.close_code().await, None, "the friend's connection was cut");
    owner.send(json!({"type": "presence", "x": 1})).await;
    let still = server.call("GET", &format!("/api/boards/{bid}"), None).await;
    assert_eq!(still.status, 200, "the owner carries on");
    server.stop().await.expect("clean stop");
}

#[tokio::test]
async fn an_address_chosen_at_start_stays() {
    let server = Server::start_with(|config| config.host_fixed = true).await;
    let status = server.call("GET", "/api/sharing", None).await.json();
    assert_eq!(status["canControl"], false);
    assert!(status["reason"].as_str().is_some_and(|r| r.contains("HOST")));
    assert_eq!(share(&server, json!({"mode": "lan"}), &[]).await.status, 409);
    server.stop().await.expect("clean stop");
}
