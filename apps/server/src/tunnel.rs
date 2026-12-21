//! Cloudflare quick tunnels. Port of scripts/cloudflared.mjs.
use crate::error::{Error, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::Read as _;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

pub const INSTALL_HINT: &str = "Install cloudflared manually: winget install Cloudflare.cloudflared · brew install cloudflared · https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/";

const CONNECT_WAIT: Duration = Duration::from_secs(20);
const NAME_TIMEOUT: Duration = Duration::from_secs(45);
const NAME_INTERVAL: Duration = Duration::from_millis(700);

/// An open tunnel. Dropping or stopping it ends cloudflared.
pub struct Tunnel {
    pub url: String,
    pub hostname: String,
    /// Who carries the traffic, for the interface.
    pub service: &'static str,
    /// Cancelled when cloudflared exits for any reason.
    pub closed: CancellationToken,
    pub stop: CancellationToken,
    /// Ends the process when the tunnel is dropped; None for test doubles.
    #[allow(dead_code)]
    pub(crate) guard: Option<TunnelGuard>,
}

pub(crate) struct TunnelGuard {
    pid: u32,
    stop: CancellationToken,
    closed: CancellationToken,
    #[cfg(windows)]
    job: Option<usize>,
}

impl Drop for TunnelGuard {
    fn drop(&mut self) {
        self.stop.cancel();
        // Once cloudflared has exited, its id may already belong to another program.
        if !self.closed.is_cancelled() {
            kill_tree(self.pid);
        }
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            close_job(job);
        }
    }
}

#[cfg(unix)]
fn kill_tree(pid: u32) {
    let pid = pid as i32;
    unsafe {
        libc::kill(-pid, libc::SIGKILL);
        libc::kill(pid, libc::SIGKILL);
    }
}

#[cfg(windows)]
fn kill_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("taskkill")
        .args(["/pid", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(0x0800_0000)
        .status();
}

#[cfg(not(any(unix, windows)))]
fn kill_tree(_pid: u32) {}

#[allow(deprecated)] // ring is the required TLS provider for Quanta.
fn ensure_tls() {
    static ONCE: OnceLock<()> = OnceLock::new();
    ONCE.get_or_init(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

pub(crate) fn http_client(timeout: Duration) -> Result<reqwest::Client> {
    ensure_tls();
    reqwest::Client::builder()
        .timeout(timeout)
        .user_agent("quanta-cli")
        .build()
        .map_err(|error| Error::internal(format!("cloudflared download failed. Check your internet connection. ({error})")))
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub(crate) fn find_on_path(name: &str) -> bool {
    let Some(path) = std::env::var_os("PATH") else { return false };
    for dir in std::env::split_paths(&path) {
        let dir = dir.to_string_lossy();
        let dir = dir.trim_matches('"');
        if dir.is_empty() {
            continue;
        }
        let base = Path::new(dir);
        if base.join(name).is_file() {
            return true;
        }
        #[cfg(windows)]
        for ext in ["exe", "cmd", "bat", "com"] {
            if base.join(format!("{name}.{ext}")).is_file() {
                return true;
            }
        }
    }
    false
}

/// The assets Cloudflare publishes for this platform, best first.
fn release_assets() -> Option<Vec<&'static str>> {
    let os = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let assets: &[&str] = match (os, arch) {
        ("windows", "x86_64") => &["cloudflared-windows-amd64.exe"],
        // Cloudflare publishes no Windows arm64 binary; the amd64 build runs under emulation.
        ("windows", "aarch64") => &["cloudflared-windows-arm64.exe", "cloudflared-windows-amd64.exe"],
        ("windows", "x86") => &["cloudflared-windows-386.exe"],
        ("macos", "x86_64") => &["cloudflared-darwin-amd64.tgz"],
        ("macos", "aarch64") => &["cloudflared-darwin-arm64.tgz"],
        ("linux", "x86_64") => &["cloudflared-linux-amd64"],
        ("linux", "aarch64") => &["cloudflared-linux-arm64"],
        ("linux", "x86") => &["cloudflared-linux-386"],
        ("linux", "arm") => &["cloudflared-linux-arm"],
        _ => return None,
    };
    Some(assets.to_vec())
}

/// QUANTA_CLOUDFLARED, then PATH, then the copy in `home`, else a verified download.
pub async fn find(home: &Path, cancel: &CancellationToken, on_download: &(dyn Fn() + Send + Sync)) -> Result<PathBuf> {
    if let Some(chosen) = crate::config::var("QUANTA_CLOUDFLARED") {
        let path = PathBuf::from(&chosen);
        if !path.exists() {
            return Err(Error::internal(format!("QUANTA_CLOUDFLARED points to a missing file: {chosen}")));
        }
        return Ok(path);
    }
    if find_on_path("cloudflared") {
        return Ok(PathBuf::from("cloudflared"));
    }
    let bin_dir = home.join("bin");
    let local = bin_dir.join(if cfg!(windows) { "cloudflared.exe" } else { "cloudflared" });
    if local.exists() {
        return Ok(local);
    }
    let Some(assets) = release_assets() else {
        return Err(Error::internal(format!(
            "No cloudflared build for {}/{} . Install it yourself and retry.",
            std::env::consts::OS,
            std::env::consts::ARCH
        )));
    };

    let metadata_client = http_client(Duration::from_secs(20))?;
    let request = metadata_client
        .get("https://api.github.com/repos/cloudflare/cloudflared/releases/latest")
        .header("accept", "application/vnd.github+json")
        .send();
    let response = tokio::select! {
        _ = cancel.cancelled() => return Err(Error::internal("Sharing was cancelled.")),
        result = request => result.map_err(|_| Error::internal("cloudflared download failed. Check your internet connection."))?,
    };
    if !response.status().is_success() {
        return Err(Error::internal(format!("cloudflared download failed (HTTP {}).", response.status().as_u16())));
    }
    let release: Value = response
        .json()
        .await
        .map_err(|_| Error::internal("cloudflared download failed. Check your internet connection."))?;
    let entries = release.get("assets").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut chosen: Option<(String, String, String)> = None;
    for wanted in &assets {
        if let Some(asset) = entries.iter().find(|asset| asset.get("name").and_then(Value::as_str) == Some(*wanted)) {
            let name = asset.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
            let url = asset.get("browser_download_url").and_then(Value::as_str).unwrap_or_default().to_string();
            let digest = asset.get("digest").and_then(Value::as_str).unwrap_or_default().to_string();
            if !url.is_empty() && !digest.is_empty() {
                chosen = Some((name, url, digest));
                break;
            }
        }
    }
    let Some((asset_name, url, digest)) = chosen else {
        return Err(Error::internal("could not verify the cloudflared download (no checksum published)."));
    };
    let Some(expected) = digest.strip_prefix("sha256:") else {
        return Err(Error::internal("could not verify the cloudflared download (no checksum published)."));
    };

    on_download();
    let download_client = http_client(Duration::from_secs(180))?;
    let request = download_client.get(&url).send();
    let response = tokio::select! {
        _ = cancel.cancelled() => return Err(Error::internal("Sharing was cancelled.")),
        result = request => result.map_err(|_| Error::internal("cloudflared download failed. Check your internet connection."))?,
    };
    if !response.status().is_success() {
        return Err(Error::internal(format!("cloudflared download failed (HTTP {}).", response.status().as_u16())));
    }
    let bytes = tokio::select! {
        _ = cancel.cancelled() => return Err(Error::internal("Sharing was cancelled.")),
        result = response.bytes() => result.map_err(|_| Error::internal("cloudflared download failed. Check your internet connection."))?,
    };
    let actual = sha256_hex(&bytes);
    if !actual.eq_ignore_ascii_case(expected) {
        return Err(Error::internal("cloudflared checksum mismatch; refusing to install."));
    }
    let binary = if asset_name.ends_with(".tgz") {
        unpack_cloudflared_tgz(&bytes)?
    } else {
        bytes.to_vec()
    };

    std::fs::create_dir_all(&bin_dir).map_err(|error| Error::internal(error.to_string()))?;
    let file_name = local.file_name().and_then(|name| name.to_str()).unwrap_or("cloudflared");
    let temp = bin_dir.join(format!(".{file_name}.{}.part", std::process::id()));
    std::fs::write(&temp, &binary).map_err(|error| Error::internal(error.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o755))
            .map_err(|error| Error::internal(error.to_string()))?;
    }
    if let Err(error) = std::fs::rename(&temp, &local) {
        let _ = std::fs::remove_file(&local);
        if let Err(second) = std::fs::rename(&temp, &local) {
            let _ = std::fs::remove_file(&temp);
            return Err(Error::internal(format!("could not install cloudflared: {second} ({error})")));
        }
    }
    Ok(local)
}

fn unpack_cloudflared_tgz(bytes: &[u8]) -> Result<Vec<u8>> {
    let decoder = flate2::read::GzDecoder::new(bytes);
    let mut archive = tar::Archive::new(decoder);
    let entries = archive.entries().map_err(|_| Error::internal("Could not unpack cloudflared."))?;
    for entry in entries {
        let mut entry = entry.map_err(|_| Error::internal("Could not unpack cloudflared."))?;
        let path = entry.path().map_err(|_| Error::internal("Could not unpack cloudflared."))?;
        if path.file_name().and_then(|name| name.to_str()) == Some("cloudflared") && entry.header().entry_type().is_file() {
            let mut out = Vec::new();
            entry.read_to_end(&mut out).map_err(|_| Error::internal("Could not unpack cloudflared."))?;
            return Ok(out);
        }
    }
    Err(Error::internal("Could not unpack cloudflared."))
}

fn quick_tunnel_config() -> Result<PathBuf> {
    let home = crate::config::quanta_home();
    std::fs::create_dir_all(&home).map_err(|error| Error::internal(error.to_string()))?;
    let file = home.join("quick-tunnel.yml");
    std::fs::write(&file, "no-autoupdate: true\n").map_err(|error| Error::internal(error.to_string()))?;
    if file.is_absolute() {
        Ok(file)
    } else {
        Ok(std::env::current_dir().map(|cwd| cwd.join(&file)).unwrap_or(file))
    }
}

fn is_script(path: &Path) -> bool {
    let ext = path.extension().and_then(|ext| ext.to_str()).unwrap_or("");
    ["js", "mjs", "cjs"].iter().any(|known| ext.eq_ignore_ascii_case(known))
}

#[derive(Debug)]
pub(crate) enum Event {
    Output(String),
    Exited,
}

fn spawn_reader<R: AsyncRead + Unpin + Send + 'static>(mut reader: R, tx: mpsc::UnboundedSender<Event>) {
    tokio::spawn(async move {
        let mut buffer = [0u8; 4096];
        loop {
            match reader.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    let text = String::from_utf8_lossy(&buffer[..count]).into_owned();
                    if tx.send(Event::Output(text)).is_err() {
                        break;
                    }
                }
            }
        }
    });
}

fn find_link(text: &str) -> Option<(String, String)> {
    let mut search = text;
    while let Some(position) = search.find("https://") {
        let rest = &search[position + "https://".len()..];
        let end = rest
            .find(|ch: char| !(ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-' || ch == '.'))
            .unwrap_or(rest.len());
        let host = &rest[..end];
        if host.ends_with(".trycloudflare.com")
            && !host.starts_with("api.")
            && host.len() > ".trycloudflare.com".len()
            && host.chars().next().is_some_and(|ch| ch.is_ascii_alphanumeric() || ch == '-')
        {
            return Some((format!("https://{host}"), host.to_string()));
        }
        search = &search[position + "https://".len()..];
    }
    None
}

fn looks_like_error(line: &str) -> bool {
    if line.to_lowercase().contains("error") {
        return true;
    }
    line.split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_')
        .any(|word| word.eq_ignore_ascii_case("err"))
}

fn truncate_chars(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

struct OutputState {
    link: Option<(String, String)>,
    connected: bool,
    last_error: String,
    grace_deadline: Option<tokio::time::Instant>,
}

fn handle_line(line: &str, state: &mut OutputState) -> bool {
    let trimmed = line.trim();
    if !trimmed.is_empty() && looks_like_error(trimmed) {
        state.last_error = truncate_chars(trimmed, 200);
    }
    if state.link.is_none()
        && let Some((url, hostname)) = find_link(line)
    {
        state.link = Some((url, hostname));
        state.grace_deadline = Some(tokio::time::Instant::now() + CONNECT_WAIT);
    }
    if line.contains("Registered tunnel connection") {
        state.connected = true;
    }
    state.link.is_some() && state.connected
}

fn process_output(pending: &mut String, flush: bool, state: &mut OutputState) -> bool {
    loop {
        if let Some(position) = pending.find('\n') {
            let line = pending[..position].trim_end_matches('\r').to_string();
            pending.drain(..=position);
            if handle_line(&line, state) {
                return true;
            }
        } else {
            if flush && !pending.is_empty() {
                let line = std::mem::take(pending);
                if handle_line(&line, state) {
                    return true;
                }
            }
            return state.link.is_some() && state.connected;
        }
    }
}

fn exited_error(last_error: &str) -> Error {
    let text = format!("cloudflared exited before the link was ready. {last_error}");
    Error::internal(text.trim().to_string())
}

/// A tunnel program that has been started. It ends when the guard is dropped.
pub(crate) struct Running {
    pub guard: TunnelGuard,
    pub closed: CancellationToken,
    pub stop: CancellationToken,
    pub events: mpsc::UnboundedReceiver<Event>,
}

pub(crate) fn launch(mut command: Command, name: &str) -> Result<Running> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        command.creation_flags(0x0800_0000);
    }
    #[cfg(unix)]
    {
        command.process_group(0);
        #[cfg(target_os = "linux")]
        unsafe {
            // The kernel closes it when Quanta dies, even on SIGKILL.
            command.pre_exec(|| {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
                Ok(())
            });
        }
    }

    let mut child = command
        .spawn()
        .map_err(|error| Error::internal(format!("could not start {name}: {error}")))?;
    let pid = child.id().ok_or_else(|| Error::internal(format!("could not start {name}: no process id")))?;
    let closed = CancellationToken::new();
    let stop = CancellationToken::new();
    #[cfg(windows)]
    let job = child.raw_handle().and_then(create_job);
    let guard = TunnelGuard {
        pid,
        stop: stop.clone(),
        closed: closed.clone(),
        #[cfg(windows)]
        job,
    };

    let (tx, rx) = mpsc::unbounded_channel::<Event>();
    if let Some(stdout) = child.stdout.take() {
        spawn_reader(stdout, tx.clone());
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_reader(stderr, tx.clone());
    }
    let stdin = child.stdin.take();
    {
        let closed = closed.clone();
        let stop = stop.clone();
        let tx = tx.clone();
        tokio::spawn(async move {
            let _stdin = stdin;
            tokio::select! {
                _ = stop.cancelled() => {
                    kill_tree(pid);
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    closed.cancel();
                    let _ = tx.send(Event::Exited);
                }
                result = child.wait() => {
                    let _ = result;
                    closed.cancel();
                    let _ = tx.send(Event::Exited);
                }
            }
        });
    }
    drop(tx);
    Ok(Running { guard, closed, stop, events: rx })
}

/// Resolves once Cloudflare reports a connection and the name resolves publicly.
pub async fn open(port: u16, binary: &Path, cancel: &CancellationToken) -> Result<Tunnel> {
    if cancel.is_cancelled() {
        return Err(Error::internal("Sharing was cancelled."));
    }
    let config = quick_tunnel_config()?;
    let script = is_script(binary);
    let tunnel_args = vec![
        "tunnel".to_string(),
        "--config".to_string(),
        config.to_string_lossy().into_owned(),
        "--url".to_string(),
        format!("http://127.0.0.1:{port}"),
        "--no-autoupdate".to_string(),
    ];
    let mut command = if script {
        let mut command = Command::new("node");
        command.arg(binary);
        command
    } else {
        Command::new(binary)
    };
    command.args(&tunnel_args);
    let Running { guard, closed, stop, events: mut rx } = launch(command, "cloudflared")?;

    let mut pending = String::new();
    let mut state = OutputState { link: None, connected: false, last_error: String::new(), grace_deadline: None };
    let mut exited = false;
    loop {
        if exited {
            match rx.recv().await {
                Some(Event::Output(chunk)) => {
                    pending.push_str(&chunk);
                    if process_output(&mut pending, false, &mut state) {
                        break;
                    }
                    continue;
                }
                Some(Event::Exited) => continue,
                None => {
                    process_output(&mut pending, true, &mut state);
                    if state.link.is_some() && state.connected {
                        break;
                    }
                    return Err(exited_error(&state.last_error));
                }
            }
        }
        let grace_deadline = state.grace_deadline;
        let grace = async move {
            match grace_deadline {
                Some(deadline) => tokio::time::sleep_until(deadline).await,
                None => std::future::pending::<()>().await,
            }
        };
        tokio::pin!(grace);
        tokio::select! {
            _ = cancel.cancelled() => {
                return Err(Error::internal("Sharing was cancelled."));
            }
            event = rx.recv() => {
                match event {
                    Some(Event::Output(chunk)) => {
                        pending.push_str(&chunk);
                        process_output(&mut pending, false, &mut state);
                    }
                    Some(Event::Exited) => {
                        exited = true;
                    }
                    None => {
                        process_output(&mut pending, true, &mut state);
                        if state.link.is_some() && state.connected {
                            break;
                        }
                        return Err(exited_error(&state.last_error));
                    }
                }
            }
            _ = &mut grace => { break; }
        }
        if state.link.is_some() && state.connected {
            break;
        }
        if state.grace_deadline.is_some_and(|deadline| tokio::time::Instant::now() >= deadline) && state.link.is_some() {
            break;
        }
    }

    let (url, hostname) = state.link.clone().ok_or_else(|| exited_error(&state.last_error))?;
    if !script {
        tokio::select! {
            _ = cancel.cancelled() => {
                return Err(Error::internal("Sharing was cancelled."));
            }
            _ = closed.cancelled() => {
                return Err(exited_error(&state.last_error));
            }
            found = wait_for_name(&hostname, cancel) => {
                if matches!(found, NameWait::Missing) {
                    return Err(Error::new(503, "Cloudflare made a link but has not put it online, so it would not open for anyone. This is usually a short Cloudflare problem. Try again in a few minutes, or share on your network."));
                }
            }
        }
        if cancel.is_cancelled() {
            return Err(Error::internal("Sharing was cancelled."));
        }
        if closed.is_cancelled() {
            return Err(exited_error(&state.last_error));
        }
    }
    Ok(Tunnel { url, hostname, service: "Cloudflare", closed, stop, guard: Some(guard) })
}

// ---------------------------------------------------------------- DNS name wait

#[derive(Debug)]
enum DnsAnswer {
    Found(Vec<String>),
    NotFound,
    Unanswered,
}

fn encode_name(name: &str, out: &mut Vec<u8>) {
    for label in name.trim_end_matches('.').split('.') {
        let len = label.len().min(63);
        if len == 0 {
            continue;
        }
        out.push(len as u8);
        out.extend_from_slice(&label.as_bytes()[..len]);
    }
    out.push(0);
}

fn build_query(id: u16, name: &str, qtype: u16) -> Vec<u8> {
    let mut out = Vec::with_capacity(64);
    out.extend_from_slice(&id.to_be_bytes());
    out.extend_from_slice(&0x0100u16.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes());
    out.extend_from_slice(&[0, 0, 0, 0, 0, 0]);
    encode_name(name, &mut out);
    out.extend_from_slice(&qtype.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes());
    out
}

fn read_name(packet: &[u8], mut offset: usize) -> Option<(String, usize)> {
    let mut labels = Vec::new();
    let mut next = offset;
    let mut jumped = false;
    for _ in 0..128 {
        let byte = *packet.get(offset)?;
        if byte & 0xc0 == 0xc0 {
            let second = *packet.get(offset + 1)?;
            let pointer = (((byte & 0x3f) as usize) << 8) | second as usize;
            if !jumped {
                next = offset + 2;
                jumped = true;
            }
            offset = pointer;
        } else if byte == 0 {
            if !jumped {
                next = offset + 1;
            }
            break;
        } else {
            let len = byte as usize;
            let start = offset + 1;
            let end = start.checked_add(len)?;
            let label = std::str::from_utf8(packet.get(start..end)?).ok()?;
            labels.push(label.to_string());
            offset = end;
            if !jumped {
                next = offset;
            }
        }
    }
    Some((labels.join("."), next))
}

fn parse_response(packet: &[u8], id: u16, qtype: u16) -> Option<DnsAnswer> {
    if packet.len() < 12 {
        return None;
    }
    if u16::from_be_bytes([packet[0], packet[1]]) != id {
        return None;
    }
    let flags = u16::from_be_bytes([packet[2], packet[3]]);
    let rcode = flags & 0x000f;
    if rcode == 3 {
        return Some(DnsAnswer::NotFound);
    }
    if rcode != 0 {
        return Some(DnsAnswer::Unanswered);
    }
    let questions = u16::from_be_bytes([packet[4], packet[5]]) as usize;
    let answers = u16::from_be_bytes([packet[6], packet[7]]) as usize;
    let mut offset = 12usize;
    for _ in 0..questions {
        let (_, next) = read_name(packet, offset)?;
        offset = next.checked_add(4)?;
    }
    let mut found = Vec::new();
    for _ in 0..answers {
        let (_, next) = read_name(packet, offset)?;
        offset = next;
        let rtype = u16::from_be_bytes([*packet.get(offset)?, *packet.get(offset + 1)?]);
        let rdlength = u16::from_be_bytes([*packet.get(offset + 8)?, *packet.get(offset + 9)?]) as usize;
        let rdata = offset + 10;
        if rdata + rdlength > packet.len() {
            return None;
        }
        if rtype == qtype {
            if qtype == 1 && rdlength == 4 {
                found.push(Ipv4Addr::new(packet[rdata], packet[rdata + 1], packet[rdata + 2], packet[rdata + 3]).to_string());
            } else if qtype == 2
                && let Some((name, _)) = read_name(packet, rdata)
            {
                found.push(name);
            }
        }
        offset = rdata + rdlength;
    }
    if found.is_empty() { Some(DnsAnswer::NotFound) } else { Some(DnsAnswer::Found(found)) }
}

async fn dns_query(server: Ipv4Addr, name: &str, qtype: u16, timeout: Duration) -> DnsAnswer {
    let id = u16::from_be_bytes(crate::random_bytes::<2>());
    let query = build_query(id, name, qtype);
    let bind = tokio::net::UdpSocket::bind("0.0.0.0:0").await;
    let Ok(socket) = bind else { return DnsAnswer::Unanswered };
    if socket.connect(SocketAddrV4::new(server, 53)).await.is_err() {
        return DnsAnswer::Unanswered;
    }
    if socket.send(&query).await.is_err() {
        return DnsAnswer::Unanswered;
    }
    let deadline = tokio::time::Instant::now() + timeout;
    let mut buffer = [0u8; 4096];
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return DnsAnswer::Unanswered;
        }
        let received = tokio::time::timeout(remaining, socket.recv(&mut buffer)).await;
        match received {
            Ok(Ok(count)) => {
                if let Some(answer) = parse_response(&buffer[..count], id, qtype) {
                    return answer;
                }
            }
            _ => return DnsAnswer::Unanswered,
        }
    }
}

fn resolver_servers() -> Vec<Ipv4Addr> {
    let mut servers = Vec::new();
    if let Ok(text) = std::fs::read_to_string("/etc/resolv.conf") {
        for line in text.lines() {
            let line = line.trim();
            if let Some(rest) = line.strip_prefix("nameserver")
                && let Ok(ip) = rest.trim().parse::<Ipv4Addr>()
            {
                servers.push(ip);
            }
        }
    }
    for fallback in [Ipv4Addr::new(1, 1, 1, 1), Ipv4Addr::new(8, 8, 8, 8), Ipv4Addr::new(9, 9, 9, 9)] {
        if !servers.contains(&fallback) {
            servers.push(fallback);
        }
    }
    servers
}

async fn query_servers(servers: &[Ipv4Addr], name: &str, qtype: u16, timeout: Duration) -> DnsAnswer {
    let mut unanswered = false;
    for server in servers {
        match dns_query(*server, name, qtype, timeout).await {
            DnsAnswer::Found(found) => return DnsAnswer::Found(found),
            DnsAnswer::NotFound => unanswered = true,
            DnsAnswer::Unanswered => {}
        }
    }
    if unanswered { DnsAnswer::NotFound } else { DnsAnswer::Unanswered }
}

async fn zone_servers() -> Option<Vec<Ipv4Addr>> {
    let resolvers = resolver_servers();
    let ns = query_servers(&resolvers, "trycloudflare.com", 2, Duration::from_secs(2)).await;
    let DnsAnswer::Found(names) = ns else { return None };
    let mut addresses = Vec::new();
    for name in names.iter().take(8) {
        if let DnsAnswer::Found(found) = query_servers(&resolvers, name, 1, Duration::from_secs(2)).await {
            for address in found {
                if let Ok(ip) = address.parse::<Ipv4Addr>()
                    && !addresses.contains(&ip)
                {
                    addresses.push(ip);
                }
            }
        }
    }
    if addresses.is_empty() { None } else { Some(addresses) }
}

enum NameWait {
    Ready,
    /// Cloudflare's own name servers still say there is no such address: the link is dead.
    Missing,
    /// This network does not let us ask. The link may well work.
    Unknown,
}

/// Cloudflare reports a tunnel before its name is in DNS, sometimes by half a
/// minute, and opening the link in that gap fails for another minute because the
/// failure is cached. Wait for the name, asking the zone's own servers so that
/// our asking caches nothing. A network that does not let us ask is not waited on.
async fn wait_for_name(hostname: &str, cancel: &CancellationToken) -> NameWait {
    let deadline = Instant::now() + NAME_TIMEOUT;
    let Some(servers) = zone_servers().await else { return NameWait::Unknown };
    let mut missing = false;
    let mut unanswered = 0;
    while !cancel.is_cancelled() && Instant::now() < deadline {
        match query_servers(&servers, hostname, 1, Duration::from_secs(2)).await {
            DnsAnswer::Found(_) => return NameWait::Ready,
            DnsAnswer::NotFound => {
                missing = true;
                unanswered = 0;
            }
            DnsAnswer::Unanswered => {
                unanswered += 1;
                if unanswered >= 3 {
                    return NameWait::Unknown;
                }
            }
        }
        tokio::select! {
            _ = cancel.cancelled() => return NameWait::Unknown,
            _ = tokio::time::sleep(NAME_INTERVAL) => {}
        }
    }
    if missing && !cancel.is_cancelled() { NameWait::Missing } else { NameWait::Unknown }
}

#[cfg(windows)]
fn create_job(handle: *mut std::ffi::c_void) -> Option<usize> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let set = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if set == 0 || AssignProcessToJobObject(job, handle) == 0 {
            CloseHandle(job);
            return None;
        }
        Some(job as usize)
    }
}

#[cfg(windows)]
fn close_job(job: usize) {
    use windows_sys::Win32::Foundation::CloseHandle;
    unsafe {
        CloseHandle(job as *mut std::ffi::c_void);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn link_parsing_skips_the_api_host() {
        assert_eq!(find_link("https://api.trycloudflare.com/x"), None);
        let (url, host) = find_link("INF | https://abc-def.trycloudflare.com |").expect("link");
        assert_eq!(url, "https://abc-def.trycloudflare.com");
        assert_eq!(host, "abc-def.trycloudflare.com");
    }

    #[test]
    fn error_lines_are_detected() {
        assert!(looks_like_error("ERR failed to request quick Tunnel"));
        assert!(looks_like_error("something error happened"));
        assert!(!looks_like_error("INF Registered tunnel connection"));
        assert!(!looks_like_error("INF hello"));
    }

    #[test]
    fn dns_name_round_trip() {
        let mut packet = build_query(7, "trycloudflare.com", 2);
        let (name, next) = read_name(&packet, 12).expect("question name");
        assert_eq!(name, "trycloudflare.com");
        assert_eq!(next, packet.len() - 4);
        packet.truncate(packet.len());
    }
}
