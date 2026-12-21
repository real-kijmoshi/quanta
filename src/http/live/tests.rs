//! The hub against a fake backend, over real sockets: no store or accounts needed.
use super::*;
use crate::error::Error;
use axum::{
    Router,
    extract::{Query, State, ws::WebSocketUpgrade},
    response::{IntoResponse, Response},
    routing::get,
};
use futures_util::{SinkExt, StreamExt};
use http::{HeaderMap, StatusCode};
use std::{collections::HashSet, net::SocketAddr};
use tokio::net::TcpStream;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::{self, client::IntoClientRequest}};

/// Cookie `owner`, `guest-<n>` (a person invited to folder f1, who sees boards named g-*) or `viewer`.
struct Fake {
    index: Mutex<Arc<Index>>,
    revoked: Mutex<HashSet<String>>,
    events: broadcast::Sender<StoreEvent>,
    boards: Mutex<HashMap<String, Arc<Board>>>,
}

impl Fake {
    fn new(capacity: usize) -> Arc<Self> {
        Arc::new(Self {
            index: Mutex::new(Arc::new(Index::default())),
            revoked: Mutex::default(),
            events: broadcast::channel(capacity).0,
            boards: Mutex::default(),
        })
    }
    fn revoke(&self, cookie: &str) {
        self.revoked.lock().map(|mut r| r.insert(cookie.to_string())).ok();
    }
    fn emit(&self, event: StoreEvent) {
        let _ = self.events.send(event);
    }
}

fn has_proto(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.contains_key("__proto__") || map.values().any(has_proto),
        Value::Array(list) => list.iter().any(has_proto),
        _ => false,
    }
}

impl Backend for Fake {
    fn index(&self) -> Arc<Index> {
        self.index.lock().map(|i| i.clone()).unwrap_or_default()
    }
    fn access(&self, request: &RequestInfo, _: &Index) -> Result<Access> {
        let cookie = request.cookie("t").ok_or_else(|| Error::forbidden("Open a valid folder invitation to access this workspace"))?;
        if self.revoked.lock().is_ok_and(|r| r.contains(cookie)) {
            return Err(Error::forbidden("Open a valid folder invitation to access this workspace"));
        }
        match cookie {
            "owner" => Ok(Access::owner()),
            "viewer" => Ok(Access { read_only: true, invitation_id: Some("viewer".into()), name: Some("Viewer".into()), folder_id: Some("f1".into()), ..Access::default() }),
            guest => Ok(Access { invitation_id: Some(guest.into()), name: Some(format!("Invited {guest}")), folder_id: Some("f1".into()), ..Access::default() }),
        }
    }
    fn can_board(&self, _: &Index, access: &Access, board: &str) -> bool {
        access.owner || board.starts_with("g-")
    }
    fn workspace(&self, _: &Index, access: &Access) -> Value {
        json!({"access": access, "boards": []})
    }
    fn validate(&self, value: &Value) -> Result<()> {
        if has_proto(value) { Err(Error::bad("Unsafe key")) } else { Ok(()) }
    }
    fn board(&self, id: &str) -> Boxed<'_, Option<Arc<Board>>> {
        let found = self.boards.lock().ok().and_then(|b| b.get(id).cloned());
        Box::pin(async move { found })
    }
    fn subscribe(&self) -> broadcast::Receiver<StoreEvent> {
        self.events.subscribe()
    }
}

struct Env {
    hub: Hub,
    backend: Arc<Fake>,
    stop: CancellationToken,
}

async fn upgrade(State(env): State<Arc<Env>>, Query(query): Query<HashMap<String, String>>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    let cookie = headers.get("cookie").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let request = RequestInfo { cookie, host: "127.0.0.1".into(), ..RequestInfo::default() };
    let access = match env.backend.access(&request, &Index::default()) {
        Ok(access) => access,
        Err(error) => return (StatusCode::FORBIDDEN, error.message).into_response(),
    };
    let board = query.get("board").filter(|b| !b.is_empty()).cloned();
    if let Some(board) = &board
        && !env.backend.can_board(&Index::default(), &access, board) {
            return StatusCode::FORBIDDEN.into_response();
        }
    let id = query.get("client").cloned().unwrap_or_else(|| "anonymous".into());
    let identity = access.identity();
    if env.hub.identity_taken(&id, &identity) {
        return StatusCode::CONFLICT.into_response();
    }
    let join = Join { id, request, board_id: board, guest_name: query.get("as").cloned(), identity };
    let backend: Arc<dyn Backend> = env.backend.clone();
    ws.max_message_size(MAX_MESSAGE).max_frame_size(MAX_MESSAGE).on_upgrade(move |socket| {
        let env = env.clone();
        async move { env.hub.serve(backend, socket, join, CancellationToken::new()).await }
    })
}

async fn start(hub: Hub, capacity: usize) -> (Arc<Env>, SocketAddr) {
    let backend = Fake::new(capacity);
    let env = Arc::new(Env { hub, backend: backend.clone(), stop: CancellationToken::new() });
    let runner = env.clone();
    let events = backend.subscribe();
    tokio::spawn(async move { runner.hub.run(runner.backend.clone(), events, runner.stop.clone()).await });
    let app = Router::new().route("/events", get(upgrade)).with_state(env.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("address");
    tokio::spawn(async move { axum::serve(listener, app).await });
    (env, addr)
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
struct Client {
    ws: Socket,
    seen: Vec<Value>,
}

impl Client {
    async fn open(addr: SocketAddr, query: &str, cookie: &str) -> Result<Client, u16> {
        let mut request = format!("ws://{addr}/events?{query}").into_client_request().expect("request");
        request.headers_mut().insert("cookie", format!("t={cookie}").parse().expect("cookie"));
        match tokio_tungstenite::connect_async(request).await {
            Ok((ws, _)) => {
                let mut client = Client { ws, seen: Vec::new() };
                client.next(|m| m["type"] == "hello").await;
                Ok(client)
            }
            Err(tungstenite::Error::Http(response)) => Err(response.status().as_u16()),
            Err(other) => panic!("connect failed: {other}"),
        }
    }

    /// The next message matching `wanted`; earlier ones are kept in `seen`.
    async fn next(&mut self, wanted: impl Fn(&Value) -> bool) -> Value {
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
                    other => panic!("socket ended while waiting: {other:?} (seen {:?})", self.seen),
                }
            }
        })
        .await;
        waited.unwrap_or_else(|_| panic!("timed out; seen {:?}", self.seen))
    }

    fn send(&mut self, value: Value) -> impl std::future::Future<Output = ()> + '_ {
        let text = value.to_string();
        async move { self.ws.send(tungstenite::Message::text(text)).await.expect("send") }
    }

    /// Reads until the socket closes; the close code, if one was sent.
    async fn closed(&mut self) -> Option<u16> {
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

    fn saw(&self, kind: &str) -> usize {
        self.seen.iter().filter(|m| m["type"] == kind).count()
    }
}

fn is(kind: &'static str) -> impl Fn(&Value) -> bool {
    move |m| m["type"] == kind
}

#[tokio::test]
async fn hello_workspace_and_presence() {
    let (env, addr) = start(Hub::default(), 64).await;
    let mut first = Client::open(addr, "board=g-1&client=first", "owner").await.expect("first");
    let hello = first.next(|_| true).await;
    assert_eq!(hello["type"], "workspace", "hello came first, then the workspace");
    let mut second = Client::open(addr, "board=g-1&client=second", "owner").await.expect("second");
    let other = Client::open(addr, "board=g-other&client=elsewhere", "owner").await.expect("other board");

    // The socket owns its identity and board: whatever the message claims is ignored.
    let long_name = "n".repeat(100);
    let selection: Vec<String> = (0..300).map(|i| format!("o{i}")).collect();
    first.send(json!({"type": "presence", "clientId": "spoofed", "boardId": "g-other", "name": long_name, "color": "#ff00ff", "x": 12, "y": 34,
        "sel": selection, "view": {"zoom": 2}, "ink": {"id": "i", "points": [[0, 0]]}, "editing": "note"})).await;
    let peer = second.next(is("presence")).await["peer"].clone();
    assert_eq!(peer["id"], "first");
    assert_eq!(peer["boardId"], "g-1");
    assert_eq!(peer["x"], 12.0);
    assert_eq!(peer["name"].as_str().map(|n| n.chars().count()), Some(40), "names are cut at 40 characters");
    assert_eq!(peer["sel"].as_array().map(Vec::len), Some(200), "selections are cut at 200 entries");
    assert_eq!(peer["ink"]["id"], "i");
    assert_eq!(peer["view"]["zoom"], 2);
    assert_eq!(peer["editing"], "note");

    assert_eq!(peer["color"], "#ff00ff");

    // A later message keeps what it does not mention. A colour is only ever a colour.
    first.send(json!({"type": "presence", "x": 56, "color": "x;position:fixed;inset:0"})).await;
    let peer = second.next(|m| m["type"] == "presence" && m["peer"]["x"] == 56.0).await["peer"].clone();
    assert_eq!(peer["y"], 34.0);
    assert_eq!(peer["color"], "#5a67eb");
    assert_eq!(peer["view"]["zoom"], 2);

    // A newcomer is told about those already here, not those on other boards.
    let mut third = Client::open(addr, "board=g-1&client=third", "owner").await.expect("third");
    let _ = third.next(is("workspace")).await;
    assert!(third.seen.iter().all(|m| m["type"] != "presence"));
    assert_eq!(env.hub.client_count(), 4);
    assert_eq!(first.saw("presence"), 0, "no echo");
    drop(other);
}

#[tokio::test]
async fn hello_lists_peers() {
    let (_env, addr) = start(Hub::default(), 64).await;
    let mut first = Client::open(addr, "board=g-1&client=first", "owner").await.expect("first");
    first.send(json!({"type": "presence", "x": 7, "name": "Ada"})).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    // The hello is checked directly: connect without consuming it.
    let mut request = format!("ws://{addr}/events?board=g-1&client=raw").into_client_request().expect("request");
    request.headers_mut().insert("cookie", "t=owner".parse().expect("cookie"));
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.expect("connect");
    let Some(Ok(tungstenite::Message::Text(text))) = ws.next().await else { panic!("no hello") };
    let hello: Value = serde_json::from_str(text.as_str()).expect("json");
    assert_eq!(hello["type"], "hello");
    assert_eq!(hello["clientId"], "raw");
    let peers = hello["peers"].as_array().cloned().unwrap_or_default();
    assert!(peers.iter().any(|p| p["id"] == "first" && p["x"] == 7.0 && p["name"] == "Ada"), "{peers:?}");
}

#[tokio::test]
async fn presence_expires() {
    let (_env, addr) = start(Hub::with_timing(PING_EVERY, Duration::from_millis(150)), 64).await;
    let mut first = Client::open(addr, "board=g-1&client=first", "owner").await.expect("first");
    first.send(json!({"type": "presence", "x": 1})).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    let mut request = format!("ws://{addr}/events?board=g-1&client=raw").into_client_request().expect("request");
    request.headers_mut().insert("cookie", "t=owner".parse().expect("cookie"));
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.expect("connect");
    let Some(Ok(tungstenite::Message::Text(text))) = ws.next().await else { panic!("no hello") };
    let hello: Value = serde_json::from_str(text.as_str()).expect("json");
    assert_eq!(hello["peers"].as_array().map(Vec::len), Some(0), "stale presence is not shown");
}

#[tokio::test]
async fn guests_get_their_own_names_and_never_impersonate() {
    let (_env, addr) = start(Hub::default(), 64).await;
    let mut owner = Client::open(addr, "board=g-1&client=owner", "owner").await.expect("owner");
    let mut chosen = Client::open(addr, "board=g-1&client=chosen&as=Sam%20W", "guest-a").await.expect("guest");
    let mut plain = Client::open(addr, "board=g-1&client=plain", "guest-b").await.expect("guest");
    chosen.send(json!({"type": "presence", "name": "Somebody else", "x": 10})).await;
    let seen = owner.next(|m| m["type"] == "presence" && m["peer"]["id"] == "chosen").await;
    assert_eq!(seen["peer"]["name"], "Sam W", "the friend appears under the name they chose");
    plain.send(json!({"type": "presence", "name": "Admin"})).await;
    let seen = owner.next(|m| m["type"] == "presence" && m["peer"]["id"] == "plain").await;
    assert_eq!(seen["peer"]["name"], "Invited guest-b", "else the name on the invitation");
}

#[tokio::test]
async fn identity_conflicts_are_refused() {
    let (_env, addr) = start(Hub::default(), 64).await;
    let _first = Client::open(addr, "board=g-1&client=taken", "guest-a").await.expect("first");
    assert_eq!(Client::open(addr, "board=g-1&client=taken", "guest-b").await.err(), Some(409), "another person cannot claim a live id");
    assert!(Client::open(addr, "board=g-1&client=taken", "guest-a").await.is_ok(), "the same person may reconnect");
}

#[tokio::test]
async fn reconnecting_keeps_presence_of_the_replacement() {
    let (_env, addr) = start(Hub::default(), 64).await;
    let mut watcher = Client::open(addr, "board=g-1&client=watcher", "owner").await.expect("watcher");
    let mut old = Client::open(addr, "board=g-1&client=same", "owner").await.expect("old");
    old.send(json!({"type": "presence", "x": 1})).await;
    watcher.next(is("presence")).await;
    let mut replacement = Client::open(addr, "board=g-1&client=same", "owner").await.expect("replacement");
    let _ = old.ws.close(None).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    replacement.send(json!({"type": "presence", "x": 2})).await;
    watcher.next(|m| m["type"] == "presence" && m["peer"]["x"] == 2.0).await;
    assert_eq!(watcher.saw("presence-left"), 0, "a closing connection does not erase its replacement");
    let _ = replacement.ws.close(None).await;
    watcher.next(is("presence-left")).await;
}

#[tokio::test]
async fn board_events_are_scoped_ordered_and_skip_their_origin() {
    let (env, addr) = start(Hub::default(), 1024).await;
    let mut a = Client::open(addr, "board=g-1&client=a", "owner").await.expect("a");
    let mut b = Client::open(addr, "board=g-1&client=b", "owner").await.expect("b");
    let other = Client::open(addr, "board=g-2&client=c", "owner").await.expect("c");
    for rev in 1..=50u64 {
        env.backend.emit(StoreEvent::Ops { board_id: "g-1".into(), ops: json!({"objects": {"n": {"rev": rev}}}), rev, origin: Some("a".into()) });
    }
    env.backend.emit(StoreEvent::Meta { board_id: "g-1".into(), meta: json!({"boardId": "g-1", "name": "Renamed", "rev": 51}) });
    let mut revs = Vec::new();
    for _ in 0..50 {
        revs.push(b.next(is("ops")).await["rev"].as_u64().unwrap_or(0));
    }
    assert_eq!(revs, (1..=50).collect::<Vec<u64>>(), "operations arrive in commit order");
    let meta = b.next(is("meta")).await;
    assert_eq!((meta["name"].clone(), meta["boardId"].clone()), (json!("Renamed"), json!("g-1")));
    a.next(is("meta")).await;
    assert_eq!(a.saw("ops"), 0, "no echo to the origin");
    assert_eq!(other.saw("ops"), 0, "other boards hear nothing");
    env.backend.emit(StoreEvent::BoardDeleted { id: "g-1".into() });
    a.next(is("board-deleted")).await;
}

#[tokio::test]
async fn revoked_access_closes_with_1008_and_leaks_nothing() {
    let (env, addr) = start(Hub::default(), 64).await;
    let mut guest = Client::open(addr, "board=g-1&client=guest", "guest-a").await.expect("guest");
    let mut stays = Client::open(addr, "board=g-1&client=stays", "owner").await.expect("owner");
    env.backend.revoke("guest-a");
    env.backend.emit(StoreEvent::Workspace { index: Arc::new(Index::default()) });
    guest.next(is("access-revoked")).await;
    assert_eq!(guest.closed().await, Some(1008));
    stays.next(is("workspace")).await;
    // After revocation the next ops event is not delivered to the revoked client either.
    env.backend.emit(StoreEvent::Ops { board_id: "g-1".into(), ops: json!({}), rev: 1, origin: None });
    stays.next(is("ops")).await;
    assert_eq!(guest.saw("ops"), 0);
}

#[tokio::test]
async fn an_ops_event_also_finds_revoked_clients() {
    let (env, addr) = start(Hub::default(), 64).await;
    let mut guest = Client::open(addr, "board=g-1&client=guest", "guest-a").await.expect("guest");
    env.backend.revoke("guest-a");
    env.backend.emit(StoreEvent::Ops { board_id: "g-1".into(), ops: json!({}), rev: 1, origin: None });
    guest.next(is("access-revoked")).await;
    assert_eq!(guest.closed().await, Some(1008));
}

#[tokio::test]
async fn messages_are_checked_again_on_arrival() {
    let (env, addr) = start(Hub::default(), 64).await;
    let mut guest = Client::open(addr, "board=g-1&client=guest", "guest-a").await.expect("guest");
    env.backend.revoke("guest-a");
    guest.send(json!({"type": "presence", "x": 1})).await;
    guest.next(is("access-revoked")).await;
    assert_eq!(guest.closed().await, Some(1008));
}

#[tokio::test]
async fn bad_messages_close_with_the_right_codes() {
    let (env, addr) = start(Hub::default(), 64).await;
    let cases: Vec<(&str, tungstenite::Message, u16)> = vec![
        ("broken json", tungstenite::Message::text("{broken"), 1008),
        ("binary", tungstenite::Message::binary(vec![1, 2]), 1008),
        ("unsafe key", tungstenite::Message::text(r#"{"type":"presence","__proto__":{}}"#), 1008),
        ("unknown type", tungstenite::Message::text(r#"{"type":"ping"}"#), 1008),
        ("array", tungstenite::Message::text("[1]"), 1008),
        ("too big", tungstenite::Message::text("x".repeat(MAX_MESSAGE + 1)), 1009),
    ];
    for (what, message, code) in cases {
        let mut client = Client::open(addr, "board=g-1&client=bad", "owner").await.expect("client");
        client.ws.send(message).await.expect("send");
        assert_eq!(client.closed().await, Some(code), "{what}");
    }
    // Presence needs a board.
    let mut boardless = Client::open(addr, "client=boardless", "owner").await.expect("client");
    boardless.send(json!({"type": "presence", "x": 1})).await;
    assert_eq!(boardless.closed().await, Some(1008));
    for _ in 0..100 {
        if env.hub.client_count() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(env.hub.client_count(), 0, "every offender is gone");
}

#[tokio::test]
async fn signals_are_relayed_limited_and_never_echoed() {
    let (_env, addr) = start(Hub::default(), 64).await;
    let mut sender = Client::open(addr, "board=g-1&client=sender", "owner").await.expect("sender");
    let mut viewer = Client::open(addr, "board=g-1&client=viewer", "viewer").await.expect("viewer");
    let elsewhere = Client::open(addr, "board=g-2&client=elsewhere", "owner").await.expect("elsewhere");
    sender.send(json!({"type": "presence", "name": "Ada"})).await;
    viewer.next(is("presence")).await;
    sender.send(json!({"type": "signal", "kind": "confetti", "data": {"x": 1}})).await;
    let relayed = viewer.next(is("signal")).await;
    assert_eq!(relayed, json!({"type": "signal", "from": "sender", "name": "Ada", "kind": "confetti", "data": {"x": 1}}));
    // Viewers may signal too; view-only does not limit presence and signals.
    viewer.send(json!({"type": "signal", "kind": "wave"})).await;
    let back = sender.next(is("signal")).await;
    assert_eq!((back["from"].clone(), back["data"].clone()), (json!("viewer"), Value::Null));
    assert_eq!(sender.saw("signal"), 0, "never echoed");
    assert_eq!(elsewhere.saw("signal"), 0, "other boards do not hear it");

    // More than 40 a second are dropped without closing anything.
    tokio::time::sleep(Duration::from_millis(1100)).await;
    for i in 0..60 {
        sender.send(json!({"type": "signal", "kind": "tick", "data": i})).await;
    }
    sender.send(json!({"type": "presence", "x": 99})).await;
    viewer.next(|m| m["type"] == "presence" && m["peer"]["x"] == 99.0).await;
    let ticks = viewer.seen.iter().filter(|m| m["type"] == "signal").count();
    assert_eq!(ticks, 40, "the limit is 40 per second");
    assert_eq!(viewer.seen.iter().filter(|m| m["type"] == "signal").map(|m| m["data"].as_i64().unwrap_or(-1)).next(), Some(0));

    // Not a valid kind, or too large: refused like any invalid message.
    for bad in [json!({"type": "signal", "kind": "Bad"}), json!({"type": "signal", "kind": "1x"}), json!({"type": "signal", "kind": "a".repeat(33)}),
        json!({"type": "signal"}), json!({"type": "signal", "kind": "big", "data": "x".repeat(MAX_SIGNAL)})] {
        let mut client = Client::open(addr, "board=g-1&client=bad", "owner").await.expect("client");
        client.send(bad.clone()).await;
        assert_eq!(client.closed().await, Some(1008), "{bad}");
    }
    let mut at_limit = Client::open(addr, "board=g-1&client=limit", "owner").await.expect("client");
    let padding = "x".repeat(MAX_SIGNAL - r#"{"type":"signal","kind":"big","data":""}"#.len());
    at_limit.send(json!({"type": "signal", "kind": "big", "data": padding})).await;
    viewer.next(|m| m["type"] == "signal" && m["kind"] == "big").await;
}

#[test]
fn signal_kinds() {
    for good in ["a", "wave", "x-1", "a0123456789012345678901234567890"] {
        assert!(valid_signal_kind(good), "{good}");
    }
    for bad in ["", "A", "1a", "-a", "a b", "a_b", "a01234567890123456789012345678901", "é"] {
        assert!(!valid_signal_kind(bad), "{bad}");
    }
}

#[tokio::test]
async fn a_client_that_falls_behind_is_dropped_not_waited_for() {
    let (env, addr) = start(Hub::default(), 64).await;
    let mut healthy = Client::open(addr, "board=g-1&client=healthy", "owner").await.expect("healthy");
    tokio::spawn(async move { while healthy.ws.next().await.is_some() {} });
    // Never reads after connecting.
    let _stalled = Client::open(addr, "board=g-1&client=stalled", "owner").await.expect("stalled");
    assert_eq!(env.hub.client_count(), 2);
    let chunk = json!({"type": "blob", "data": "x".repeat(256 * 1024)});
    for _ in 0..400 {
        env.hub.send_to_board("g-1", &chunk, None);
        tokio::task::yield_now().await;
        if env.hub.client_count() < 2 {
            break;
        }
    }
    let mut waited = 0;
    while env.hub.client_count() > 1 && waited < 100 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        waited += 1;
    }
    assert_eq!(env.hub.client_count(), 1, "the stalled viewer was disconnected, the healthy one was not");
}

#[tokio::test]
async fn a_lagging_event_stream_resends_fresh_boards() {
    let (env, addr) = start(Hub::default(), 4).await;
    let mut board = Board { id: "g-1".into(), name: "Fresh".into(), folder_id: None, rev: 99, created_at: 0.0, updated_at: 0.0, settings: Default::default(), objects: Default::default(), strokes: Default::default(), deleted: Default::default(), extra: Default::default() };
    board.name = "Fresh copy".into();
    env.backend.boards.lock().map(|mut b| b.insert("g-1".into(), Arc::new(board))).ok();
    let mut client = Client::open(addr, "board=g-1&client=a", "guest-a").await.expect("a");
    let mut owner = Client::open(addr, "board=g-2&client=other", "owner").await.expect("other");
    // Far more events than the channel holds, sent without letting the hub run in between.
    for rev in 0..200 {
        env.backend.emit(StoreEvent::Ops { board_id: "g-1".into(), ops: json!({}), rev, origin: None });
    }
    let fresh = client.next(is("board")).await;
    assert_eq!(fresh["board"]["name"], "Fresh copy");
    assert_eq!(fresh["board"]["rev"], 99);
    client.next(is("workspace")).await;
    owner.next(is("workspace")).await;
}

#[tokio::test]
async fn pings_keep_flowing_and_dead_clients_are_dropped() {
    let (env, addr) = start(Hub::with_timing(Duration::from_millis(80), PRESENCE_TTL), 64).await;
    let mut client = Client::open(addr, "board=g-1&client=a", "owner").await.expect("client");
    for _ in 0..3 {
        client.next(is("ping")).await;
        // Reading answers protocol pings automatically; the server stays satisfied.
    }
    assert_eq!(env.hub.client_count(), 1);
    // A client that stops reading stops answering pings and is terminated.
    let mut request = format!("ws://{addr}/events?board=g-1&client=mute").into_client_request().expect("request");
    request.headers_mut().insert("cookie", "t=owner".parse().expect("cookie"));
    let (mute, _) = tokio_tungstenite::connect_async(request).await.expect("connect");
    let mut waited = 0;
    while env.hub.client_count() > 1 && waited < 60 {
        client.next(is("ping")).await;
        waited += 1;
    }
    assert_eq!(env.hub.client_count(), 1, "the mute client was dropped");
    drop(mute);
}

#[tokio::test]
async fn shutdown_closes_every_socket_with_1001() {
    let (env, addr) = start(Hub::default(), 64).await;
    let mut a = Client::open(addr, "board=g-1&client=a", "owner").await.expect("a");
    let mut b = Client::open(addr, "client=b", "owner").await.expect("b");
    env.hub.shutdown().await;
    assert_eq!(a.closed().await, Some(1001));
    assert_eq!(b.closed().await, Some(1001));
    assert_eq!(env.hub.client_count(), 0);
    assert!(env.hub.is_shutting_down());
}

#[tokio::test]
async fn disconnecting_a_host_drops_its_clients() {
    let (env, addr) = start(Hub::default(), 64).await;
    let mut request = format!("ws://{addr}/events?board=g-1&client=a").into_client_request().expect("request");
    request.headers_mut().insert("cookie", "t=owner".parse().expect("cookie"));
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.expect("connect");
    let _ = ws.next().await;
    assert_eq!(env.hub.client_count(), 1);
    // Clients here came as host 127.0.0.1.
    env.hub.disconnect_host("other.example");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(env.hub.client_count(), 1);
    env.hub.disconnect_host("127.0.0.1");
    let mut waited = 0;
    while env.hub.client_count() > 0 && waited < 50 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        waited += 1;
    }
    assert_eq!(env.hub.client_count(), 0);
}
