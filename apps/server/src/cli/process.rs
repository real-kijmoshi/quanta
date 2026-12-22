//! Background workspace state, the local stop channel and the foreground supervisor.
use serde_json::{json, Map, Value};
use std::io::IsTerminal;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command;

pub struct Paths {
    pub home: PathBuf,
    pub config_file: PathBuf,
    pub run_file: PathBuf,
    pub log_file: PathBuf,
    pub update_cache: PathBuf,
}

pub fn paths() -> Paths {
    let home = crate::config::quanta_home();
    Paths {
        config_file: home.join("config.json"),
        run_file: home.join("run.json"),
        log_file: home.join("logs").join("quanta.log"),
        update_cache: home.join("update-check.json"),
        home,
    }
}

pub fn read_json(path: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn fs_error_code(error: &std::io::Error) -> String {
    use std::io::ErrorKind;
    match error.kind() {
        ErrorKind::PermissionDenied => "EACCES".into(),
        ErrorKind::NotFound => "ENOENT".into(),
        ErrorKind::AlreadyExists => "EEXIST".into(),
        ErrorKind::InvalidInput => "ENOTDIR".into(),
        _ => match error.raw_os_error() {
            Some(28) => "ENOSPC".into(),
            Some(30) | Some(19) => "EROFS".into(),
            Some(13) | Some(5) => "EACCES".into(),
            Some(17) | Some(183) => "EEXIST".into(),
            Some(20) | Some(267) => "ENOTDIR".into(),
            _ => "EACCES".into(),
        },
    }
}

pub fn ensure_home(home: &Path) -> Result<(), String> {
    std::fs::create_dir_all(home).map_err(|error| {
        format!(
            "cannot write to {} ({}). Set QUANTA_HOME to a folder you can write to.",
            home.display(),
            fs_error_code(&error)
        )
    })
}

pub fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("file");
    let temp = path.with_file_name(format!(".{name}.{}.tmp", std::process::id()));
    std::fs::write(&temp, bytes)?;
    match std::fs::rename(&temp, path) {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = std::fs::remove_file(&temp);
            Err(error)
        }
    }
}

pub fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value).map_err(|error| error.to_string())?;
    atomic_write(path, text.as_bytes()).map_err(|error| error.to_string())
}

pub fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let result = unsafe { libc::kill(pid as i32, 0) };
        if result == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        const STILL_ACTIVE: u32 = 259;
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let mut code = 0u32;
            let ok = GetExitCodeProcess(handle, &mut code);
            CloseHandle(handle);
            ok != 0 && code == STILL_ACTIVE
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        false
    }
}

pub fn kill_tree(pid: u32) {
    #[cfg(unix)]
    {
        let pid = pid as i32;
        unsafe {
            libc::kill(-pid, libc::SIGTERM);
            libc::kill(pid, libc::SIGTERM);
            libc::kill(-pid, libc::SIGKILL);
            libc::kill(pid, libc::SIGKILL);
        }
    }
    #[cfg(windows)]
    {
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
    let _ = pid;
}

pub fn hide_window_tokio(command: &mut Command) {
    #[cfg(windows)]
    {
        command.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    let _ = command;
}

/// On Windows a child process inherits every inheritable handle, even when its own output
/// goes elsewhere. Without this, the background server would keep the pipe of whoever runs
/// `quanta start` open, and an installer or script reading that output would never finish.
/// `Stdio::inherit()` still works: it passes on a duplicate.
pub fn keep_std_handles_private() {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, SetHandleInformation};
        use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
        for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            let handle = GetStdHandle(which);
            if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
}

pub fn detach_std(command: &mut std::process::Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            command.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000 | 0x0000_0200); // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
    }
    #[cfg(not(any(unix, windows)))]
    let _ = command;
}

#[derive(Debug, Clone)]
pub struct RunInfo {
    pub pid: u32,
    pub port: u16,
    pub mode: String,
    pub data: Option<String>,
    pub public_url: Option<String>,
    pub owner_url: Option<String>,
    pub control_port: Option<u16>,
    pub control_token: Option<String>,
    /// Missing in files written before 1.0.
    pub version: Option<String>,
    /// Milliseconds since 1970.
    pub started_at: Option<i64>,
}

impl RunInfo {
    /// Started by another version: its program files may already be gone after an upgrade.
    pub fn outdated(&self) -> bool {
        self.version.as_deref() != Some(crate::VERSION)
    }
}

fn parse_run(value: &Value) -> Option<RunInfo> {
    let pid = value.get("pid").and_then(Value::as_u64).and_then(|pid| u32::try_from(pid).ok())?;
    let port = value
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|port| u16::try_from(port).ok())
        .unwrap_or(0);
    let mode = value.get("mode").and_then(Value::as_str).unwrap_or("local").to_string();
    let text = |name: &str| value.get(name).and_then(Value::as_str).map(str::to_string);
    let public_url = text("publicUrl").or_else(|| text("public_url"));
    let owner_url = text("ownerUrl").or_else(|| text("owner_url"));
    let control_port = value
        .get("controlPort")
        .and_then(Value::as_u64)
        .and_then(|port| u16::try_from(port).ok());
    let control_token = text("controlToken");
    Some(RunInfo { pid, port, mode, data: text("data"), public_url, owner_url, control_port, control_token, version: text("version"), started_at: value.get("startedAt").and_then(Value::as_i64) })
}

pub async fn control_ping(port: u16, token: &str, timeout_ms: u64) -> bool {
    let request = async {
        let Ok(stream) = TcpStream::connect(("127.0.0.1", port)).await else { return false };
        let (reader, mut writer) = stream.into_split();
        if writer.write_all(format!("ping {token}\n").as_bytes()).await.is_err() {
            return false;
        }
        let _ = writer.flush().await;
        let mut lines = BufReader::new(reader).lines();
        matches!(lines.next_line().await, Ok(Some(line)) if line.trim() == "ok")
    };
    tokio::time::timeout(Duration::from_millis(timeout_ms), request).await.unwrap_or(false)
}

pub fn read_run_info(run_file: &Path) -> Option<RunInfo> {
    parse_run(&read_json(run_file)?)
}

/// `run.json` is written only after the local control listener is bound. A ping
/// with its random token is therefore a live, verified identity check, and the
/// same channel stops the workspace gracefully without signals on Windows.
pub async fn running(run_file: &Path) -> Option<RunInfo> {
    let info = read_run_info(run_file)?;
    if !pid_alive(info.pid) {
        let _ = std::fs::remove_file(run_file);
        return None;
    }
    if let (Some(port), Some(token)) = (info.control_port, info.control_token.as_deref()) {
        // A busy computer may miss one; three in a row means it is not ours.
        for _ in 0..3 {
            if control_ping(port, token, 500).await {
                return Some(info);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        return None;
    }
    Some(info)
}

pub async fn control_stop(port: u16, token: &str) -> Result<(), String> {
    let request = async {
        let mut stream = TcpStream::connect(("127.0.0.1", port))
            .await
            .map_err(|error| format!("could not reach the running workspace: {error}"))?;
        stream
            .write_all(format!("stop {token}\n").as_bytes())
            .await
            .map_err(|error| error.to_string())?;
        let _ = stream.flush().await;
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        let read = tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line)).await;
        match read {
            Ok(Ok(_)) if line.trim() == "ok" => Ok(()),
            Ok(Ok(_)) => Err("the running workspace refused to stop".into()),
            Ok(Err(error)) => Err(error.to_string()),
            Err(_) => Err("the running workspace did not answer".into()),
        }
    };
    tokio::time::timeout(Duration::from_secs(8), request)
        .await
        .map_err(|_| "the running workspace did not answer".to_string())?
}

pub async fn wait_for_exit(pid: u32, timeout_ms: u64) -> bool {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if !pid_alive(pid) {
            return true;
        }
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Versions before 1.0 have no control channel; they stop on a plain signal, as their own
/// `quanta stop` did. The port has to answer like Quanta first, so a process that merely
/// inherited the number in an old run.json is left alone.
async fn stop_before_1_0(info: &RunInfo) -> Result<(), String> {
    let health = fetch_health(info.port).await;
    if !health.is_some_and(|health| health.get("runtimes").is_some_and(Value::is_object)) {
        return Err(format!("could not confirm that process {} is Quanta. Stop it from its terminal.", info.pid));
    }
    #[cfg(unix)]
    unsafe {
        let pid = info.pid as i32;
        if libc::kill(-pid, libc::SIGTERM) != 0 {
            libc::kill(pid, libc::SIGTERM);
        }
    }
    #[cfg(not(unix))]
    kill_tree(info.pid);
    Ok(())
}

pub async fn stop_workspace(info: &RunInfo, run_file: &Path) -> Result<(), String> {
    match (info.control_port, info.control_token.as_deref()) {
        (Some(port), Some(token)) => control_stop(port, token).await?,
        _ => stop_before_1_0(info).await?,
    }
    if !wait_for_exit(info.pid, 10_000).await {
        return Err(format!("workspace {} is still stopping; try again shortly", info.pid));
    }
    if let Some(value) = read_json(run_file)
        && value.get("pid").and_then(Value::as_u64) == Some(info.pid as u64)
    {
        let _ = std::fs::remove_file(run_file);
    }
    Ok(())
}

pub async fn fetch_health(port: u16) -> Option<Value> {
    if port == 0 {
        return None;
    }
    let request = async {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.ok()?;
        // HTTP/1.0, so no server answers in chunks (0.14 does) and the rest of the reply is the body.
        let request = format!("GET /health HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\n\r\n");
        stream.write_all(request.as_bytes()).await.ok()?;
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match stream.read(&mut chunk).await {
                Ok(0) => break,
                Ok(count) => {
                    bytes.extend_from_slice(&chunk[..count]);
                    if bytes.len() > 262_144 {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        let text = String::from_utf8_lossy(&bytes);
        let (head, body) = text.split_once("\r\n\r\n")?;
        let status = head.lines().next()?.split_whitespace().nth(1)?;
        if status != "200" {
            return None;
        }
        serde_json::from_str::<Value>(body).ok()
    };
    tokio::time::timeout(Duration::from_secs(2), request).await.ok().flatten()
}

pub async fn healthy(port: u16) -> bool {
    fetch_health(port).await.is_some()
}

pub fn health_lan(health: &Value) -> Vec<String> {
    health
        .get("lan")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

/// Unique code-card language names from a `/health` runtimes object.
pub fn health_languages(health: Option<&Value>) -> Vec<String> {
    let mut out = Vec::new();
    let Some(runtimes) = health.and_then(|value| value.get("runtimes")).and_then(Value::as_object) else {
        return out;
    };
    for (key, value) in runtimes {
        if value.as_bool() != Some(true) {
            continue;
        }
        let label = match key.as_str() {
            "javascript" | "node" => "JavaScript",
            "python" => "Python",
            other => other,
        };
        if !out.iter().any(|existing| existing == label) {
            out.push(label.to_string());
        }
    }
    out
}

pub fn cleanup_old_executable() {
    let Ok(exe) = std::env::current_exe() else { return };
    let Some(name) = exe.file_name().and_then(|name| name.to_str()) else { return };
    let old = exe.with_file_name(format!("{name}.old"));
    if old.exists() {
        let _ = std::fs::remove_file(old);
    }
}

// ------------------------------------------------------------- control server

pub struct ControlServer {
    pub port: u16,
    pub token: String,
    pub shutdown: tokio::sync::watch::Receiver<bool>,
    pub handle: tokio::task::JoinHandle<()>,
}

/// The local stop channel is a loopback TCP listener bound to a random port.
/// Its 32-byte random token is written to run.json, so another local process or
/// a web page cannot stop the workspace, and Windows needs no signal support:
/// `quanta stop` proves identity by answering a ping with that token, then asks
/// the supervisor to write "shutdown" to the server child's stdin.
pub async fn start_control() -> Result<ControlServer, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.map_err(|error| error.to_string())?;
    let port = listener.local_addr().map_err(|error| error.to_string())?.port();
    let token = hex::encode(crate::random_bytes::<32>());
    let (tx, rx) = tokio::sync::watch::channel(false);
    let expected = token.clone();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                // Such as too many open files. Without this channel `quanta stop` would not work.
                tokio::time::sleep(Duration::from_millis(200)).await;
                continue;
            };
            let expected = expected.clone();
            let tx = tx.clone();
            tokio::spawn(async move {
                let (reader, mut writer) = stream.into_split();
                let mut lines = BufReader::new(reader).lines();
                let line = tokio::time::timeout(Duration::from_secs(2), lines.next_line()).await;
                let Ok(Ok(Some(line))) = line else { return };
                let mut parts = line.split_whitespace();
                let command = parts.next().unwrap_or("");
                let token = parts.next().unwrap_or("");
                if token != expected {
                    let _ = writer.write_all(b"no\n").await;
                    return;
                }
                match command {
                    "ping" => {
                        let _ = writer.write_all(b"ok\n").await;
                    }
                    "stop" => {
                        let _ = writer.write_all(b"ok\n").await;
                        let _ = writer.flush().await;
                        let _ = tx.send(true);
                    }
                    _ => {
                        let _ = writer.write_all(b"no\n").await;
                    }
                }
            });
        }
    });
    Ok(ControlServer { port, token, shutdown: rx, handle })
}

async fn wait_shutdown(rx: &mut tokio::sync::watch::Receiver<bool>) {
    loop {
        if *rx.borrow_and_update() {
            return;
        }
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

async fn wait_for_signal() {
    #[cfg(unix)]
    {
        let ctrl = async {
            match tokio::signal::ctrl_c().await {
                Ok(()) => {}
                Err(_) => std::future::pending::<()>().await,
            }
        };
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut term) => {
                tokio::select! {
                    _ = ctrl => {}
                    _ = term.recv() => {}
                }
            }
            Err(_) => ctrl.await,
        }
    }
    #[cfg(not(unix))]
    {
        match tokio::signal::ctrl_c().await {
            Ok(()) => {}
            Err(_) => std::future::pending::<()>().await,
        }
    }
}

fn cleanup_run_file(run_file: &Path, pid: u32) {
    if let Some(value) = read_json(run_file)
        && value.get("pid").and_then(Value::as_u64) == Some(pid as u64)
    {
        let _ = std::fs::remove_file(run_file);
    }
}

pub struct SupervisorSettings {
    pub home: PathBuf,
    pub run_file: PathBuf,
    pub port: u16,
    pub mode: String,
    pub data: PathBuf,
}

pub async fn run_supervisor(settings: &SupervisorSettings) -> Result<i32, String> {
    let pid = std::process::id();
    let mut control = start_control().await?;
    let mut run = Map::new();
    run.insert("pid".into(), json!(pid));
    run.insert("port".into(), json!(settings.port));
    run.insert("mode".into(), json!(settings.mode));
    run.insert("startedAt".into(), json!(crate::now_ms()));
    run.insert("data".into(), json!(settings.data.to_string_lossy()));
    run.insert("version".into(), json!(crate::VERSION));
    run.insert("controlPort".into(), json!(control.port));
    run.insert("controlToken".into(), json!(control.token));
    if let Err(error) = write_json(&settings.run_file, &Value::Object(run)) {
        control.handle.abort();
        return Err(format!("could not write {}: {error}", settings.run_file.display()));
    }

    let exe = std::env::current_exe().map_err(|error| {
        cleanup_run_file(&settings.run_file, pid);
        format!("could not find the quanta program: {error}")
    })?;
    let mut command = Command::new(exe);
    command
        .arg("__serve")
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .env("QUANTA_HOME", &settings.home)
        .env("QUANTA_CLI", "1")
        .env("PORT", settings.port.to_string())
        .env("QUANTA_DATA", &settings.data)
        .env("QUANTA_CLI_MODE", &settings.mode)
        .env("QUANTA_RUN_FILE", &settings.run_file)
        .env("QUANTA_STDIN_CONTROL", "1");
    hide_window_tokio(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            cleanup_run_file(&settings.run_file, pid);
            control.handle.abort();
            return Err(format!("could not start Quanta: {error}"));
        }
    };
    let child_pid = child.id().unwrap_or(0);
    let mut child_stdin = child.stdin.take();

    let mut shutdown = false;
    let mut exit_status = None;
    tokio::select! {
        _ = wait_shutdown(&mut control.shutdown) => shutdown = true,
        _ = wait_for_signal() => shutdown = true,
        status = child.wait() => exit_status = Some(status),
    }

    let code = if shutdown {
        if let Some(mut stdin) = child_stdin.take() {
            let _ = stdin.write_all(b"shutdown\n").await;
            let _ = stdin.flush().await;
        }
        let waited = tokio::time::timeout(Duration::from_secs(10), child.wait()).await;
        if waited.is_err() {
            if child_pid != 0 {
                kill_tree(child_pid);
            }
            let _ = child.wait().await;
        }
        0
    } else {
        match exit_status {
            Some(Ok(status)) => status.code().unwrap_or(1),
            _ => 1,
        }
    };
    cleanup_run_file(&settings.run_file, pid);
    control.handle.abort();
    Ok(code)
}

/// A person can see and answer: both ends are a terminal.
pub fn is_interactive() -> bool {
    std::io::stdin().is_terminal() && std::io::stdout().is_terminal()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn control_channel_requires_the_token_and_stops() {
        let mut control = start_control().await.expect("control server");
        assert!(control_ping(control.port, &control.token, 1000).await);
        assert!(!control_ping(control.port, "wrong", 1000).await);
        control_stop(control.port, &control.token).await.expect("stop accepted");
        let changed = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if *control.shutdown.borrow_and_update() {
                    return true;
                }
                if control.shutdown.changed().await.is_err() {
                    return false;
                }
            }
        })
        .await
        .expect("watch updates");
        assert!(changed);
        control.handle.abort();
    }

    #[tokio::test]
    async fn run_file_requires_a_live_verified_process() {
        let dir = tempfile::tempdir().expect("temp dir");
        let run_file = dir.path().join("run.json");
        // Dead pid is stale and removed.
        write_json(&run_file, &json!({ "pid": 999_999_999u32, "port": 4173, "mode": "local" })).expect("write");
        assert!(running(&run_file).await.is_none());
        assert!(!run_file.exists());

        // A live process with the wrong control token is not treated as ours.
        let control = start_control().await.expect("control server");
        write_json(
            &run_file,
            &json!({
                "pid": std::process::id(),
                "port": 4173,
                "mode": "local",
                "controlPort": control.port,
                "controlToken": "wrong",
            }),
        )
        .expect("write");
        assert!(running(&run_file).await.is_none());
        write_json(
            &run_file,
            &json!({
                "pid": std::process::id(),
                "port": 4173,
                "mode": "local",
                "controlPort": control.port,
                "controlToken": control.token,
            }),
        )
        .expect("write");
        let info = running(&run_file).await.expect("verified running");
        assert_eq!(info.port, 4173);
        assert!(info.outdated(), "no version means before 1.0");

        // A 0.x run file whose port does not answer like Quanta: never signal that process.
        let free = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind").local_addr().expect("addr").port();
        write_json(&run_file, &json!({ "pid": std::process::id(), "port": free, "mode": "local" })).expect("write");
        let info = running(&run_file).await.expect("alive");
        assert!(stop_workspace(&info, &run_file).await.expect_err("refused").contains("could not confirm"));
        control.handle.abort();
    }
}
