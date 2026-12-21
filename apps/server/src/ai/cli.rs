//! Terminal assistant providers (Claude Code and Codex): executable discovery,
//! isolated temporary working folders, prompt on stdin and whole-tree kills.
use crate::config;
use crate::error::{Error, Result};
use crate::ai::context::Picture;
use crate::ai::providers::ai_timeout_ms;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

const OUTPUT_LIMIT: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct CliTarget {
    pub program: String,
    pub args: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct CliAction {
    pub name: String,
    pub input: Value,
}

#[derive(Debug, Clone)]
pub struct CliResult {
    pub data: Value,
    pub reply: String,
    pub actions: Vec<CliAction>,
}

pub fn cli_schema() -> Value {
    schema_for(&crate::ai::tools::ai_tools())
}

fn schema_for(tools: &[Value]) -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "reply": { "type": "string" },
            "actions": {
                "type": "array",
                "maxItems": 24,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "properties": {
                        "name": {
                            "type": "string",
                            "enum": tools.iter().map(|tool| tool["name"].clone()).collect::<Vec<_>>()
                        },
                        "input": {
                            "type": "string",
                            "description": "A JSON-encoded object containing arguments for the named board tool."
                        }
                    },
                    "required": ["name", "input"]
                }
            }
        },
        "required": ["reply", "actions"]
    })
}

fn executable_ok(path: &Path) -> bool {
    #[cfg(windows)]
    {
        path.exists()
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|meta| meta.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
}

fn exists(path: &Path) -> bool {
    path.exists()
}

fn node_executable() -> String {
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            #[cfg(windows)]
            {
                let exe = dir.join("node.exe");
                if exists(&exe) {
                    return exe.to_string_lossy().into_owned();
                }
            }
            #[cfg(not(windows))]
            {
                let exe = dir.join("node");
                if executable_ok(&exe) {
                    return exe.to_string_lossy().into_owned();
                }
            }
        }
    }
    "node".into()
}

/// Finds the CLI executable on PATH (or the configured binary). On Windows npm's
/// `.cmd`/`.ps1` shims are resolved to their JS entrypoint and run with node
/// directly, so prompts and arguments never pass through a shell.
pub fn resolve_executable(id: &str) -> Option<CliTarget> {
    let is_codex = id == "codex";
    let name = if id == "claude-code" { "claude" } else { "codex" };
    let configured = config::var(if is_codex { "QUANTA_CODEX_BIN" } else { "QUANTA_CLAUDE_BIN" });
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(configured) = configured {
        candidates.push(PathBuf::from(configured));
    } else if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            #[cfg(windows)]
            {
                candidates.push(dir.join(format!("{name}.exe")));
                candidates.push(dir.join(format!("{name}.cmd")));
            }
            #[cfg(not(windows))]
            {
                candidates.push(dir.join(name));
            }
        }
    }
    for path in candidates {
        if !executable_ok(&path) {
            continue;
        }
        let lower = path.to_string_lossy().to_lowercase();
        if lower.ends_with(".cmd") || lower.ends_with(".ps1") {
            let base = path.parent().unwrap_or_else(|| Path::new(""));
            let entry = if is_codex {
                base.join("node_modules").join("@openai").join("codex").join("bin").join("codex.js")
            } else {
                base.join("node_modules").join("@anthropic-ai").join("claude-code").join("cli.js")
            };
            if !exists(&entry) {
                continue;
            }
            return Some(CliTarget { program: node_executable(), args: vec![entry.to_string_lossy().into_owned()] });
        }
        if lower.ends_with(".js") || lower.ends_with(".mjs") {
            return Some(CliTarget { program: node_executable(), args: vec![path.to_string_lossy().into_owned()] });
        }
        return Some(CliTarget { program: path.to_string_lossy().into_owned(), args: Vec::new() });
    }
    None
}

struct TempWork {
    path: PathBuf,
}

impl Drop for TempWork {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn create_temp_work() -> Result<TempWork> {
    let base = std::env::temp_dir();
    for _ in 0..16 {
        let suffix = hex::encode(crate::random_bytes::<8>());
        let path = base.join(format!("quanta-assistant-{suffix}"));
        match std::fs::create_dir(&path) {
            Ok(()) => return Ok(TempWork { path }),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(Error::internal(format!("Could not create temporary folder: {error}"))),
        }
    }
    Err(Error::internal("Could not create temporary folder"))
}

fn spawn_code(error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::NotFound => "ENOENT".into(),
        std::io::ErrorKind::PermissionDenied => "EACCES".into(),
        _ => error.raw_os_error().map(|code| code.to_string()).unwrap_or_else(|| "launch failed".into()),
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

async fn read_some<R: AsyncRead + Unpin>(
    pipe: &mut Option<R>,
    buffer: &mut [u8],
) -> std::io::Result<Option<usize>> {
    match pipe {
        Some(reader) => Ok(Some(reader.read(buffer).await?)),
        None => std::future::pending::<std::io::Result<Option<usize>>>().await,
    }
}

async fn kill_tree(child: &mut tokio::process::Child, pid: Option<u32>) {
    #[cfg(windows)]
    {
        if let Some(pid) = pid {
            let mut killer = Command::new("taskkill");
            killer
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(0x0800_0000);
            if let Ok(mut killer) = killer.spawn() {
                let _ = killer.wait().await;
            } else {
                let _ = child.kill().await;
            }
        } else {
            let _ = child.kill().await;
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    }
    #[cfg(not(windows))]
    {
        if let Some(pid) = pid {
            // The child starts in its own process group, so a negative pid
            // reaches every grandchild it spawned.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
        let _ = child.kill().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn cli_turn(
    target: &CliTarget,
    provider: &str,
    model: &str,
    system: &str,
    messages: &Value,
    tools: &[Value],
    picture: Option<&Picture>,
    cancel: &CancellationToken,
) -> Result<CliResult> {
    if cancel.is_cancelled() {
        return Err(Error::new(400, "Request cancelled"));
    }
    let work = create_temp_work()?;
    let schema_path = work.path.join("response-schema.json");
    let output_path = work.path.join("response.json");
    let schema = schema_for(tools);
    let schema_text = serde_json::to_string(&schema).map_err(|error| Error::internal(error.to_string()))?;
    std::fs::write(&schema_path, schema_text.as_bytes())
        .map_err(|error| Error::internal(format!("Could not prepare terminal assistant: {error}")))?;
    let tools_json = serde_json::to_string(&Value::Array(tools.to_vec()))
        .map_err(|error| Error::internal(error.to_string()))?;
    let messages_json = serde_json::to_string(messages).map_err(|error| Error::internal(error.to_string()))?;
    let prompt = format!(
        "{system}\n\nYou are a board assistant. Do not inspect files or execute commands. Return a JSON reply and proposed board actions. The app executes actions and returns their results. Do not claim actions succeeded until you see the results. Use empty actions when done.\nTools: {tools_json}\nConversation: {messages_json}"
    );
    let schema_arg = serde_json::to_string(&schema).map_err(|error| Error::internal(error.to_string()))?;
    let args: Vec<String> = if provider == "codex" {
        let mut args = vec![
            "exec".into(),
            "--ignore-user-config".into(),
            "--skip-git-repo-check".into(),
            "--ephemeral".into(),
            "--sandbox".into(),
            "read-only".into(),
            "--config".into(),
            "approval_policy=\"never\"".into(),
            "--output-schema".into(),
            schema_path.to_string_lossy().into_owned(),
            "--output-last-message".into(),
            output_path.to_string_lossy().into_owned(),
            "--json".into(),
        ];
        if !model.is_empty() {
            args.push("--model".into());
            args.push(model.to_string());
        }
        if let Some(picture) = picture {
            let path = work.path.join(if picture.media_type == "image/png" { "board.png" } else { "board.jpg" });
            let bytes = STANDARD.decode(&picture.data).map_err(|_| Error::bad("The picture of the board is damaged"))?;
            std::fs::write(&path, bytes).map_err(|error| Error::internal(format!("Could not prepare terminal assistant: {error}")))?;
            args.push(format!("--image={}", path.to_string_lossy()));
        }
        args.push("-".into());
        args
    } else {
        let mut args = vec![
            "-p".into(),
            "--output-format".into(),
            "json".into(),
            "--json-schema".into(),
            schema_arg,
            "--tools".into(),
            String::new(),
            "--strict-mcp-config".into(),
            "--mcp-config".into(),
            "{\"mcpServers\":{}}".into(),
            "--permission-mode".into(),
            "dontAsk".into(),
            "--no-session-persistence".into(),
        ];
        if !model.is_empty() {
            args.push("--model".into());
            args.push(model.to_string());
        }
        if picture.is_some() {
            // Pictures only go in as messages, and messages only with streamed output.
            args[2] = "stream-json".into();
            args.extend(["--input-format", "stream-json", "--verbose"].map(String::from));
        }
        args
    };
    let prompt = match picture {
        Some(picture) if provider != "codex" => {
            let image = json!({ "type": "image", "source": { "type": "base64", "media_type": picture.media_type, "data": picture.data } });
            format!("{}\n", json!({ "type": "user", "message": { "role": "user", "content": [image, { "type": "text", "text": prompt }] } }))
        }
        _ => prompt,
    };

    let mut command = Command::new(&target.program);
    command
        .args(&target.args)
        .args(&args)
        .current_dir(&work.path)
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
    }
    let mut child = command
        .spawn()
        .map_err(|error| Error::new(400, format!("Could not start terminal assistant: {}", spawn_code(&error))))?;
    let pid = child.id();
    if let Some(mut stdin) = child.stdin.take() {
        tokio::spawn(async move {
            let _ = stdin.write_all(prompt.as_bytes()).await;
            let _ = stdin.shutdown().await;
        });
    }
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let mut stdout = Vec::new();
    let mut total = 0usize;
    let mut child_status: Option<std::io::Result<std::process::ExitStatus>> = None;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(ai_timeout_ms());
    let mut failure: Option<&'static str> = None;
    let mut out_buf = [0u8; 8192];
    let mut err_buf = [0u8; 8192];

    loop {
        if child_status.is_some() && stdout_pipe.is_none() && stderr_pipe.is_none() {
            break;
        }
        tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                failure = Some("Request cancelled");
                break;
            }
            _ = tokio::time::sleep_until(deadline) => {
                failure = Some("Terminal assistant timed out");
                break;
            }
            result = read_some(&mut stdout_pipe, &mut out_buf) => {
                match result {
                    Ok(Some(0)) => stdout_pipe = None,
                    Ok(Some(n)) => {
                        total += n;
                        if total > OUTPUT_LIMIT {
                            failure = Some("Terminal output exceeded the limit");
                            break;
                        }
                        stdout.extend_from_slice(&out_buf[..n]);
                    }
                    Ok(None) => {}
                    Err(_) => stdout_pipe = None,
                }
            }
            result = read_some(&mut stderr_pipe, &mut err_buf) => {
                match result {
                    Ok(Some(0)) => stderr_pipe = None,
                    Ok(Some(n)) => {
                        total += n;
                        if total > OUTPUT_LIMIT {
                            failure = Some("Terminal output exceeded the limit");
                            break;
                        }
                    }
                    Ok(None) => {}
                    Err(_) => stderr_pipe = None,
                }
            }
            status = child.wait(), if child_status.is_none() => {
                child_status = Some(status);
            }
        }
    }
    if let Some(reason) = failure {
        kill_tree(&mut child, pid).await;
        return Err(Error::new(400, reason));
    }
    match child_status {
        Some(Ok(status)) if status.code() == Some(0) => {}
        Some(Ok(status)) => {
            let code = status.code().map(|code| code.to_string()).unwrap_or_else(|| "null".into());
            return Err(Error::new(400, format!("Terminal assistant exited ({code}). Check its login and model in your terminal.")));
        }
        Some(Err(error)) => {
            return Err(Error::new(400, format!("Terminal assistant exited ({error}). Check its login and model in your terminal.")));
        }
        None => {
            kill_tree(&mut child, pid).await;
            return Err(Error::new(400, "Terminal assistant exited (null). Check its login and model in your terminal."));
        }
    }

    let result: Value = if provider == "codex" {
        let text = std::fs::read_to_string(&output_path)
            .map_err(|error| Error::new(400, format!("Terminal assistant wrote no result: {error}")))?;
        serde_json::from_str(&text).map_err(|error| Error::new(400, error.to_string()))?
    } else {
        let text = String::from_utf8_lossy(&stdout);
        let text = if picture.is_some() { text.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or_default() } else { text.as_ref() };
        serde_json::from_str(text).map_err(|error| Error::new(400, error.to_string()))?
    };
    if result.get("is_error").is_some_and(truthy) {
        return Err(Error::new(400, "Claude Code could not complete the request. Check its login in your terminal."));
    }
    let data = match result.get("structured_output") {
        Some(value) if !value.is_null() => value.clone(),
        _ => result,
    };
    let Some(reply) = data.get("reply").and_then(Value::as_str).map(str::to_string) else {
        return Err(Error::new(400, "Terminal assistant returned invalid board actions"));
    };
    let Some(actions) = data.get("actions").and_then(Value::as_array) else {
        return Err(Error::new(400, "Terminal assistant returned invalid board actions"));
    };
    if actions.len() > 24 {
        return Err(Error::new(400, "Terminal assistant returned invalid board actions"));
    }
    let actions = actions
        .iter()
        .map(|action| CliAction {
            name: action.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
            input: action.get("input").cloned().unwrap_or(Value::Null),
        })
        .collect();
    Ok(CliResult { data, reply, actions })
}
