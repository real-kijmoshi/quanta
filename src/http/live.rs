//! WebSocket live sync at /api/events. Port of the live section of server/index.mjs.
//!
//! One `Hub` holds every connected client. Each client has its own byte-bounded
//! queue: a viewer that cannot keep up is dropped (it reloads a snapshot when it
//! reconnects) instead of making the server hold on to everything. A broadcast is
//! serialized once and the same bytes are queued for everybody.
use crate::{
    access,
    error::Result,
    model::*,
    now_ms, validation, App,
};
use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt, stream::SplitSink};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Notify, broadcast, mpsc};
use tokio_util::sync::CancellationToken;

/// A client that falls this far behind is disconnected.
pub const QUEUE_LIMIT: usize = 1024 * 1024;
/// Largest message a client may send.
pub const MAX_MESSAGE: usize = 512 * 1024;
/// A signal message, as sent by the client, may be this long.
pub const MAX_SIGNAL: usize = 8 * 1024;
/// More signals than this per second from one client are dropped.
pub const SIGNALS_PER_SECOND: u32 = 40;
/// Cursor and live-ink messages beyond this in one second are skipped, so one guest
/// cannot flood everybody else on the board. Ordinary use stays far below both.
const PRESENCE_PER_SECOND: u32 = 200;
const PRESENCE_BYTES_PER_SECOND: usize = 8 * 1024 * 1024;
const PING_EVERY: Duration = Duration::from_secs(25);
const PRESENCE_TTL: Duration = Duration::from_secs(45);
/// How long a closing socket may wait for the other side to answer the close.
const CLOSE_GRACE: Duration = Duration::from_secs(2);

type Boxed<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// What the hub needs from the rest of the server. The real implementation is
/// `AppBackend`; tests use a fake so the hub runs without a store.
pub trait Backend: Send + Sync + 'static {
    fn index(&self) -> Arc<Index>;
    /// Who this connection is now. Err means access is gone.
    fn access(&self, request: &RequestInfo, index: &Index) -> Result<Access>;
    fn can_board(&self, index: &Index, access: &Access, board: &str) -> bool;
    /// The workspace as this person may see it.
    fn workspace(&self, index: &Index, access: &Access) -> Value;
    fn validate(&self, value: &Value) -> Result<()>;
    fn board(&self, id: &str) -> Boxed<'_, Option<Arc<Board>>>;
    fn subscribe(&self) -> broadcast::Receiver<StoreEvent>;
}

pub struct AppBackend(pub App);
impl Backend for AppBackend {
    fn index(&self) -> Arc<Index> {
        self.0.store.index()
    }
    fn access(&self, request: &RequestInfo, index: &Index) -> Result<Access> {
        access::access_for(&self.0, request, index)
    }
    fn can_board(&self, index: &Index, access: &Access, board: &str) -> bool {
        access::can_board(index, access, board)
    }
    fn workspace(&self, index: &Index, access: &Access) -> Value {
        access::visible_workspace(index, access)
    }
    fn validate(&self, value: &Value) -> Result<()> {
        validation::validate_json(value)
    }
    fn board(&self, id: &str) -> Boxed<'_, Option<Arc<Board>>> {
        let id = id.to_string();
        Box::pin(async move { self.0.store.board(&id).await.ok().flatten() })
    }
    fn subscribe(&self) -> broadcast::Receiver<StoreEvent> {
        self.0.store.subscribe()
    }
}

enum Out {
    Text(Bytes),
    Ping,
    Close(u16, &'static str),
}

struct Client {
    seq: u64,
    id: String,
    request: RequestInfo,
    board_id: Option<String>,
    identity: String,
    guest_name: Option<String>,
    tx: mpsc::UnboundedSender<Out>,
    /// Bytes queued and not yet written to the socket.
    queued: AtomicUsize,
    closing: AtomicBool,
    kill: CancellationToken,
    signals: Mutex<(Instant, u32)>,
    presence: Mutex<(Instant, u32, usize)>,
}

impl Client {
    fn push(&self, text: &Bytes) {
        if self.closing.load(Ordering::Relaxed) {
            return;
        }
        // Judge the backlog before adding to it, so one large board still reaches an idle client.
        if self.queued.load(Ordering::Relaxed) > QUEUE_LIMIT {
            self.kill.cancel();
            return;
        }
        self.queued.fetch_add(text.len(), Ordering::Relaxed);
        if self.tx.send(Out::Text(text.clone())).is_err() {
            self.kill.cancel();
        }
    }
    fn close(&self, code: u16, reason: &'static str) {
        if !self.closing.swap(true, Ordering::Relaxed) && self.tx.send(Out::Close(code, reason)).is_err() {
            self.kill.cancel();
        }
    }
    fn revoke(&self) {
        self.push(&Bytes::from_static(br#"{"type":"access-revoked"}"#));
        self.close(1008, "Access revoked");
    }
    fn hostname(&self) -> String {
        self.request.hostname()
    }
    fn allow_presence(&self, bytes: usize) -> bool {
        let Ok(mut window) = self.presence.lock() else { return false };
        if window.0.elapsed() >= Duration::from_secs(1) {
            *window = (Instant::now(), 0, 0);
        }
        window.1 += 1;
        window.2 += bytes;
        window.1 <= PRESENCE_PER_SECOND && window.2 <= PRESENCE_BYTES_PER_SECOND
    }
    /// At most `SIGNALS_PER_SECOND` in any one-second window.
    fn allow_signal(&self) -> bool {
        let Ok(mut window) = self.signals.lock() else { return false };
        if window.0.elapsed() >= Duration::from_secs(1) {
            *window = (Instant::now(), 0);
        }
        window.1 += 1;
        window.1 <= SIGNALS_PER_SECOND
    }
}

/// `#rrggbb`. Other people's browsers put it into a style.
fn plain_color(color: &str) -> bool {
    color.len() == 7 && color.starts_with('#') && color[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

#[derive(Clone)]
struct Peer {
    board_id: String,
    name: String,
    color: String,
    x: f64,
    y: f64,
    view: Value,
    sel: Vec<Value>,
    editing: Value,
    at: Instant,
}
impl Peer {
    fn json(&self, id: &str) -> Map<String, Value> {
        let mut peer = Map::new();
        peer.insert("id".into(), id.into());
        peer.insert("boardId".into(), self.board_id.clone().into());
        peer.insert("name".into(), self.name.clone().into());
        peer.insert("color".into(), self.color.clone().into());
        peer.insert("x".into(), json!(self.x));
        peer.insert("y".into(), json!(self.y));
        peer.insert("view".into(), self.view.clone());
        peer.insert("sel".into(), Value::Array(self.sel.clone()));
        peer.insert("editing".into(), self.editing.clone());
        peer.insert("at".into(), json!(now_ms()));
        peer
    }
}

/// Who a connection is, as decided before the upgrade.
pub struct Join {
    pub id: String,
    pub request: RequestInfo,
    pub board_id: Option<String>,
    /// What an invited guest asked to be called (`as=` in the address).
    pub guest_name: Option<String>,
    pub identity: String,
}

pub struct Hub {
    clients: Mutex<HashMap<u64, Arc<Client>>>,
    presence: Mutex<HashMap<String, Peer>>,
    next: AtomicU64,
    closing: AtomicBool,
    gone: Notify,
    ping_every: Duration,
    presence_ttl: Duration,
}

impl Default for Hub {
    fn default() -> Self {
        Self::with_timing(PING_EVERY, PRESENCE_TTL)
    }
}

fn text(value: &impl Serialize) -> Bytes {
    Bytes::from(serde_json::to_vec(value).unwrap_or_default())
}

fn truncate(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

impl Hub {
    pub fn with_timing(ping_every: Duration, presence_ttl: Duration) -> Self {
        Self {
            clients: Mutex::default(),
            presence: Mutex::default(),
            next: AtomicU64::new(1),
            closing: AtomicBool::new(false),
            gone: Notify::new(),
            ping_every,
            presence_ttl,
        }
    }

    fn snapshot(&self) -> Vec<Arc<Client>> {
        self.clients.lock().map(|clients| clients.values().cloned().collect()).unwrap_or_default()
    }

    pub fn client_count(&self) -> usize {
        self.clients.lock().map(|clients| clients.len()).unwrap_or(0)
    }

    pub fn is_shutting_down(&self) -> bool {
        self.closing.load(Ordering::Relaxed)
    }

    /// Another person already uses this client id.
    pub fn identity_taken(&self, id: &str, identity: &str) -> bool {
        self.snapshot().iter().any(|client| client.id == id && client.identity != identity)
    }

    /// Send to everyone on a board, except one client id. The caller has already
    /// decided the payload is fit for every viewer of that board.
    pub fn send_to_board(&self, board: &str, payload: &Value, except: Option<&str>) {
        let bytes = text(payload);
        for client in self.snapshot() {
            if client.board_id.as_deref() == Some(board) && except != Some(client.id.as_str()) {
                client.push(&bytes);
            }
        }
    }

    /// Drop whoever connected through this hostname.
    pub fn disconnect_host(&self, hostname: &str) {
        let hostname = hostname.to_ascii_lowercase();
        for client in self.snapshot() {
            if client.hostname() == hostname {
                client.kill.cancel();
            }
        }
    }

    /// Close every socket with 1001 and wait until they are gone.
    pub async fn shutdown(&self) {
        self.closing.store(true, Ordering::Relaxed);
        for client in self.snapshot() {
            client.close(1001, "Server shutting down");
        }
        loop {
            let waiting = self.gone.notified();
            tokio::pin!(waiting);
            waiting.as_mut().enable();
            if self.client_count() == 0 {
                return;
            }
            let _ = tokio::time::timeout(Duration::from_millis(100), waiting).await;
        }
    }

    // ---------------------------------------------------------------- presence

    fn presence_for(&self, board: Option<&str>, except: &str) -> Vec<Value> {
        let Some(board) = board else { return Vec::new() };
        let Ok(mut presence) = self.presence.lock() else { return Vec::new() };
        presence.retain(|_, peer| peer.at.elapsed() <= self.presence_ttl);
        presence.iter().filter(|(id, peer)| peer.board_id == board && id.as_str() != except).map(|(id, peer)| Value::Object(peer.json(id))).collect()
    }

    /// The name others see: owners say their own, guests get the one on their invitation
    /// or the one they chose when connecting, accounts keep their own.
    fn display_name(client: &Client, access: &Access, requested: Option<&str>) -> String {
        let name = if access.owner {
            requested.unwrap_or("Someone").to_string()
        } else if let (None, Some(guest)) = (&access.user_id, client.guest_name.as_deref().filter(|n| !n.is_empty())) {
            guest.to_string()
        } else {
            access.name.clone().unwrap_or_else(|| "Guest".into())
        };
        truncate(&name, 40)
    }

    fn update_presence(&self, backend: &dyn Backend, index: &Index, client: &Client, access: &Access, body: &Value, board: &str) {
        let previous = self.presence.lock().ok().and_then(|p| p.get(&client.id).filter(|peer| peer.board_id == board).cloned());
        let finite = |key: &str| body.get(key).and_then(Value::as_f64).filter(|n| n.is_finite());
        let peer = Peer {
            board_id: board.to_string(),
            name: Self::display_name(client, access, body.get("name").and_then(Value::as_str)),
            color: body.get("color").and_then(Value::as_str).filter(|color| plain_color(color)).unwrap_or("#5a67eb").to_string(),
            x: finite("x").or(previous.as_ref().map(|p| p.x)).unwrap_or(0.0),
            y: finite("y").or(previous.as_ref().map(|p| p.y)).unwrap_or(0.0),
            view: match body.get("view") {
                Some(view) if view.is_object() => view.clone(),
                _ => previous.as_ref().map_or(Value::Null, |p| p.view.clone()),
            },
            sel: match body.get("sel") {
                Some(Value::Array(list)) => list.iter().take(200).cloned().collect(),
                _ => previous.as_ref().map(|p| p.sel.clone()).unwrap_or_default(),
            },
            editing: body.get("editing").cloned().unwrap_or(Value::Null),
            at: Instant::now(),
        };
        let mut shown = peer.json(&client.id);
        if let Some(ink) = body.get("ink").filter(|ink| ink.is_object()) {
            shown.insert("ink".into(), ink.clone());
        } else {
            shown.insert("ink".into(), Value::Null);
        }
        if let Ok(mut presence) = self.presence.lock() {
            presence.insert(client.id.clone(), peer);
        }
        let payload = text(&json!({"type": "presence", "peer": shown}));
        self.relay(backend, index, board, &payload, Some(&client.id));
    }

    // --------------------------------------------------------------- delivery

    /// Everyone on `board` who may still see it. Clients whose access is gone are
    /// told and closed, wherever they are.
    fn fanout(&self, backend: &dyn Backend, index: &Index, board: &str, payload: &Bytes, except: Option<&str>) {
        for client in self.snapshot() {
            let Ok(access) = backend.access(&client.request, index) else {
                client.revoke();
                continue;
            };
            if client.board_id.as_deref() != Some(board) || except == Some(client.id.as_str()) {
                continue;
            }
            if backend.can_board(index, &access, board) {
                client.push(payload);
            }
        }
    }

    /// Cursors and signals: only to the board's own viewers, each checked first. Everyone
    /// else is checked by the next store event, their own messages and the heartbeat.
    fn relay(&self, backend: &dyn Backend, index: &Index, board: &str, payload: &Bytes, except: Option<&str>) {
        for client in self.snapshot() {
            if client.board_id.as_deref() != Some(board) || except == Some(client.id.as_str()) {
                continue;
            }
            match backend.access(&client.request, index) {
                Ok(access) if backend.can_board(index, &access, board) => client.push(payload),
                Ok(_) => {}
                Err(_) => client.revoke(),
            }
        }
    }

    /// Tell everyone the workspace changed, each with their own view of it.
    fn send_workspaces(&self, backend: &dyn Backend, index: &Index) {
        for client in self.snapshot() {
            let Ok(access) = backend.access(&client.request, index) else {
                client.revoke();
                continue;
            };
            client.push(&text(&json!({"type": "workspace", "workspace": backend.workspace(index, &access)})));
            if let Some(board) = &client.board_id
                && !backend.can_board(index, &access, board) {
                    client.push(&text(&json!({"type": "board-deleted", "id": board})));
                    client.close(1008, "Access revoked");
                }
        }
    }

    /// Hosted sign-ins and sign-outs change what people may see without touching the store.
    pub fn workspace_changed(&self, backend: &dyn Backend) {
        self.send_workspaces(backend, &backend.index());
    }

    fn dispatch(&self, backend: &dyn Backend, event: StoreEvent) {
        let index = backend.index();
        match event {
            StoreEvent::Workspace { index } => self.send_workspaces(backend, &index),
            StoreEvent::Board { board, origin } => {
                #[derive(Serialize)]
                struct Message<'a> {
                    r#type: &'static str,
                    board: &'a Board,
                }
                let payload = text(&Message { r#type: "board", board: &board });
                self.fanout(backend, &index, &board.id, &payload, origin.as_deref());
            }
            StoreEvent::Ops { board_id, ops, rev, origin } => {
                let payload = text(&json!({"type": "ops", "boardId": board_id, "ops": ops, "rev": rev}));
                self.fanout(backend, &index, &board_id, &payload, origin.as_deref());
            }
            StoreEvent::Meta { board_id, meta } => {
                let mut message = Map::new();
                message.insert("type".into(), "meta".into());
                if let Value::Object(fields) = meta {
                    message.extend(fields);
                }
                self.fanout(backend, &index, &board_id, &text(&Value::Object(message)), None);
            }
            StoreEvent::BoardDeleted { id } => {
                self.fanout(backend, &index, &id, &text(&json!({"type": "board-deleted", "id": id})), None);
            }
        }
    }

    /// A receiver that missed events cannot know what it missed: give everyone a
    /// fresh copy of their board and workspace so nobody silently diverges.
    async fn resync(&self, backend: &dyn Backend) {
        let index = backend.index();
        let mut boards: HashMap<String, Option<Bytes>> = HashMap::new();
        for client in self.snapshot() {
            let Some(id) = &client.board_id else { continue };
            if !boards.contains_key(id) {
                let fresh = backend.board(id).await.map(|board| {
                    #[derive(Serialize)]
                    struct Message<'a> {
                        r#type: &'static str,
                        board: &'a Board,
                    }
                    text(&Message { r#type: "board", board: &board })
                });
                boards.insert(id.clone(), fresh);
            }
        }
        for client in self.snapshot() {
            let Ok(access) = backend.access(&client.request, &index) else {
                client.revoke();
                continue;
            };
            if let Some(Some(payload)) = client.board_id.as_ref().and_then(|id| boards.get(id))
                && client.board_id.as_deref().is_some_and(|id| backend.can_board(&index, &access, id)) {
                    client.push(payload);
                }
        }
        self.send_workspaces(backend, &index);
    }

    /// Consumes store events until `stop`. Events are handled one at a time, in
    /// order, so every client sees the operations of a board in commit order.
    pub async fn run(&self, backend: Arc<dyn Backend>, mut events: broadcast::Receiver<StoreEvent>, stop: CancellationToken) {
        loop {
            tokio::select! {
                _ = stop.cancelled() => return,
                event = events.recv() => match event {
                    Ok(event) => self.dispatch(backend.as_ref(), event),
                    Err(broadcast::error::RecvError::Lagged(missed)) => {
                        eprintln!("quanta: live sync missed {missed} changes; sending fresh boards");
                        self.resync(backend.as_ref()).await;
                    }
                    Err(broadcast::error::RecvError::Closed) => return,
                },
            }
        }
    }

    // ------------------------------------------------------------ connections

    /// Takes over a socket that has been upgraded. Returns when it is closed.
    pub async fn serve(&self, backend: Arc<dyn Backend>, socket: WebSocket, join: Join, conn: CancellationToken) {
        let kill = conn.child_token();
        let (tx, rx) = mpsc::unbounded_channel();
        let client = Arc::new(Client {
            seq: self.next.fetch_add(1, Ordering::Relaxed),
            id: join.id,
            request: join.request,
            board_id: join.board_id,
            identity: join.identity,
            guest_name: join.guest_name,
            tx,
            queued: AtomicUsize::new(0),
            closing: AtomicBool::new(false),
            kill: kill.clone(),
            signals: Mutex::new((Instant::now(), 0)),
            presence: Mutex::new((Instant::now(), 0, 0)),
        });
        let (sink, mut stream) = socket.split();
        let writer = tokio::spawn(write_loop(sink, rx, client.clone()));

        // Register and greet under one lock, so no broadcast can arrive before the hello.
        {
            let Ok(mut clients) = self.clients.lock() else { return };
            let index = backend.index();
            let access = backend.access(&client.request, &index);
            // Two people may race for one id; the later one is refused here.
            if clients.values().any(|other| other.id == client.id && other.identity != client.identity) {
                client.close(1008, "Client identity is already in use");
            }
            clients.insert(client.seq, client.clone());
            client.push(&text(&json!({"type": "hello", "clientId": client.id, "peers": self.presence_for(client.board_id.as_deref(), &client.id)})));
            match access {
                Ok(access) => client.push(&text(&json!({"type": "workspace", "workspace": backend.workspace(&index, &access)}))),
                Err(_) => client.revoke(),
            }
        }

        let mut alive = true;
        let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + self.ping_every, self.ping_every);
        loop {
            tokio::select! {
                _ = kill.cancelled() => break,
                _ = ping.tick() => {
                    let index = backend.index();
                    let access = backend.access(&client.request, &index);
                    let allowed = access.is_ok_and(|a| client.board_id.as_deref().is_none_or(|b| backend.can_board(&index, &a, b)));
                    if !allowed {
                        client.revoke();
                    } else if !alive {
                        break;
                    } else {
                        alive = false;
                        let _ = client.tx.send(Out::Ping);
                        // Browsers cannot observe protocol pings; this feeds their watchdog.
                        client.push(&Bytes::from_static(br#"{"type":"ping"}"#));
                    }
                }
                message = stream.next() => match message {
                    None => break,
                    Some(Err(error)) => {
                        if error.to_string().contains("Space limit exceeded") {
                            client.close(1009, "Message too big");
                            // Reading cannot continue; give the close a moment to be written.
                            tokio::time::sleep(Duration::from_millis(200)).await;
                        }
                        break;
                    }
                    Some(Ok(message)) => {
                        alive = true;
                        match message {
                            Message::Text(body) => self.handle_text(backend.as_ref(), &client, body.as_str()),
                            Message::Binary(_) => client.close(1008, "Invalid live message"),
                            Message::Close(_) => {
                                // The reply to the close frame is sent by the protocol layer.
                                client.closing.store(true, Ordering::Relaxed);
                            }
                            Message::Ping(_) | Message::Pong(_) => {}
                        }
                    }
                },
            }
        }
        kill.cancel();
        let _ = writer.await;
        // A socket carries one client: when it ends, the connection is done.
        conn.cancel();

        if let Ok(mut clients) = self.clients.lock() {
            clients.remove(&client.seq);
        }
        // A closing connection must not erase the presence of its replacement.
        if !self.snapshot().iter().any(|other| other.id == client.id) {
            let left = self.presence.lock().ok().and_then(|mut presence| presence.remove(&client.id));
            if let Some(peer) = left {
                let index = backend.index();
                self.relay(backend.as_ref(), &index, &peer.board_id, &text(&json!({"type": "presence-left", "id": client.id})), None);
            }
        }
        self.gone.notify_waiters();
    }

    /// Every message is checked again: access can be revoked between two frames.
    fn handle_text(&self, backend: &dyn Backend, client: &Client, raw: &str) {
        if raw.len() > MAX_MESSAGE {
            client.close(1009, "Message too big");
            return;
        }
        let index = backend.index();
        let access = match backend.access(&client.request, &index) {
            Ok(access) if client.board_id.as_deref().is_none_or(|board| backend.can_board(&index, &access, board)) => access,
            _ => return client.revoke(),
        };
        let invalid = || client.close(1008, "Invalid live message");
        let Ok(body) = serde_json::from_str::<Value>(raw) else { return invalid() };
        if backend.validate(&body).is_err() {
            return invalid();
        }
        let Some(board) = client.board_id.as_deref() else { return invalid() };
        match body.get("type").and_then(Value::as_str) {
            // The socket owns its board and identity; whatever the message says is ignored.
            Some("presence") if body.is_object() => {
                if client.allow_presence(raw.len()) {
                    self.update_presence(backend, &index, client, &access, &body, board);
                }
            }
            Some("signal") if body.is_object() => {
                let kind = body.get("kind").and_then(Value::as_str).unwrap_or("");
                if raw.len() > MAX_SIGNAL || !valid_signal_kind(kind) {
                    return invalid();
                }
                if !client.allow_signal() {
                    return;
                }
                let name = self.presence.lock().ok().and_then(|p| p.get(&client.id).map(|peer| peer.name.clone()))
                    .unwrap_or_else(|| Self::display_name(client, &access, None));
                let payload = text(&json!({"type": "signal", "from": client.id, "name": name, "kind": kind, "data": body.get("data").cloned().unwrap_or(Value::Null)}));
                self.relay(backend, &index, board, &payload, Some(&client.id));
            }
            _ => invalid(),
        }
    }
}

/// `^[a-z][a-z0-9-]{0,31}$`
pub fn valid_signal_kind(kind: &str) -> bool {
    let bytes = kind.as_bytes();
    (1..=32).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes[1..].iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

async fn write_loop(mut sink: SplitSink<WebSocket, Message>, mut rx: mpsc::UnboundedReceiver<Out>, client: Arc<Client>) {
    let kill = client.kill.clone();
    loop {
        let out = tokio::select! {
            _ = kill.cancelled() => break,
            out = rx.recv() => match out { Some(out) => out, None => break },
        };
        let (message, last) = match out {
            Out::Text(bytes) => {
                client.queued.fetch_sub(bytes.len(), Ordering::Relaxed);
                match Utf8Bytes::try_from(bytes) {
                    Ok(text) => (Message::Text(text), false),
                    Err(_) => continue,
                }
            }
            Out::Ping => (Message::Ping(Bytes::new()), false),
            Out::Close(code, reason) => (Message::Close(Some(CloseFrame { code, reason: reason.into() })), true),
        };
        let sent = tokio::select! {
            _ = kill.cancelled() => break,
            sent = sink.send(message) => sent,
        };
        if sent.is_err() {
            break;
        }
        if last {
            // Let the other side answer the close; then the socket goes either way.
            let _ = tokio::time::timeout(CLOSE_GRACE, kill.cancelled()).await;
            break;
        }
    }
    kill.cancel();
}

#[cfg(test)]
mod tests;
