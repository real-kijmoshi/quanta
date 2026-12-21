//! The listener, the starting gate and graceful shutdown, with a trivial router.
use super::*;
use axum::{
    extract::{Extension, ws::{Message, WebSocketUpgrade}},
    routing::get,
};
use futures_util::{SinkExt, StreamExt};
use std::net::Ipv4Addr;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

async fn free_port() -> u16 {
    let probe = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.expect("bind");
    probe.local_addr().expect("address").port()
}

/// An address on this computer that is not loopback, when there is one.
fn lan_address() -> Option<Ipv4Addr> {
    if_addrs::get_if_addrs().unwrap_or_default().into_iter().find_map(|i| match i.ip() {
        std::net::IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_link_local() => Some(ip),
        _ => None,
    })
}

fn trivial_router() -> Router {
    async fn ws(upgrade: WebSocketUpgrade, Extension(conn): Extension<Conn>) -> Response {
        conn.upgraded.store(true, Ordering::Relaxed);
        let token = conn.token.clone();
        upgrade.on_upgrade(move |mut socket| async move {
            loop {
                tokio::select! {
                    _ = token.cancelled() => break,
                    message = socket.recv() => match message {
                        Some(Ok(Message::Text(text))) => { if socket.send(Message::Text(text)).await.is_err() { break; } }
                        Some(Ok(_)) => {}
                        _ => break,
                    },
                }
            }
            token.cancel();
        })
    }
    Router::new()
        .route("/hello", get(|| async { "hello" }))
        .route("/slow", get(|| async { tokio::time::sleep(Duration::from_millis(400)).await; "done" }))
        .route("/stuck", get(|| async { std::future::pending::<&'static str>().await }))
        .route("/peer", get(|Extension(conn): Extension<Conn>| async move { conn.peer.ip().to_string() }))
        .route("/ws", get(ws))
}

async fn running(host: &str) -> (Arc<Listeners>, Arc<Gate>, u16) {
    let port = free_port().await;
    let gate = Arc::new(Gate::default());
    gate.set(trivial_router());
    let listeners = Listeners::start(port, host, gate.clone(), None).await.expect("listen");
    (listeners, gate, port)
}

/// One request on an existing connection, keeping it open. (status, headers+body text)
async fn request_on(stream: &mut TcpStream, host: &str, path: &str) -> std::io::Result<(u16, String)> {
    stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n\r\n").as_bytes()).await?;
    let mut seen = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buffer)).await.map_err(|_| std::io::ErrorKind::TimedOut)??;
        if read == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        seen.extend_from_slice(&buffer[..read]);
        let text = String::from_utf8_lossy(&seen).to_string();
        if let Some((head, body)) = text.split_once("\r\n\r\n") {
            let length = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0))).unwrap_or(0);
            if body.len() >= length {
                let status = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
                return Ok((status, text));
            }
        }
    }
}

async fn get_once(addr: (Ipv4Addr, u16), path: &str) -> std::io::Result<(u16, String)> {
    let mut stream = TcpStream::connect(addr).await?;
    request_on(&mut stream, "app.test", path).await
}

async fn closed(stream: &mut TcpStream) -> bool {
    let mut buffer = [0u8; 16];
    matches!(tokio::time::timeout(Duration::from_secs(3), stream.read(&mut buffer)).await, Ok(Ok(0)) | Ok(Err(_)))
}

#[tokio::test]
async fn answers_starting_until_the_app_is_ready() {
    let port = free_port().await;
    let gate = Arc::new(Gate::default());
    let listeners = Listeners::start(port, "127.0.0.1", gate.clone(), None).await.expect("listen");
    let (status, text) = get_once((Ipv4Addr::LOCALHOST, port), "/api/workspace").await.expect("request");
    assert_eq!(status, 503);
    assert!(text.to_ascii_lowercase().contains("retry-after: 1"), "{text}");
    assert!(text.contains(r#"{"error":"Quanta is starting"}"#), "{text}");
    gate.set(trivial_router());
    let (status, text) = get_once((Ipv4Addr::LOCALHOST, port), "/hello").await.expect("request");
    assert_eq!((status, text.ends_with("hello")), (200, true));
    listeners.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn requests_carry_the_peer_address() {
    let (listeners, _gate, port) = running("127.0.0.1").await;
    let (_, text) = get_once((Ipv4Addr::LOCALHOST, port), "/peer").await.expect("request");
    assert!(text.ends_with("127.0.0.1"), "{text}");
    listeners.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn the_listener_moves_without_dropping_local_connections() {
    let (listeners, _gate, port) = running("127.0.0.1").await;
    let mut local = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.expect("connect");
    assert_eq!(request_on(&mut local, "127.0.0.1", "/hello").await.map(|r| r.0).ok(), Some(200));

    listeners.rebind("0.0.0.0").await.expect("share");
    assert_eq!(listeners.bind_host(), "0.0.0.0");
    assert_eq!(request_on(&mut local, "127.0.0.1", "/hello").await.map(|r| r.0).ok(), Some(200), "the open local connection carries on");
    assert_eq!(get_once((Ipv4Addr::LOCALHOST, port), "/hello").await.map(|r| r.0).ok(), Some(200));

    let mut remote = None;
    if let Some(ip) = lan_address() {
        let mut stream = TcpStream::connect((ip, port)).await.expect("the network can connect");
        let (status, text) = request_on(&mut stream, "app.test", "/peer").await.expect("request over the network");
        assert_eq!(status, 200);
        assert!(!text.ends_with("127.0.0.1"), "the peer is not loopback: {text}");
        remote = Some((ip, stream));
    } else {
        eprintln!("SKIP: no network interface, so the network side of the rebind was not checked");
    }
    // Sharing twice, or with another wildcard, changes nothing.
    listeners.rebind("0.0.0.0").await.expect("same");
    listeners.rebind("::").await.expect("another wildcard counts as the same");
    assert_eq!(listeners.bind_host(), "0.0.0.0");

    listeners.rebind("127.0.0.1").await.expect("local again");
    assert_eq!(listeners.bind_host(), "127.0.0.1");
    assert_eq!(request_on(&mut local, "127.0.0.1", "/hello").await.map(|r| r.0).ok(), Some(200), "local connections survive going back");
    if let Some((ip, mut stream)) = remote {
        assert!(closed(&mut stream).await, "everyone else is dropped at once");
        assert!(TcpStream::connect((ip, port)).await.is_err(), "nothing listens on the network any more");
    }
    listeners.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn a_failed_move_keeps_the_old_address_serving() {
    let (listeners, _gate, port) = running("127.0.0.1").await;
    // Not an address of this computer.
    let error = listeners.rebind("203.0.113.77").await.expect_err("refused");
    assert!(error.starts_with("Could not change sharing"), "{error}");
    assert_eq!(listeners.bind_host(), "127.0.0.1");
    assert_eq!(get_once((Ipv4Addr::LOCALHOST, port), "/hello").await.map(|r| r.0).ok(), Some(200));
    listeners.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn the_policy_follows_the_listener() {
    let port = free_port().await;
    let config = crate::config::Config {
        port, host: "127.0.0.1".into(), host_fixed: false, data: ".".into(), home: ".".into(), hosted: false, public_url: String::new(),
        owner_token: None, allowed_hosts: vec![], tunnel_url: None, remote_run: false, run_file: None, can_remember: false, start_tunnel: false,
    };
    let policy = Arc::new(Policy::new(&config));
    let gate = Arc::new(Gate::default());
    gate.set(trivial_router());
    let listeners = Listeners::start(port, "127.0.0.1", gate, Some(policy.clone())).await.expect("listen");
    listeners.rebind("0.0.0.0").await.expect("share");
    assert_eq!(policy.bind_host(), "0.0.0.0");
    listeners.rebind("127.0.0.1").await.expect("local");
    assert_eq!(policy.bind_host(), "127.0.0.1");
    listeners.shutdown(Duration::from_secs(1)).await;
}

#[tokio::test]
async fn websockets_survive_the_upgrade_and_end_with_the_server() {
    let (listeners, _gate, port) = running("127.0.0.1").await;
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/ws")).await.expect("upgrade");
    for round in 0..3 {
        socket.send(tokio_tungstenite::tungstenite::Message::text(format!("hi {round}"))).await.expect("send");
        let echoed = tokio::time::timeout(Duration::from_secs(3), socket.next()).await.expect("echo in time");
        assert_eq!(echoed.and_then(|m| m.ok()).map(|m| m.into_text().map(|t| t.to_string()).unwrap_or_default()), Some(format!("hi {round}")));
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(listeners.connection_count(), 1, "the upgraded connection is still ours");
    let started = std::time::Instant::now();
    listeners.shutdown(Duration::from_millis(300)).await;
    assert!(started.elapsed() < Duration::from_secs(3));
    assert_eq!(listeners.connection_count(), 0);
    let ended = tokio::time::timeout(Duration::from_secs(3), socket.next()).await.expect("socket ends");
    assert!(ended.is_none() || ended.is_some_and(|m| m.is_err() || matches!(m, Ok(tokio_tungstenite::tungstenite::Message::Close(_)))));
}

#[tokio::test]
async fn shutdown_lets_requests_finish_and_cuts_off_stuck_ones() {
    let (listeners, _gate, port) = running("127.0.0.1").await;
    let mut idle = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.expect("idle");
    assert_eq!(request_on(&mut idle, "127.0.0.1", "/hello").await.map(|r| r.0).ok(), Some(200));
    let slow = tokio::spawn(async move { get_once((Ipv4Addr::LOCALHOST, port), "/slow").await });
    let mut stuck = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.expect("stuck");
    stuck.write_all(b"GET /stuck HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await.expect("send");
    tokio::time::sleep(Duration::from_millis(100)).await;

    let started = std::time::Instant::now();
    listeners.shutdown(Duration::from_millis(900)).await;
    let took = started.elapsed();
    assert!(took >= Duration::from_millis(250), "waited for the slow request: {took:?}");
    assert!(took < Duration::from_secs(3), "gave up on the stuck one: {took:?}");
    let finished = slow.await.expect("task").expect("the in-flight request completed");
    assert_eq!(finished.0, 200);
    assert!(closed(&mut idle).await, "idle connections close at once");
    assert!(closed(&mut stuck).await, "stuck ones are cut off after the grace period");
    assert!(TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.is_err(), "no longer listening");
}

#[tokio::test]
async fn a_busy_port_is_reported_by_the_listener() {
    let blocker = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.expect("bind");
    let port = blocker.local_addr().expect("address").port();
    let error = Listeners::start(port, "127.0.0.1", Arc::new(Gate::default()), None).await.err().expect("busy");
    assert_eq!(error.kind(), std::io::ErrorKind::AddrInUse);
}

#[tokio::test]
async fn slow_clients_cannot_hold_a_connection_open_without_a_request() {
    let (listeners, _gate, port) = running("127.0.0.1").await;
    // Half a request line is not a request; the header timeout (15 s) ends it. Check the
    // connection is at least counted, and that finishing the request works.
    let mut slow = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.expect("connect");
    slow.write_all(b"GET /hel").await.expect("send");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(listeners.connection_count(), 1);
    slow.write_all(b"lo HTTP/1.1\r\nHost: x\r\n\r\n").await.expect("send");
    let mut text = Vec::new();
    let mut buffer = [0u8; 512];
    let read = tokio::time::timeout(Duration::from_secs(3), slow.read(&mut buffer)).await.expect("answer").expect("read");
    text.extend_from_slice(&buffer[..read]);
    assert!(String::from_utf8_lossy(&text).starts_with("HTTP/1.1 200"));
    listeners.shutdown(Duration::from_secs(1)).await;
}

#[test]
fn startup_errors_use_the_old_wording() {
    let locked = open_error(&Error::new(409, "This workspace is already open in Quanta process 42. Use the existing server."), "/x");
    assert_eq!(locked, "this workspace is already open in Quanta process 42 (data folder /x). Use that server, or choose another folder with --data or QUANTA_DATA.");
    assert_eq!(open_error(&Error::internal("Disk Exploded\nstack"), "/x"), "could not start: disk Exploded");
    let blocker = tempfile::NamedTempFile::new().expect("file");
    let message = prepare_data(&blocker.path().join("data")).err().or_else(|| prepare_data(blocker.path()).err()).expect("not writable");
    assert!(message.starts_with("cannot write to the data folder "), "{message}");
    assert!(message.ends_with("Fix it, or choose another folder with --data or QUANTA_DATA."), "{message}");
}

#[test]
fn language_names_are_unique() {
    let available = [("javascript", true), ("node", true), ("python", false)].into_iter().map(|(k, v)| (k.to_string(), v)).collect();
    assert_eq!(language_names(&available), vec!["JavaScript"]);
    let more = [("javascript", true), ("python", true)].into_iter().map(|(k, v)| (k.to_string(), v)).collect();
    assert_eq!(language_names(&more), vec!["JavaScript", "Python"]);
}
