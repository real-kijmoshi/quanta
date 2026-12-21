//! Startup, the listener (which sharing can move while running) and shutdown.
//!
//! The accept loop is our own, over hyper, so we hold every connection: the
//! listener can move between this computer and the network without dropping local
//! connections, and going back to local drops everyone else at once.
use crate::{
    AppState, App,
    ai::{self, Ai},
    auth::Auth,
    config::Config,
    connections::Connections,
    error::Error,
    exec::Runtimes,
    http::{self, Conn, Policy, live::Hub, policy::is_wildcard},
    sharing::{self, Control, Sharing},
    startup,
    store::Store,
};
use axum::{Router, body::Body, response::Response};
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::json;
use std::{
    collections::HashMap,
    convert::Infallible,
    future::Future,
    io::IsTerminal,
    net::{IpAddr, SocketAddr},
    pin::Pin,
    sync::{Arc, Mutex, OnceLock, Weak, atomic::{AtomicBool, AtomicU64, Ordering}},
    time::Duration,
};
use tokio::{net::{TcpListener, TcpStream}, sync::Notify};
use tokio_util::sync::CancellationToken;
use tower::ServiceExt;

/// Open connections get this long to finish when the server stops.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);
/// Time a client has to send a complete request head.
const HEADER_TIMEOUT: Duration = Duration::from_secs(15);

type Boxed<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// Answers "starting" until the application exists, then hands requests to it.
#[derive(Default)]
pub struct Gate {
    router: OnceLock<Router>,
}
impl Gate {
    pub fn set(&self, router: Router) {
        let _ = self.router.set(router);
    }
    async fn call(&self, request: axum::extract::Request) -> Response {
        match self.router.get() {
            Some(router) => match router.clone().oneshot(request).await {
                Ok(response) => response,
                Err(never) => match never {},
            },
            None => {
                let mut response = http::json_response(503, &json!({"error": "Quanta is starting"}));
                response.headers_mut().insert("retry-after", ::http::HeaderValue::from_static("1"));
                response
            }
        }
    }
}

struct Entry {
    peer: IpAddr,
    kill: CancellationToken,
}

/// Every open connection, including those of a listener that sharing has replaced.
#[derive(Default)]
struct Registry {
    open: Mutex<HashMap<u64, Entry>>,
    next: AtomicU64,
    graceful: CancellationToken,
    gone: Notify,
}

impl Registry {
    fn count(&self) -> usize {
        self.open.lock().map(|open| open.len()).unwrap_or(0)
    }
    /// Drop every connection that did not come from this computer.
    fn drop_remote(&self) {
        if let Ok(open) = self.open.lock() {
            for entry in open.values().filter(|e| !e.peer.to_canonical().is_loopback()) {
                entry.kill.cancel();
            }
        }
    }
    fn drop_all(&self) {
        if let Ok(open) = self.open.lock() {
            for entry in open.values() {
                entry.kill.cancel();
            }
        }
    }
    async fn wait_empty(&self) {
        loop {
            let waiting = self.gone.notified();
            tokio::pin!(waiting);
            waiting.as_mut().enable();
            if self.count() == 0 {
                return;
            }
            waiting.await;
        }
    }
}

struct Accepting {
    host: String,
    stop: CancellationToken,
    task: tokio::task::JoinHandle<()>,
}

/// The listening socket and the connections that came through it.
pub struct Listeners {
    port: u16,
    gate: Arc<Gate>,
    policy: Option<Arc<Policy>>,
    conns: Arc<Registry>,
    accepting: tokio::sync::Mutex<Option<Accepting>>,
    host: Mutex<String>,
    /// The port tunnels connect to, once one has been needed.
    public: tokio::sync::Mutex<Option<u16>>,
    public_stop: CancellationToken,
    closed: AtomicBool,
}

fn io_message(error: &std::io::Error) -> String {
    format!("{error}")
}

impl Listeners {
    /// Starts listening. Err is the reason the address cannot be used.
    pub async fn start(port: u16, host: &str, gate: Arc<Gate>, policy: Option<Arc<Policy>>) -> std::io::Result<Arc<Self>> {
        let listeners = Arc::new(Self {
            port,
            gate,
            policy,
            conns: Arc::default(),
            accepting: tokio::sync::Mutex::new(None),
            host: Mutex::new(host.to_string()),
            public: tokio::sync::Mutex::new(None),
            public_stop: CancellationToken::new(),
            closed: AtomicBool::new(false),
        });
        let socket = TcpListener::bind((host, port)).await?;
        *listeners.accepting.lock().await = Some(listeners.accept_on(socket, host));
        Ok(listeners)
    }

    pub fn bind_host(&self) -> String {
        self.host.lock().map(|h| h.clone()).unwrap_or_default()
    }

    pub fn connection_count(&self) -> usize {
        self.conns.count()
    }

    /// The port a tunnel must connect to. It is a listener of its own, so that nobody
    /// coming from the internet is ever taken for the person at this computer.
    pub async fn public_port(self: &Arc<Self>) -> std::io::Result<u16> {
        let mut public = self.public.lock().await;
        if let Some(port) = *public {
            return Ok(port);
        }
        let socket = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = socket.local_addr()?.port();
        tokio::spawn(self.clone().accept_loop(socket, self.public_stop.clone(), true));
        *public = Some(port);
        Ok(port)
    }

    fn accept_on(self: &Arc<Self>, socket: TcpListener, host: &str) -> Accepting {
        let stop = CancellationToken::new();
        let task = tokio::spawn(self.clone().accept_loop(socket, stop.clone(), false));
        Accepting { host: host.to_string(), stop, task }
    }

    async fn accept_loop(self: Arc<Self>, socket: TcpListener, stop: CancellationToken, public: bool) {
        loop {
            let accepted = tokio::select! {
                _ = stop.cancelled() => return,
                accepted = socket.accept() => accepted,
            };
            match accepted {
                Ok((stream, peer)) => {
                    tokio::spawn(self.clone().serve_connection(stream, peer, public));
                }
                // Out of file handles or a connection reset while queued: wait, carry on.
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
    }

    async fn serve_connection(self: Arc<Self>, stream: TcpStream, peer: SocketAddr, public: bool) {
        let _ = stream.set_nodelay(true);
        let kill = CancellationToken::new();
        let id = self.conns.next.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut open) = self.conns.open.lock() {
            open.insert(id, Entry { peer: peer.ip(), kill: kill.clone() });
        }
        let gate = self.gate.clone();
        let upgraded = Arc::new(AtomicBool::new(false));
        let conn = Conn { peer, public, token: kill.clone(), upgraded: upgraded.clone() };
        let service = service_fn(move |request: hyper::Request<hyper::body::Incoming>| {
            let (gate, conn) = (gate.clone(), conn.clone());
            async move {
                let mut request = request.map(Body::new);
                request.extensions_mut().insert(conn);
                Ok::<_, Infallible>(gate.call(request).await)
            }
        });
        let connection = hyper::server::conn::http1::Builder::new()
            .timer(TokioTimer::new())
            .header_read_timeout(HEADER_TIMEOUT)
            .serve_connection(TokioIo::new(stream), service)
            .with_upgrades();
        tokio::pin!(connection);
        let mut finishing = false;
        loop {
            tokio::select! {
                _ = connection.as_mut() => break,
                _ = kill.cancelled() => break,
                _ = self.conns.graceful.cancelled(), if !finishing => {
                    connection.as_mut().graceful_shutdown();
                    finishing = true;
                }
            }
        }
        // After an upgrade the live hub owns the socket until it cancels the token.
        if upgraded.load(Ordering::Relaxed) && !kill.is_cancelled() {
            kill.cancelled().await;
        }
        kill.cancel();
        if let Ok(mut open) = self.conns.open.lock() {
            open.remove(&id);
        }
        self.conns.gone.notify_waiters();
    }

    /// Listen on another address without restarting. Connections from this computer
    /// stay open; going back to this computer only drops everyone else at once.
    pub async fn rebind(self: &Arc<Self>, address: &str) -> std::result::Result<(), String> {
        let mut accepting = self.accepting.lock().await;
        if self.closed.load(Ordering::Relaxed) {
            return Ok(());
        }
        let previous = accepting.as_ref().map(|a| a.host.clone()).unwrap_or_else(|| self.bind_host());
        if address == previous || (is_wildcard(address) && is_wildcard(&previous)) {
            return Ok(());
        }
        // Another listener cannot take the port while this one holds it.
        if let Some(old) = accepting.take() {
            old.stop.cancel();
            let _ = old.task.await;
        }
        match TcpListener::bind((address, self.port)).await {
            Ok(socket) => {
                *accepting = Some(self.accept_on(socket, address));
                if let Ok(mut host) = self.host.lock() {
                    *host = address.to_string();
                }
                if let Some(policy) = &self.policy {
                    policy.set_bind_host(address);
                }
                if !is_wildcard(address) {
                    self.conns.drop_remote();
                }
                Ok(())
            }
            Err(error) => {
                if let Ok(socket) = TcpListener::bind((previous.as_str(), self.port)).await {
                    *accepting = Some(self.accept_on(socket, &previous));
                }
                Err(if error.kind() == std::io::ErrorKind::AddrInUse {
                    format!("Another program is using port {} on this network.", self.port)
                } else {
                    format!("Could not change sharing ({}).", io_message(&error))
                })
            }
        }
    }

    /// Stop listening, ask open connections to finish, and drop what is left after the grace period.
    pub async fn shutdown(&self, grace: Duration) {
        self.closed.store(true, Ordering::Relaxed);
        self.public_stop.cancel();
        if let Some(old) = self.accepting.lock().await.take() {
            old.stop.cancel();
            let _ = old.task.await;
        }
        self.conns.graceful.cancel();
        if tokio::time::timeout(grace, self.conns.wait_empty()).await.is_err() {
            self.conns.drop_all();
            let _ = tokio::time::timeout(Duration::from_secs(1), self.conns.wait_empty()).await;
        }
    }
}

/// Sharing's view of the server.
struct ServerControl {
    listeners: Arc<Listeners>,
    app: Weak<AppState>,
    port: u16,
}
impl Control for ServerControl {
    fn bind_host(&self) -> String {
        self.listeners.bind_host()
    }
    fn rebind(&self, address: &str) -> Boxed<Result<(), String>> {
        let (listeners, address) = (self.listeners.clone(), address.to_string());
        Box::pin(async move { listeners.rebind(&address).await })
    }
    fn public_port(&self) -> Boxed<Result<u16, String>> {
        let listeners = self.listeners.clone();
        Box::pin(async move { listeners.public_port().await.map_err(|error| format!("Could not prepare the internet link ({}).", io_message(&error))) })
    }
    fn lan_urls(&self) -> Vec<String> {
        if is_wildcard(&self.listeners.bind_host()) { sharing::lan_urls(self.port) } else { Vec::new() }
    }
    fn disconnect_host(&self, hostname: &str) {
        if let Some(app) = self.app.upgrade() {
            app.live.disconnect_host(hostname);
        }
    }
}

/// One line for a failure to open the workspace, in the words the old server used.
fn open_error(error: &Error, data: &str) -> String {
    let message = error.message.split('\n').next().unwrap_or_default();
    if let Some(rest) = message.strip_prefix("This workspace is already open in Quanta process ") {
        let pid = rest.split('.').next().unwrap_or_default();
        return format!("this workspace is already open in Quanta process {pid} (data folder {data}). Use that server, or choose another folder with --data or QUANTA_DATA.");
    }
    if message.starts_with("cannot write to the data folder") {
        return message.to_string();
    }
    let mut chars = message.chars();
    let lowered = chars.next().map(|first| first.to_lowercase().collect::<String>() + chars.as_str()).unwrap_or_default();
    format!("could not start: {lowered}")
}

/// The data folder must be writable before anything else touches it.
fn prepare_data(data: &std::path::Path) -> Result<(), String> {
    use std::io::ErrorKind::*;
    let fresh = !data.exists();
    std::fs::create_dir_all(data).map_err(|error| {
        let code = match error.kind() {
            NotADirectory => "ENOTDIR",
            AlreadyExists => "EEXIST",
            PermissionDenied => "EACCES",
            ReadOnlyFilesystem => "EROFS",
            StorageFull => "ENOSPC",
            _ => "EIO",
        };
        format!("cannot write to the data folder {} ({code}). Fix it, or choose another folder with --data or QUANTA_DATA.", data.display())
    })?;
    // A folder we make is for this person only: boards are plain files.
    #[cfg(unix)]
    if fresh {
        let _ = std::fs::set_permissions(data, std::os::unix::fs::PermissionsExt::from_mode(0o700));
    }
    #[cfg(not(unix))]
    let _ = fresh;
    Ok(())
}

fn language_names(available: &std::collections::BTreeMap<String, bool>) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for (key, _) in available.iter().filter(|(_, ok)| **ok) {
        let name = match key.as_str() {
            "javascript" | "node" => "JavaScript".to_string(),
            "python" => "Python".to_string(),
            other => other.to_string(),
        };
        if !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

/// Resolves when the process is asked to stop: Ctrl+C, SIGTERM, or (QUANTA_STDIN_CONTROL=1)
/// a "shutdown" line or the end of input on stdin.
async fn stop_requested() {
    let stdin = async {
        if crate::config::var("QUANTA_STDIN_CONTROL").as_deref() != Some("1") {
            return std::future::pending::<()>().await;
        }
        // A plain thread: a blocked read must not keep the runtime from finishing.
        let (tx, rx) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            let mut line = String::new();
            loop {
                line.clear();
                match std::io::stdin().read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) if line.trim().eq_ignore_ascii_case("shutdown") => break,
                    Ok(_) => {}
                }
            }
            let _ = tx.send(());
        });
        let _ = rx.await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = terminate => {}
        _ = stdin => {}
    }
}

/// Runs until Ctrl+C, SIGTERM, or a "shutdown" line / end of input on stdin when
/// QUANTA_STDIN_CONTROL=1. Err is one actionable line for the user (exit 1).
pub async fn run(config: Config) -> Result<(), String> {
    run_until(config, stop_requested()).await
}

/// Like `run`, but stops when `stop` resolves (tests, embedding).
pub async fn run_until(config: Config, stop: impl Future<Output = ()>) -> Result<(), String> {
    let (port, host) = (config.port, config.host.clone());
    // Both checks come first, so a busy port leaves the disk untouched.
    if startup::port_taken(port, &host).await {
        return Err(startup::port_in_use(port));
    }
    let gate = Arc::new(Gate::default());
    let policy = Arc::new(Policy::new(&config));
    let listeners = Listeners::start(port, &host, gate.clone(), Some(policy.clone()))
        .await
        .map_err(|error| startup::listen_error(&error, port, &host))?;

    let started = start(config, gate, policy, listeners.clone()).await;
    let app = match started {
        Ok(app) => app,
        Err(line) => {
            listeners.shutdown(Duration::from_secs(1)).await;
            return Err(line);
        }
    };

    stop.await;

    if let Some(sharing) = app.sharing.get() {
        sharing.close();
    }
    // Stop accepting and close the live sockets (1001); the rest finish or are cut off.
    let closing = listeners.shutdown(SHUTDOWN_GRACE);
    let live = tokio::time::timeout(SHUTDOWN_GRACE, app.live.shutdown());
    let (_, _) = tokio::join!(closing, live);
    app.store.close().await.map_err(|error| format!("could not close the workspace cleanly: {}", error.message))?;
    Ok(())
}

async fn start(config: Config, gate: Arc<Gate>, policy: Arc<Policy>, listeners: Arc<Listeners>) -> Result<App, String> {
    let data = std::path::absolute(&config.data).unwrap_or_else(|_| config.data.clone());
    prepare_data(&data)?;
    let data_text = data.display().to_string();
    let ai = Ai::new();
    // Looking for assistants can take seconds. The canvas does not wait for it.
    let first_look = tokio::time::timeout(Duration::from_millis(400), ai.refresh_providers());
    let (store, auth, connections, exec, looked) =
        tokio::join!(Store::open(&data), Auth::open(&config), Connections::open(&config), Runtimes::detect(), first_look);
    let open = |error: Error| open_error(&error, &data_text);
    let (store, auth, connections) = (store.map_err(open)?, auth.map_err(open)?, connections.map_err(open)?);
    let boards = store.index().boards.len();
    let state = AppState {
        config: config.clone(),
        store,
        auth,
        connections,
        ai,
        exec,
        live: Hub::default(),
        sharing: OnceLock::new(),
    };
    let app: App = Arc::new(state);
    let control = Arc::new(ServerControl { listeners: listeners.clone(), app: Arc::downgrade(&app), port: config.port });
    let sharing = Sharing::new(&config, policy.clone(), control);
    let _ = app.sharing.set(sharing.clone());
    gate.set(http::router_with(app.clone(), policy));

    if looked.is_err() {
        let app = app.clone();
        tokio::spawn(async move { app.ai.refresh_providers().await });
    }
    print_summary(&app, &data_text, boards, looked.is_err());
    if config.start_tunnel {
        sharing.start_tunnel_in_background();
    }
    Ok(app)
}

fn print_summary(app: &App, data: &str, boards: usize, still_looking: bool) {
    let config = &app.config;
    let hosted = config.hosted;
    let url = if hosted { config.public_url.trim_end_matches('/').to_string() } else { format!("http://{}:{}", startup::display_host(&config.host), config.port) };
    let lan = app.sharing.get().map(|s| s.lan_urls()).unwrap_or_default();
    let share_urls = if hosted { Vec::new() } else if let Some(tunnel) = &config.tunnel_url { vec![tunnel.clone()] } else { lan };
    let sharing_on = !hosted && (config.tunnel_url.is_some() || is_wildcard(&config.host) || !share_urls.is_empty());
    let mut next = startup::next_steps(&url, sharing_on, hosted);
    if std::io::stdout().is_terminal() {
        next.push("Press Ctrl+C to stop.".into());
    }
    let status = app.ai.status(&ai::Context { local: !hosted, keys: Default::default(), shared: true });
    let assistant = if status["available"].as_bool().unwrap_or(false) {
        let model = status["model"].as_str().filter(|m| !m.is_empty()).unwrap_or("CLI default");
        format!("{} / {model}", status["provider"].as_str().unwrap_or(""))
    } else if still_looking {
        "checking in the background".to_string()
    } else {
        "off (open Assistant for provider setup)".to_string()
    };
    let summary = startup::Summary {
        url,
        sharing: sharing_on,
        share_urls,
        data: data.to_string(),
        boards,
        languages: language_names(&app.exec.available()),
        assistant,
        next,
    };
    println!("{}", startup::summary_lines(&summary).join("\n"));
}

#[cfg(test)]
mod tests;
