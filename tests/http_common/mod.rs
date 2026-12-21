//! Shared by tests/http_*.rs: an in-process server on a random port with a temp data
//! folder, a bare HTTP/1.1 client (no TLS stack needed), and a live-socket helper.
#![allow(dead_code)]
use futures_util::{SinkExt, StreamExt};
use quanta::config::Config;
use serde_json::{Value, json};
use std::{net::TcpListener, sync::atomic::{AtomicU32, Ordering}, time::Duration};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::TcpStream, task::JoinHandle};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::{self, client::IntoClientRequest}};
use tokio_util::sync::CancellationToken;

pub const OWNER_TOKEN: &str = "test-owner-token-0123456789abcdefghijklmnop";
pub const TUNNEL_HOST: &str = "tunnel.test";

pub struct Server {
    pub port: u16,
    pub dir: tempfile::TempDir,
    stop: CancellationToken,
    task: Option<JoinHandle<Result<(), String>>>,
}

/// Below the range systems hand out on their own, so no other test's connection takes the
/// port between this check and the server's start.
pub fn free_port() -> u16 {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    loop {
        let port = 20_000 + ((std::process::id() * 37 + NEXT.fetch_add(1, Ordering::Relaxed)) % 10_000) as u16;
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
}

impl Server {
    pub async fn start() -> Server {
        Self::start_with(|_| {}).await
    }

    pub async fn start_with(edit: impl FnOnce(&mut Config)) -> Server {
        let dir = tempfile::tempdir().expect("temp folder");
        Self::start_in(dir, edit).await
    }

    pub async fn start_in(dir: tempfile::TempDir, edit: impl FnOnce(&mut Config)) -> Server {
        let port = free_port();
        let mut config = Config::from_env().unwrap_or_else(|e| panic!("{e}"));
        config.port = port;
        config.host = "127.0.0.1".into();
        config.host_fixed = false;
        config.data = dir.path().join("data");
        config.home = dir.path().join("home");
        config.hosted = false;
        config.public_url = String::new();
        config.owner_token = Some(OWNER_TOKEN.into());
        config.allowed_hosts = vec![TUNNEL_HOST.into()];
        config.tunnel_url = None;
        config.remote_run = false;
        config.run_file = None;
        config.can_remember = false;
        config.start_tunnel = false;
        edit(&mut config);
        let stop = CancellationToken::new();
        let waiting = stop.clone();
        let task = tokio::spawn(async move { quanta::server::run_until(config, async move { waiting.cancelled().await }).await });
        let server = Server { port, dir, stop, task: Some(task) };
        server.wait_ready().await;
        server
    }

    async fn wait_ready(&self) {
        for _ in 0..300 {
            if let Ok(response) = self.try_call("GET", "/health", &[], None).await
                && response.status == 200 {
                    return;
                }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the server never became ready");
    }

    pub fn base(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub async fn stop(mut self) -> Result<(), String> {
        self.stop.cancel();
        match self.task.take() {
            Some(task) => task.await.expect("server task"),
            None => Ok(()),
        }
    }

    pub async fn try_call(&self, method: &str, path: &str, headers: &[(&str, &str)], body: Option<(&str, Vec<u8>)>) -> std::io::Result<Reply> {
        request(self.port, method, path, headers, body).await
    }

    /// A request as the browser app makes it: JSON in, JSON out, from this computer.
    pub async fn call(&self, method: &str, path: &str, body: Option<Value>) -> Reply {
        self.with(method, path, &[], body).await
    }

    pub async fn with(&self, method: &str, path: &str, headers: &[(&str, &str)], body: Option<Value>) -> Reply {
        let body = body.map(|b| ("application/json", b.to_string().into_bytes()));
        self.try_call(method, path, headers, body).await.expect("request")
    }

    /// With a cookie and the given Host header (a tunnel, a LAN address).
    pub async fn as_guest(&self, cookie: &str, host: &str, method: &str, path: &str, body: Option<Value>) -> Reply {
        let origin = format!("https://{host}");
        let mut headers = vec![("cookie", cookie), ("host", host)];
        if method != "GET" {
            headers.push(("origin", &origin));
        }
        self.with(method, path, &headers, body).await
    }

    pub async fn folder(&self, name: &str) -> Value {
        self.call("POST", "/api/folders", Some(json!({"name": name}))).await.json()
    }
    pub async fn board(&self, name: &str, folder: Option<&str>) -> Value {
        self.call("POST", "/api/boards", Some(json!({"name": name, "folderId": folder}))).await.json()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

#[derive(Debug)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
impl Reply {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }
    pub fn headers_named(&self, name: &str) -> Vec<&str> {
        self.headers.iter().filter(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str()).collect()
    }
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|e| panic!("not JSON ({e}): {}", self.text()))
    }
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).to_string()
    }
    pub fn error(&self) -> String {
        self.json()["error"].as_str().unwrap_or_default().to_string()
    }
    /// `name=value` of the first Set-Cookie, ready to send back.
    pub fn cookie(&self) -> String {
        self.header("set-cookie").and_then(|c| c.split(';').next()).unwrap_or_default().to_string()
    }
}

fn dechunk(mut raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(end) = raw.windows(2).position(|w| w == b"\r\n") {
        let size = usize::from_str_radix(String::from_utf8_lossy(&raw[..end]).trim(), 16).unwrap_or(0);
        if size == 0 || raw.len() < end + 2 + size {
            break;
        }
        out.extend_from_slice(&raw[end + 2..end + 2 + size]);
        raw = raw.get(end + 2 + size + 2..).unwrap_or_default();
    }
    out
}

/// One request, one response, then the connection closes.
pub async fn request(port: u16, method: &str, path: &str, headers: &[(&str, &str)], body: Option<(&str, Vec<u8>)>) -> std::io::Result<Reply> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
    let mut head = format!("{method} {path} HTTP/1.1\r\nconnection: close\r\n");
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
        head += &format!("host: 127.0.0.1:{port}\r\n");
    }
    for (key, value) in headers {
        head += &format!("{key}: {value}\r\n");
    }
    let payload = match &body {
        Some((kind, bytes)) => {
            if !kind.is_empty() {
                head += &format!("content-type: {kind}\r\n");
            }
            head += &format!("content-length: {}\r\n", bytes.len());
            bytes.clone()
        }
        None => Vec::new(),
    };
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(b"\r\n").await?;
    stream.write_all(&payload).await?;
    let mut raw = Vec::new();
    tokio::time::timeout(Duration::from_secs(20), stream.read_to_end(&mut raw)).await.map_err(|_| std::io::ErrorKind::TimedOut)??;
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or(std::io::ErrorKind::UnexpectedEof)?;
    let text = String::from_utf8_lossy(&raw[..split]).to_string();
    let mut lines = text.lines();
    let status = lines.next().and_then(|l| l.split_whitespace().nth(1)).and_then(|s| s.parse().ok()).unwrap_or(0);
    let headers: Vec<(String, String)> = lines.filter_map(|l| l.split_once(':')).map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string())).collect();
    let body = raw[split + 4..].to_vec();
    let chunked = headers.iter().any(|(k, v)| k == "transfer-encoding" && v.contains("chunked"));
    Ok(Reply { status, headers, body: if chunked { dechunk(&body) } else { body } })
}

pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub struct Live {
    pub ws: Socket,
    pub seen: Vec<Value>,
}

impl Live {
    /// Connects and waits for the hello. Err is the HTTP status of a refused upgrade.
    pub async fn open(port: u16, query: &str, headers: &[(&str, &str)]) -> Result<Live, u16> {
        Self::open_at("127.0.0.1", port, query, headers).await
    }

    /// Like `open`, through another address of this computer (its network address).
    pub async fn open_at(address: &str, port: u16, query: &str, headers: &[(&str, &str)]) -> Result<Live, u16> {
        let mut request = format!("ws://{address}:{port}/api/events?{query}").into_client_request().expect("request");
        for (key, value) in headers {
            request.headers_mut().insert(http::HeaderName::from_bytes(key.as_bytes()).expect("name"), value.parse().expect("value"));
        }
        match tokio_tungstenite::connect_async(request).await {
            Ok((ws, _)) => {
                let mut live = Live { ws, seen: Vec::new() };
                live.next(|m| m["type"] == "hello").await;
                Ok(live)
            }
            Err(tungstenite::Error::Http(response)) => Err(response.status().as_u16()),
            Err(other) => panic!("connect failed: {other}"),
        }
    }

    pub async fn next(&mut self, wanted: impl Fn(&Value) -> bool) -> Value {
        if let Some(at) = self.seen.iter().position(&wanted) {
            return self.seen.remove(at);
        }
        let waited = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match self.ws.next().await {
                    Some(Ok(tungstenite::Message::Text(text))) => {
                        let value: Value = serde_json::from_str(text.as_str()).expect("json");
                        if wanted(&value) {
                            return value;
                        }
                        self.seen.push(value);
                    }
                    Some(Ok(_)) => {}
                    other => panic!("socket ended while waiting: {other:?}; seen {:?}", self.seen),
                }
            }
        })
        .await;
        waited.unwrap_or_else(|_| panic!("timed out; seen {:?}", self.seen))
    }

    pub async fn send(&mut self, value: Value) {
        self.ws.send(tungstenite::Message::text(value.to_string())).await.expect("send");
    }

    /// The close code the server sent, reading until the socket ends.
    pub async fn close_code(&mut self) -> Option<u16> {
        let waited = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match self.ws.next().await {
                    Some(Ok(tungstenite::Message::Close(frame))) => return frame.map(|f| u16::from(f.code)),
                    Some(Ok(tungstenite::Message::Text(text))) => self.seen.push(serde_json::from_str(text.as_str()).expect("json")),
                    Some(Ok(_)) => {}
                    Some(Err(_)) | None => return None,
                }
            }
        })
        .await;
        waited.expect("the socket closes")
    }

    pub fn count(&self, kind: &str) -> usize {
        self.seen.iter().filter(|m| m["type"] == kind).count()
    }
}

pub fn note(id: &str, text: &str) -> Value {
    json!({"id": id, "type": "note", "x": 0, "y": 0, "w": 200, "h": 120, "text": text, "updatedAt": quanta::now_ms()})
}
