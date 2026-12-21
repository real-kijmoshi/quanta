//! Runs code cards on this computer. Port of server/exec.mjs; loopback owner only.
use crate::error::Result;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

const MAX_OUTPUT: usize = 4 * 1024 * 1024;
const MAX_ERROR: usize = 256 * 1024;
const HARNESS: &str = include_str!("../../../packages/shared/harness.py");

#[derive(Debug, Clone, Default)]
struct Target {
    command: String,
    args: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Runtimes {
    python: Option<Target>,
    node: Option<Target>,
}

fn py_args() -> Vec<String> {
    vec![
        "-X".into(),
        "utf8".into(),
        "-c".into(),
        format!("{HARNESS}\nimport sys as _s\n_s.exit(0 if _quanta_run(_s.stdin.read()) else 1)\n"),
    ]
}

fn hide_console(command: &mut Command) {
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: code cards and probes must not flash a console window.
        command.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    let _ = command;
}

async fn probe(command: &str) -> bool {
    let mut cmd = Command::new(command);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_console(&mut cmd);
    match cmd.status().await {
        Ok(status) => status.success(),
        Err(_) => false,
    }
}

impl Runtimes {
    pub async fn detect() -> Self {
        let node_probe = probe("node");
        let python_probe = async {
            for command in ["python", "python3", "py"] {
                if probe(command).await {
                    let mut args = Vec::new();
                    if command == "py" {
                        args.push("-3".to_string());
                    }
                    args.extend(py_args());
                    return Some(Target { command: command.to_string(), args });
                }
            }
            None
        };
        let (node_ok, python) = tokio::join!(node_probe, python_probe);
        let node = if node_ok {
            Some(Target {
                command: "node".into(),
                args: vec!["--input-type=module".into(), "-".into()],
            })
        } else {
            None
        };
        Self { python, node }
    }

    /// {"javascript": true, "node": bool, "python": bool}
    pub fn available(&self) -> BTreeMap<String, bool> {
        let mut map = BTreeMap::new();
        map.insert("javascript".to_string(), true);
        map.insert("node".to_string(), self.node.is_some());
        map.insert("python".to_string(), self.python.is_some());
        map
    }

    pub async fn run(&self, lang: &str, code: &str) -> Result<Value> {
        let result = match lang {
            "python" => match &self.python {
                Some(target) => run_target(target, code, true, timeout_ms()).await,
                None => cannot_run(lang),
            },
            "node" | "javascript" => match &self.node {
                Some(target) => run_target(target, code, false, timeout_ms()).await,
                None => cannot_run(if lang == "javascript" { "node" } else { lang }),
            },
            other => cannot_run(other),
        };
        Ok(result)
    }
}

fn timeout_ms() -> u64 {
    crate::config::var("QUANTA_RUN_TIMEOUT")
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(20_000)
}

fn cannot_run(lang: &str) -> Value {
    if matches!(lang, "python" | "node") {
        json!({ "ok": false, "error": format!("{lang} is not installed on this machine") })
    } else {
        json!({ "ok": false, "error": format!("{lang} cannot run on the server") })
    }
}

async fn read_limited<R: AsyncRead + Unpin>(mut reader: R, limit: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buffer = [0u8; 8192];
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                if out.len() < limit {
                    let take = (limit - out.len()).min(count);
                    out.extend_from_slice(&buffer[..take]);
                }
            }
        }
    }
    out
}

async fn collect_task(mut handle: tokio::task::JoinHandle<Vec<u8>>) -> Vec<u8> {
    match tokio::time::timeout(Duration::from_secs(1), &mut handle).await {
        Ok(Ok(bytes)) => bytes,
        _ => {
            handle.abort();
            Vec::new()
        }
    }
}

#[cfg(unix)]
fn kill_tree(pid: u32) {
    let pid = pid as i32;
    // Each child runs in its own process group, so a negative pid reaches its descendants.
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

struct HarnessOutput {
    stdout: String,
    images: Vec<String>,
    value: Value,
    series: Option<Value>,
}

fn split_harness_output(stdout: &str) -> HarnessOutput {
    let mut images = Vec::new();
    let mut value = Value::Null;
    let mut series = None;
    let mut text = Vec::new();
    for raw in stdout.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if let Some(rest) = line.strip_prefix("\x1eIMG:") {
            images.push(format!("data:image/png;base64,{rest}"));
        } else if let Some(rest) = line.strip_prefix("\x1eSERIES:") {
            if let Ok(parsed) = serde_json::from_str::<Value>(rest) {
                series = Some(parsed);
            }
        } else if let Some(rest) = line.strip_prefix("\x1eVAL:") {
            value = serde_json::from_str::<Value>(rest).unwrap_or_else(|_| Value::String(rest.to_string()));
        } else {
            text.push(line);
        }
    }
    HarnessOutput { stdout: text.join("\n"), images, value, series }
}

struct RunResult {
    ok: bool,
    error: Option<String>,
    exit: Option<Option<i32>>,
    stdout: String,
    images: Vec<String>,
    value: Value,
    series: Option<Option<Value>>,
    stderr: String,
    ms: i64,
}

impl RunResult {
    fn into_value(self) -> Value {
        let mut map = Map::new();
        map.insert("ok".into(), Value::Bool(self.ok));
        if let Some(message) = self.error {
            map.insert("error".into(), Value::String(message));
        }
        if let Some(code) = self.exit {
            map.insert("exitCode".into(), code.map(Value::from).unwrap_or(Value::Null));
        }
        map.insert("stdout".into(), Value::String(self.stdout));
        map.insert("images".into(), json!(self.images));
        map.insert("value".into(), self.value);
        if let Some(parsed_series) = self.series {
            map.insert("series".into(), parsed_series.unwrap_or(Value::Null));
        }
        map.insert("stderr".into(), Value::String(self.stderr));
        map.insert("ms".into(), Value::from(self.ms));
        Value::Object(map)
    }
}

/// A card has no business with the secrets of this server: its own settings and the keys the
/// assistant uses. What a card prints is stored on the board, where guests can read it.
fn private_env(name: &str) -> bool {
    let name = name.to_ascii_uppercase();
    name.starts_with("QUANTA_")
        || ["ANTHROPIC_", "OPENAI_", "OPENROUTER_", "CLAUDE_CODE_", "CODEX_"].iter().any(|prefix| name.starts_with(prefix))
}

async fn run_target(target: &Target, code: &str, python: bool, timeout: u64) -> Value {
    let started = crate::now_ms();
    let mut command = Command::new(&target.command);
    command
        .env_clear()
        .envs(std::env::vars_os().filter(|(name, _)| name.to_str().is_none_or(|name| !private_env(name))))
        .args(&target.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .env("PYTHONIOENCODING", "utf-8")
        .env("MPLBACKEND", "Agg");
    #[cfg(unix)]
    {
        // A separate group lets a timeout end anything the card started.
        command.process_group(0);
    }
    hide_console(&mut command);

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return RunResult {
                ok: false,
                error: Some(error.to_string()),
                exit: None,
                stdout: String::new(),
                images: Vec::new(),
                value: Value::Null,
                series: python.then_some(None),
                stderr: String::new(),
                ms: crate::now_ms() - started,
            }
            .into_value();
        }
    };
    let pid = child.id();
    let stdout_task = child.stdout.take().map(|pipe| tokio::spawn(read_limited(pipe, MAX_OUTPUT)));
    let stderr_task = child.stderr.take().map(|pipe| tokio::spawn(read_limited(pipe, MAX_ERROR)));
    if let Some(mut stdin) = child.stdin.take() {
        let bytes = code.as_bytes().to_vec();
        tokio::spawn(async move {
            let _ = stdin.write_all(&bytes).await;
            let _ = stdin.shutdown().await;
        });
    }

    let mut timed_out = false;
    let mut wait_error = None;
    let waited = tokio::time::timeout(Duration::from_millis(timeout), child.wait()).await;
    let status = match waited {
        Ok(Ok(status)) => Some(status),
        Ok(Err(error)) => {
            wait_error = Some(error.to_string());
            None
        }
        Err(_) => {
            timed_out = true;
            if let Some(pid) = pid {
                kill_tree(pid);
            }
            match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
                Ok(Ok(status)) => Some(status),
                Ok(Err(error)) => {
                    wait_error = Some(error.to_string());
                    None
                }
                Err(_) => None,
            }
        }
    };

    let stdout_bytes = match stdout_task {
        Some(task) => collect_task(task).await,
        None => Vec::new(),
    };
    let stderr_bytes = match stderr_task {
        Some(task) => collect_task(task).await,
        None => Vec::new(),
    };
    let stdout = String::from_utf8_lossy(&stdout_bytes).into_owned();
    let stderr = String::from_utf8_lossy(&stderr_bytes).into_owned();
    let parsed = if python {
        let parsed = split_harness_output(&stdout);
        (parsed.stdout, parsed.images, parsed.value, Some(parsed.series))
    } else {
        (stdout, Vec::new(), Value::Null, None)
    };

    if timed_out {
        let seconds = timeout as f64 / 1000.0;
        return RunResult {
            ok: false,
            error: Some(format!("Timed out after {seconds} s")),
            exit: None,
            stdout: parsed.0,
            images: parsed.1,
            value: parsed.2,
            series: python.then_some(parsed.3.flatten()),
            stderr,
            ms: crate::now_ms() - started,
        }
        .into_value();
    }
    if let Some(error) = wait_error {
        return RunResult {
            ok: false,
            error: Some(error),
            exit: None,
            stdout: parsed.0,
            images: parsed.1,
            value: parsed.2,
            series: python.then_some(parsed.3.flatten()),
            stderr,
            ms: crate::now_ms() - started,
        }
        .into_value();
    }
    let code = status.and_then(|status| status.code());
    RunResult {
        ok: code == Some(0),
        error: None,
        exit: Some(code),
        stdout: parsed.0,
        images: parsed.1,
        value: parsed.2,
        series: python.then_some(parsed.3.flatten()),
        stderr,
        ms: crate::now_ms() - started,
    }
    .into_value()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cards_do_not_get_the_servers_secrets() {
        for name in ["QUANTA_SECRET", "QUANTA_OWNER_TOKEN", "QUANTA_COMPATIBLE_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "OpenRouter_Api_Key"] {
            assert!(private_env(name), "{name}");
        }
        for name in ["PATH", "HOME", "SYSTEMROOT", "VIRTUAL_ENV", "PYTHONPATH", "LANG"] {
            assert!(!private_env(name), "{name}");
        }
    }

    #[test]
    fn harness_markers_are_split() {
        let parsed = split_harness_output(
            "hello\n\x1eIMG:AAAA\n\x1eVAL:\"3\"\n\x1eSERIES:[[0,1.5]]\n",
        );
        assert_eq!(parsed.stdout, "hello\n");
        assert_eq!(parsed.images, vec!["data:image/png;base64,AAAA"]);
        assert_eq!(parsed.value, Value::String("3".into()));
        assert_eq!(parsed.series, Some(json!([[0, 1.5]])));
    }

    #[tokio::test]
    async fn unknown_language_is_reported() {
        let runtimes = Runtimes::default();
        let result = runtimes.run("ruby", "puts 1").await.expect("infallible");
        assert_eq!(result["ok"], false);
        assert_eq!(result["error"], "ruby cannot run on the server");
    }

    #[tokio::test]
    async fn node_prints_stdout_when_installed() {
        let runtimes = Runtimes::detect().await;
        if !runtimes.available()["node"] {
            return;
        }
        let result = runtimes.run("node", "console.log('hi')").await.expect("infallible");
        assert_eq!(result["ok"], true);
        assert_eq!(result["exitCode"], 0);
        assert_eq!(result["stdout"], "hi\n");
        assert_eq!(result["images"], json!([]));
        assert_eq!(result["value"], Value::Null);
        assert!(result.get("series").is_none());
    }

    #[tokio::test]
    async fn python_returns_trailing_expression() {
        let runtimes = Runtimes::detect().await;
        if !runtimes.available()["python"] {
            return;
        }
        let result = runtimes.run("python", "x = 2\nx + 1").await.expect("infallible");
        assert_eq!(result["ok"], true);
        assert_eq!(result["value"], "3");
        assert_eq!(result["series"], Value::Null);
        assert_eq!(result["images"], json!([]));
    }
}
