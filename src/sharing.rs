//! Who can reach this server, and changing that while it runs. Port of server/sharing.mjs.
//!
//! Three ways of being reachable: this computer only, the local network, or a
//! tunnel (Cloudflare, or srv.us when that fails). The owner switches between them from the app; the
//! server keeps running and local connections stay open.
use crate::{
    config::Config,
    error::{Error, Result},
    http::policy::{Policy, is_wildcard},
    tunnel::{self, INSTALL_HINT, Tunnel},
    tunnel_ssh,
};
use serde_json::{Map, Value, json};
use std::{
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

type Boxed<T> = Pin<Box<dyn Future<Output = T> + Send>>;

const MODES: [&str; 3] = ["local", "lan", "tunnel"];
const REOPENED_FAILED: &str = "The internet link closed. Share again to get a new one.";
/// How long Cloudflare gets to hand out a link.
const OPEN_TIMEOUT: Duration = Duration::from_secs(60);

/// The names `quanta config mode` and the run file use.
fn cli_mode(mode: &str) -> &'static str {
    match mode {
        "lan" => "share",
        "tunnel" => "tunnel",
        _ => "local",
    }
}

/// What sharing needs from the server: moving the listener and dropping clients.
pub trait Control: Send + Sync + 'static {
    fn bind_host(&self) -> String;
    /// Err is a sentence for the owner.
    fn rebind(&self, address: &str) -> Boxed<std::result::Result<(), String>>;
    /// Where a tunnel connects: a listener of its own, never the one this computer uses.
    fn public_port(&self) -> Boxed<std::result::Result<u16, String>>;
    fn lan_urls(&self) -> Vec<String>;
    fn disconnect_host(&self, hostname: &str);
}

/// Tells the owner what is happening, in a few words.
type Say = Arc<dyn Fn(&'static str) + Send + Sync>;

/// Opens tunnels to a port on this computer. Tests use a stand-in.
pub trait Opener: Send + Sync + 'static {
    fn open(&self, port: u16, cancel: CancellationToken, say: Say) -> Boxed<Result<Tunnel>>;
}

/// Cloudflare first. When it has no working link after a short while, srv.us as
/// well, and whichever works first is used.
struct Services {
    home: PathBuf,
}

/// Cloudflare normally needs about this long or less.
const HEAD_START: Duration = Duration::from_secs(12);

async fn cloudflare(port: u16, home: PathBuf, cancel: CancellationToken, say: Say, found: Arc<tokio::sync::Notify>) -> Result<Tunnel> {
    let binary = tunnel::find(&home, &cancel, &|| say("Downloading cloudflared (first time only)")).await?;
    found.notify_one();
    let attempt = cancel.child_token();
    match tokio::time::timeout(OPEN_TIMEOUT, tunnel::open(port, &binary, &attempt)).await {
        Ok(result) => result,
        Err(_) => {
            attempt.cancel();
            Err(Error::internal("Cloudflare did not answer in time."))
        }
    }
}

/// The first to succeed wins; the other is dropped, which ends its program.
async fn first_working(preferred: Boxed<Result<Tunnel>>, wait: Boxed<()>, other: impl FnOnce() -> Boxed<Result<Tunnel>>) -> Result<Tunnel> {
    let mut preferred = preferred;
    let failed = tokio::select! {
        result = &mut preferred => match result {
            Ok(tunnel) => return Ok(tunnel),
            Err(error) => Some(error),
        },
        _ = wait => None,
    };
    let mut other = other();
    let (first, second) = match failed {
        Some(error) => (error, other.await),
        None => tokio::select! {
            result = &mut preferred => match result {
                Ok(tunnel) => return Ok(tunnel),
                Err(error) => (error, other.await),
            },
            result = &mut other => match result {
                Ok(tunnel) => return Ok(tunnel),
                Err(second) => match preferred.await {
                    Ok(tunnel) => return Ok(tunnel),
                    Err(first) => (first, Err(second)),
                },
            },
        },
    };
    second.map_err(|second| Error::new(first.status, format!("{} The second service did not work either: {}.", with_stop(&first.message), second.message.trim_end_matches('.'))))
}

fn with_stop(text: &str) -> String {
    if text.ends_with('.') { text.to_string() } else { format!("{text}.") }
}

impl Opener for Services {
    fn open(&self, port: u16, cancel: CancellationToken, say: Say) -> Boxed<Result<Tunnel>> {
        let home = self.home.clone();
        let chosen = crate::config::var("QUANTA_TUNNEL_SERVICE").map(|name| name.to_lowercase());
        Box::pin(async move {
            let found = Arc::new(tokio::sync::Notify::new());
            let preferred: Boxed<Result<Tunnel>> = Box::pin(cloudflare(port, home.clone(), cancel.clone(), say.clone(), found.clone()));
            let second = move || -> Boxed<Result<Tunnel>> {
                Box::pin(async move {
                    say("Cloudflare is not answering. Trying srv.us");
                    tunnel_ssh::open(port, &home, &cancel).await
                })
            };
            match chosen.as_deref() {
                Some("cloudflare") => preferred.await,
                Some("srv.us") => second().await,
                _ => {
                    let wait = Box::pin(async move {
                        found.notified().await;
                        tokio::time::sleep(HEAD_START).await;
                    });
                    first_working(preferred, wait, second).await
                }
            }
        })
    }
}

struct Active {
    /// Told apart from a replacement when an old tunnel finally reports it closed.
    generation: u64,
    url: String,
    hostname: String,
    service: Option<&'static str>,
    /// None for an address somebody else set up.
    handle: Option<Tunnel>,
}

#[derive(Default)]
struct State {
    tunnel: Option<Active>,
    busy: Option<String>,
    phase: Option<String>,
    error: Option<String>,
    abort: Option<CancellationToken>,
    generation: u64,
}

struct Inner {
    policy: Arc<Policy>,
    control: Arc<dyn Control>,
    opener: Arc<dyn Opener>,
    home: PathBuf,
    run_file: Option<PathBuf>,
    can_remember: bool,
    /// HOST, or a tunnel somebody else set up, is the operator's decision.
    fixed: bool,
    reopen_delays: Vec<Duration>,
    state: Mutex<State>,
}

/// A cheap handle; clones share one state.
#[derive(Clone)]
pub struct Sharing {
    inner: Arc<Inner>,
}

fn refuse(status: u16, message: impl Into<String>) -> Error {
    Error::new(status, message)
}

fn read_json(file: &std::path::Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

fn error_code(error: &std::io::Error) -> &'static str {
    use std::io::ErrorKind::*;
    match error.kind() {
        PermissionDenied => "EACCES",
        NotFound => "ENOENT",
        AlreadyExists => "EEXIST",
        ReadOnlyFilesystem => "EROFS",
        StorageFull => "ENOSPC",
        NotADirectory => "ENOTDIR",
        _ => "EIO",
    }
}

impl Sharing {
    pub fn new(config: &Config, policy: Arc<Policy>, control: Arc<dyn Control>) -> Self {
        let opener = Arc::new(Services { home: config.home.clone() });
        Self::with_opener(config, policy, control, opener)
    }

    pub fn with_opener(config: &Config, policy: Arc<Policy>, control: Arc<dyn Control>, opener: Arc<dyn Opener>) -> Self {
        let external = config.tunnel_url.as_deref().and_then(|raw| {
            let url = url::Url::parse(raw).ok()?;
            Some(Active { generation: 0, url: raw.to_string(), hostname: url.host_str()?.to_lowercase(), service: None, handle: None })
        });
        Self {
            inner: Arc::new(Inner {
                policy,
                control,
                opener,
                home: config.home.clone(),
                run_file: config.run_file.clone(),
                can_remember: config.can_remember,
                // `quanta --tunnel` chose the tunnel itself and may stop it from the app.
                fixed: (config.host_fixed || config.tunnel_url.is_some()) && !config.start_tunnel,
                reopen_delays: vec![Duration::from_secs(1), Duration::from_secs(3), Duration::from_secs(8)],
                state: Mutex::new(State { tunnel: external, ..State::default() }),
            }),
        }
    }

    /// Shorter waits between attempts to reopen a tunnel that died (tests).
    pub fn with_reopen_delays(mut self, delays: Vec<Duration>) -> Self {
        if let Some(inner) = Arc::get_mut(&mut self.inner) {
            inner.reopen_delays = delays;
        }
        self
    }

    pub fn tunnel_url(&self) -> Option<String> {
        self.inner.state.lock().ok()?.tunnel.as_ref().map(|t| t.url.clone())
    }

    pub fn lan_urls(&self) -> Vec<String> {
        self.inner.control.lan_urls()
    }

    /// {mode, url, service, busy, phase, error, reason, canRemember, remembered}
    pub fn status(&self) -> Value {
        let inner = &self.inner;
        let state = inner.state.lock().map(|s| (s.tunnel.as_ref().map(|t| (t.url.clone(), t.service)), s.busy.clone(), s.phase.clone(), s.error.clone())).unwrap_or_default();
        let mode = inner.mode();
        let service = state.0.as_ref().and_then(|t| t.1);
        let url = state.0.map(|t| t.0).or_else(|| inner.control.lan_urls().into_iter().next());
        let remembered = mode != "local" && read_json(&inner.config_file()).is_some_and(|c| c["mode"] == cli_mode(mode));
        json!({
            "mode": mode,
            "url": url,
            "service": service,
            "busy": state.1,
            "phase": state.2,
            "error": state.3,
            "reason": if inner.fixed { Value::String("This server's address was chosen when it was started (HOST or QUANTA_TUNNEL_URL). Change sharing there.".into()) } else { Value::Null },
            "canRemember": inner.can_remember,
            "remembered": remembered,
        })
    }

    /// {mode: local|lan|tunnel, remember?}. A tunnel carries on in the background.
    pub async fn change(&self, request: Value) -> Result<()> {
        self.change_inner(request, false).await
    }

    /// Opens the internet link after startup (`quanta --tunnel`) and says where it is.
    pub fn start_tunnel_in_background(&self) {
        let sharing = self.clone();
        tokio::spawn(async move {
            if let Err(error) = sharing.change_inner(json!({"mode": "tunnel"}), true).await {
                eprintln!("quanta: {}", error.message);
                return;
            }
            let status = sharing.status();
            match (status["url"].as_str(), status["mode"].as_str(), status["error"].as_str()) {
                (Some(url), Some("tunnel"), _) => println!("{:<14}{url}", "Share"),
                (_, _, Some(error)) => eprintln!("quanta: {error}"),
                _ => {}
            }
        });
    }

    async fn change_inner(&self, request: Value, wait: bool) -> Result<()> {
        let inner = &self.inner;
        let requested = request.get("mode").and_then(Value::as_str);
        let next: &'static str = MODES.iter().copied().find(|mode| Some(*mode) == requested).ok_or_else(|| refuse(400, "Choose local, lan or tunnel."))?;
        let remember = match request.get("remember") {
            None => None,
            Some(Value::Bool(flag)) => Some(*flag),
            Some(_) => return Err(refuse(400, "remember must be true or false.")),
        };
        if inner.fixed {
            let reason = self.status()["reason"].as_str().unwrap_or_default().to_string();
            return Err(refuse(409, reason));
        }
        let cancel = {
            let mut state = inner.state.lock().map_err(|_| Error::internal("sharing lock poisoned"))?;
            if let Some(busy) = &state.busy {
                if busy == "tunnel" && next == "local" {
                    if let Some(abort) = &state.abort {
                        abort.cancel(); // Cancel
                    }
                    return Ok(());
                }
                return Err(refuse(409, "Sharing is already changing. Try again in a moment."));
            }
            state.error = None;
            if next == inner.mode_of(&state) {
                drop(state);
                return inner.save(next, remember);
            }
            let cancel = CancellationToken::new();
            state.busy = Some(next.to_string());
            state.phase = (next == "tunnel").then(|| "Preparing the link".to_string());
            state.abort = Some(cancel.clone());
            cancel
        };
        let done = tokio::spawn(inner.clone().apply(next, remember, cancel));
        if next != "tunnel" || wait {
            let _ = done.await;
        }
        Ok(())
    }

    /// A tunnel we started must not outlive the server.
    pub fn close(&self) {
        let inner = &self.inner;
        let (abort, handle) = match inner.state.lock() {
            Ok(mut state) => (state.abort.take(), state.tunnel.take().and_then(|t| t.handle)),
            Err(_) => return,
        };
        if let Some(abort) = abort {
            abort.cancel();
        }
        if let Some(handle) = handle {
            handle.stop.cancel();
        }
    }
}

impl Inner {
    fn config_file(&self) -> PathBuf {
        self.home.join("config.json")
    }

    fn mode_of(&self, state: &State) -> &'static str {
        if state.tunnel.is_some() {
            "tunnel"
        } else if is_wildcard(&self.control.bind_host()) {
            "lan"
        } else {
            "local"
        }
    }
    fn mode(&self) -> &'static str {
        self.state.lock().map(|state| self.mode_of(&state)).unwrap_or("local")
    }

    fn set(&self, change: impl FnOnce(&mut State)) {
        if let Ok(mut state) = self.state.lock() {
            change(&mut state);
        }
    }

    /// Forget the tunnel: stop it, close its name to visitors, drop those who came through it.
    fn stop_tunnel(&self) {
        let old = self.state.lock().ok().and_then(|mut state| state.tunnel.take());
        if let Some(old) = old {
            self.policy.forget_host(&old.hostname);
            if let Some(handle) = old.handle {
                handle.stop.cancel();
            }
            self.control.disconnect_host(&old.hostname);
        }
    }

    /// `quanta status` and `quanta restart` describe the server from the run file.
    fn record(&self) {
        let Some(file) = &self.run_file else { return };
        let Some(Value::Object(current)) = read_json(file) else { return };
        let tunnel = self.state.lock().ok().and_then(|s| s.tunnel.as_ref().map(|t| t.url.clone()));
        let mut next: Map<String, Value> = current.clone();
        next.insert("mode".into(), cli_mode(self.mode()).into());
        match &tunnel {
            Some(url) => {
                next.insert("publicUrl".into(), url.clone().into());
            }
            None => {
                next.remove("publicUrl");
                next.remove("ownerUrl");
            }
        }
        if let Err(error) = std::fs::write(file, serde_json::to_vec_pretty(&next).unwrap_or_default()) {
            eprintln!("quanta: could not update {}: {error}", file.display());
        }
    }

    /// remember: true saves this mode as the default, false forgets it, None leaves it.
    fn save(&self, mode: &str, remember: Option<bool>) -> Result<()> {
        let Some(remember) = remember.filter(|_| self.can_remember) else { return Ok(()) };
        let file = self.config_file();
        let mut config = match read_json(&file) {
            Some(Value::Object(config)) => config,
            _ => Map::new(),
        };
        if remember {
            config.insert("mode".into(), cli_mode(mode).into());
        } else if config.get("mode").and_then(Value::as_str) == Some(cli_mode(mode)) {
            config.insert("mode".into(), "local".into());
        } else {
            return Ok(());
        }
        let written = std::fs::create_dir_all(&self.home).and_then(|_| std::fs::write(&file, serde_json::to_vec_pretty(&config).unwrap_or_default()));
        written.map_err(|error| refuse(500, format!("Could not save the setting in {} ({}).", file.display(), error_code(&error))))
    }

    /// Ok(false) when the owner cancelled.
    async fn start_tunnel(self: &Arc<Self>, cancel: &CancellationToken) -> std::result::Result<bool, String> {
        self.set(|s| s.phase = Some("Preparing the link".into()));
        let say: Say = {
            let inner = self.clone();
            Arc::new(move |phase| inner.set(|s| s.phase = Some(phase.into())))
        };
        let port = self.control.public_port().await?;
        let opened = self.opener.open(port, cancel.clone(), say).await;
        let opened = match opened {
            Ok(opened) => opened,
            Err(_) if cancel.is_cancelled() => return Ok(false),
            Err(error) => {
                // cloudflared works and Cloudflare does not: installing it again cannot help.
                if error.status == 503 {
                    return Err(format!("Could not share over the internet. {}", error.message));
                }
                let reason = error.message.trim_end_matches('.');
                return Err(format!("Could not share over the internet. {reason}. {INSTALL_HINT}, then restart Quanta and try again. Sharing on your network does not need it."));
            }
        };
        if cancel.is_cancelled() {
            opened.stop.cancel();
            return Ok(false);
        }
        self.adopt(opened);
        // One way of sharing at a time.
        self.control.rebind("127.0.0.1").await?;
        Ok(true)
    }

    /// Make an opened tunnel the current one and watch for it dying by itself.
    fn adopt(self: &Arc<Self>, opened: Tunnel) {
        let closed = opened.closed.clone();
        let (url, hostname, service) = (opened.url.clone(), opened.hostname.to_lowercase(), Some(opened.service));
        let generation = {
            let Ok(mut state) = self.state.lock() else { return };
            state.generation += 1;
            let generation = state.generation;
            state.tunnel = Some(Active { generation, url, hostname: hostname.clone(), service, handle: Some(opened) });
            generation
        };
        self.policy.allow_host(&hostname);
        let inner = self.clone();
        tokio::spawn(async move {
            closed.cancelled().await;
            inner.tunnel_died(generation).await;
        });
    }

    /// The tunnel program stopped by itself: try again a few times before giving up.
    async fn tunnel_died(self: &Arc<Self>, generation: u64) {
        let cancel = {
            let Ok(mut state) = self.state.lock() else { return };
            if state.tunnel.as_ref().is_none_or(|t| t.generation != generation) {
                return; // we stopped it, or it was replaced
            }
            if state.busy.is_some() {
                return; // somebody is already changing things
            }
            let cancel = CancellationToken::new();
            state.busy = Some("tunnel".into());
            state.phase = Some("The internet link dropped. Opening a new one".into());
            state.abort = Some(cancel.clone());
            cancel
        };
        for delay in &self.reopen_delays {
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = tokio::time::sleep(*delay) => {}
            }
            if cancel.is_cancelled() {
                break;
            }
            let Ok(port) = self.control.public_port().await else { break };
            if let Ok(opened) = self.opener.open(port, cancel.clone(), Arc::new(|_| {})).await {
                if cancel.is_cancelled() {
                    opened.stop.cancel();
                    break;
                }
                // The address changes with every quick tunnel: the old name stops working.
                let old = self.state.lock().ok().and_then(|mut s| s.tunnel.take());
                if let Some(old) = old {
                    self.policy.forget_host(&old.hostname);
                    self.control.disconnect_host(&old.hostname);
                }
                self.adopt(opened);
                self.record();
                self.set(|s| (s.busy, s.phase, s.abort) = (None, None, None));
                return;
            }
        }
        self.stop_tunnel();
        self.set(|s| {
            s.error = (!cancel.is_cancelled()).then(|| REOPENED_FAILED.to_string());
            (s.busy, s.phase, s.abort) = (None, None, None);
        });
        self.record();
    }

    async fn apply(self: Arc<Self>, next: &'static str, remember: Option<bool>, cancel: CancellationToken) {
        let outcome: std::result::Result<bool, String> = async {
            if next == "tunnel" {
                return self.start_tunnel(&cancel).await;
            }
            self.control.rebind(if next == "lan" { "0.0.0.0" } else { "127.0.0.1" }).await?;
            if next == "lan" && self.control.lan_urls().is_empty() {
                self.control.rebind("127.0.0.1").await?;
                return Err("No network connection found. Join Wi-Fi or plug in a cable, then try again.".into());
            }
            self.stop_tunnel();
            Ok(true)
        }
        .await;
        let result = match outcome {
            Ok(false) => Ok(()),
            Ok(true) => {
                self.record();
                self.save(next, remember).map_err(|error| error.message)
            }
            Err(message) => Err(message),
        };
        self.set(|s| {
            if let Err(message) = result {
                s.error = Some(message);
            }
            (s.busy, s.phase, s.abort) = (None, None, None);
        });
    }
}

/// The addresses other computers on the network can use, most likely first.
pub fn lan_urls(port: u16) -> Vec<String> {
    use std::sync::OnceLock;
    static PATTERNS: OnceLock<[regex::Regex; 3]> = OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| {
        let build = |text: &str| regex::Regex::new(text).unwrap_or_else(|_| regex::Regex::new("$^").expect("empty pattern"));
        [
            build(r"(?i)vbox|virtualbox|vmware|vethernet|wsl|docker|hyper-v|br-|veth"),
            build(r"(?i)tailscale|zerotier|wireguard|vpn|^(tun|tap|utun|wg)\d"),
            build(r"^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\."),
        ]
    });
    let mut found: Vec<(u32, String)> = Vec::new();
    for interface in if_addrs::get_if_addrs().unwrap_or_default() {
        let std::net::IpAddr::V4(ip) = interface.ip() else { continue };
        if interface.is_loopback() || ip.is_loopback() {
            continue;
        }
        let ip = ip.to_string();
        // Home Wi-Fi first; VPN, VM, container and link-local adapters last. A friend on the
        // same network cannot open a VPN address (100.64.0.0/10 is Tailscale's).
        let rank = if ip.starts_with("169.254.") { 8 } else { 0 }
            + if patterns[0].is_match(&interface.name) { 4 } else { 0 }
            + if patterns[1].is_match(&interface.name) || patterns[2].is_match(&ip) { 5 } else { 0 }
            + if ip.starts_with("192.168.56.") { 3 } else { 0 }
            + if ip.starts_with("172.") { 2 } else if ip.starts_with("10.") { 1 } else { 0 };
        found.push((rank, format!("http://{ip}:{port}")));
    }
    found.sort_by_key(|(rank, _)| *rank);
    found.into_iter().map(|(_, url)| url).collect()
}

#[cfg(test)]
mod tests;
