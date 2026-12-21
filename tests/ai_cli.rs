use quanta::ai::cli::{cli_turn, resolve_executable};
use quanta::ai::tools::ai_tools;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;

static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn setenv(key: &str, value: &str) {
    unsafe { std::env::set_var(key, value) };
}

fn unset(key: &str) {
    unsafe { std::env::remove_var(key) };
}

fn clear_cli_env() {
    for key in ["QUANTA_CODEX_BIN", "QUANTA_CLAUDE_BIN", "QUANTA_AI_TIMEOUT", "QUANTA_TEST_PID_FILE"] {
        unset(key);
    }
}

fn write_script(dir: &TempDir, name: &str, body: &str) -> std::path::PathBuf {
    let path = dir.path().join(name);
    std::fs::write(&path, body).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&path, permissions).unwrap();
    }
    path
}

const INFO_FIXTURE: &str = r#"
import { writeFileSync, existsSync } from 'node:fs';
let prompt = '';
for await (const part of process.stdin) prompt += part;
const args = process.argv.slice(2);
const schemaIndex = args.indexOf('--output-schema');
const inlineIndex = args.indexOf('--json-schema');
let schemaOk = false;
if (schemaIndex >= 0) {
  schemaOk = existsSync(args[schemaIndex + 1]);
} else if (inlineIndex >= 0) {
  try {
    const schema = JSON.parse(args[inlineIndex + 1]);
    schemaOk = schema.type === 'object' && Array.isArray(schema.properties.actions.items.properties.name.enum);
  } catch { schemaOk = false; }
}
const info = { cwd: process.cwd(), prompt, args, schemaExists: schemaOk };
const response = { reply: JSON.stringify(info), actions: [] };
if (args[0] === 'exec') {
  writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(response));
} else {
  console.log(JSON.stringify({ structured_output: response }));
}
"#;

const WAIT_FIXTURE: &str = r#"
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
let prompt = '';
for await (const part of process.stdin) prompt += part;
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
writeFileSync(process.env.QUANTA_TEST_PID_FILE, String(child.pid));
await new Promise((resolve) => setTimeout(resolve, 30000));
"#;

const INVALID_FIXTURE: &str = r#"
import { writeFileSync } from 'node:fs';
let prompt = '';
for await (const part of process.stdin) prompt += part;
const args = process.argv.slice(2);
const response = prompt.includes('IS_ERROR') ? { is_error: true } : { reply: 'x', actions: 'nope' };
if (args[0] === 'exec') {
  writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(response));
} else {
  console.log(JSON.stringify(response));
}
"#;

#[cfg(windows)]
fn alive(pid: u32) -> bool {
    std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .output()
        .map(|output| String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\"")))
        .unwrap_or(false)
}

#[cfg(unix)]
fn alive(pid: u32) -> bool {
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

async fn wait_dead(pid: u32) {
    for _ in 0..40 {
        if !alive(pid) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!alive(pid), "process {pid} still running");
}

async fn wait_for_file(path: &Path) -> String {
    for _ in 0..60 {
        if let Ok(text) = std::fs::read_to_string(path)
            && !text.trim().is_empty()
        {
            return text;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("{} was not written", path.display());
}

async fn codex_and_claude_code_run_isolated_with_prompt_on_stdin_inner() {
    let _guard = ENV_LOCK.lock().await;
    clear_cli_env();
    let dir = tempfile::tempdir().unwrap();
    let fixture = write_script(&dir, "cli.mjs", INFO_FIXTURE);
    setenv("QUANTA_CODEX_BIN", &fixture.to_string_lossy());
    setenv("QUANTA_CLAUDE_BIN", &fixture.to_string_lossy());
    setenv("QUANTA_AI_TIMEOUT", "5000");
    let tools = ai_tools();
    let messages = json!([{"role":"user","content":"hello from the test"}]);
    let cancel = CancellationToken::new();

    let codex = resolve_executable("codex").unwrap();
    let result = cli_turn(&codex, "codex", "my-model", "system prompt text", &messages, &tools, None, &cancel).await.unwrap();
    let info: Value = serde_json::from_str(&result.reply).unwrap();
    assert_eq!(result.actions.len(), 0);
    assert!(info["prompt"].as_str().unwrap().contains("system prompt text"));
    assert!(info["prompt"].as_str().unwrap().contains("hello from the test"));
    assert!(info["prompt"].as_str().unwrap().contains("You are a board assistant."));
    assert!(info["prompt"].as_str().unwrap().contains("Tools:"));
    assert!(info["prompt"].as_str().unwrap().contains("Conversation:"));
    assert_eq!(info["schemaExists"], true);
    let cwd = info["cwd"].as_str().unwrap();
    assert!(cwd.contains("quanta-assistant-"), "{cwd}");
    assert!(!Path::new(cwd).exists(), "temporary folder must be cleaned up");
    let args: Vec<&str> = info["args"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    for expected in ["exec", "--ignore-user-config", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only", "--config", "approval_policy=\"never\"", "--json", "--model", "my-model", "-"] {
        assert!(args.contains(&expected), "missing {expected} in {args:?}");
    }
    assert!(args.contains(&"--output-schema"));
    assert!(args.contains(&"--output-last-message"));

    let claude = resolve_executable("claude-code").unwrap();
    let result = cli_turn(&claude, "claude-code", "", "system prompt text", &messages, &tools, None, &cancel).await.unwrap();
    let info: Value = serde_json::from_str(&result.reply).unwrap();
    let args: Vec<&str> = info["args"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    for expected in ["-p", "--output-format", "json", "--tools", "--strict-mcp-config", "--mcp-config", "{\"mcpServers\":{}}", "--permission-mode", "dontAsk", "--no-session-persistence"] {
        assert!(args.contains(&expected), "missing {expected} in {args:?}");
    }
    assert!(args.contains(&""));
    assert!(args.contains(&"--json-schema"));
    assert!(!args.contains(&"--model"));
    assert_eq!(info["schemaExists"], true);
}

async fn cli_cancel_and_timeout_kill_the_whole_process_tree_inner() {
    let _guard = ENV_LOCK.lock().await;
    clear_cli_env();
    let dir = tempfile::tempdir().unwrap();
    let fixture = write_script(&dir, "wait.mjs", WAIT_FIXTURE);
    let pid_file = dir.path().join("child.pid");
    setenv("QUANTA_CODEX_BIN", &fixture.to_string_lossy());
    setenv("QUANTA_TEST_PID_FILE", &pid_file.to_string_lossy());
    setenv("QUANTA_AI_TIMEOUT", "5000");
    let target = resolve_executable("codex").unwrap();
    let tools = ai_tools();
    let messages = json!([{"role":"user","content":"wait"}]);
    let cancel = CancellationToken::new();
    let task = tokio::spawn({
        let target = target.clone();
        let messages = messages.clone();
        let cancel = cancel.clone();
        let tools = tools.clone();
        async move { cli_turn(&target, "codex", "", "sys", &messages, &tools, None, &cancel).await }
    });
    let pid: u32 = wait_for_file(&pid_file).await.trim().parse().unwrap();
    cancel.cancel();
    let result = tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap();
    assert_eq!(result.unwrap_err().message, "Request cancelled");
    wait_dead(pid).await;

    let pid_file_timeout = dir.path().join("child-timeout.pid");
    setenv("QUANTA_TEST_PID_FILE", &pid_file_timeout.to_string_lossy());
    setenv("QUANTA_AI_TIMEOUT", "250");
    let timeout_target = resolve_executable("codex").unwrap();
    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        cli_turn(&timeout_target, "codex", "", "sys", &messages, &tools, None, &CancellationToken::new()),
    )
    .await
    .unwrap();
    assert_eq!(outcome.unwrap_err().message, "Terminal assistant timed out");
    let timeout_pid: u32 = wait_for_file(&pid_file_timeout).await.trim().parse().unwrap();
    wait_dead(timeout_pid).await;
}

async fn windows_shim_resolution_is_safe_and_invalid_output_is_rejected_inner() {
    let _guard = ENV_LOCK.lock().await;
    clear_cli_env();
    let dir = tempfile::tempdir().unwrap();
    let shim_dir = dir.path().join("bin");
    // npm's .cmd files exist on Windows only.
    if cfg!(windows) {
        std::fs::create_dir_all(shim_dir.join("node_modules").join("@anthropic-ai").join("claude-code")).unwrap();
        let entry = shim_dir.join("node_modules").join("@anthropic-ai").join("claude-code").join("cli.js");
        std::fs::write(&entry, "console.log('{}')").unwrap();
        let shim = shim_dir.join("claude.cmd");
        std::fs::write(&shim, "@echo off\r\n").unwrap();
        setenv("QUANTA_CLAUDE_BIN", &shim.to_string_lossy());
        let resolved = resolve_executable("claude-code").unwrap();
        assert!(!resolved.program.to_lowercase().contains("cmd"));
        assert_eq!(resolved.args.len(), 1);
        assert!(resolved.args[0].to_lowercase().ends_with("cli.js"));
        assert!(!resolved.args[0].contains("prompt"));

        std::fs::remove_file(&entry).unwrap();
        assert!(resolve_executable("claude-code").is_none());
    }

    let script = write_script(&dir, "invalid.mjs", INVALID_FIXTURE);
    setenv("QUANTA_CLAUDE_BIN", &script.to_string_lossy());
    let target = resolve_executable("claude-code").unwrap();
    let tools = ai_tools();
    let messages = json!([{"role":"user","content":"hi"}]);
    let error = cli_turn(&target, "claude-code", "", "sys", &messages, &tools, None, &CancellationToken::new())
        .await
        .unwrap_err();
    assert_eq!(error.message, "Terminal assistant returned invalid board actions");
    let messages = json!([{"role":"user","content":"IS_ERROR"}]);
    let error = cli_turn(&target, "claude-code", "", "sys", &messages, &tools, None, &CancellationToken::new())
        .await
        .unwrap_err();
    assert_eq!(error.message, "Claude Code could not complete the request. Check its login in your terminal.");
}

#[tokio::test]
async fn codex_and_claude_code_run_isolated_with_prompt_on_stdin() {
    tokio::time::timeout(Duration::from_secs(20), codex_and_claude_code_run_isolated_with_prompt_on_stdin_inner())
        .await
        .expect("test timed out");
}

#[tokio::test]
async fn cli_cancel_and_timeout_kill_the_whole_process_tree() {
    tokio::time::timeout(Duration::from_secs(20), cli_cancel_and_timeout_kill_the_whole_process_tree_inner())
        .await
        .expect("test timed out");
}

#[tokio::test]
async fn windows_shim_resolution_is_safe_and_invalid_output_is_rejected() {
    tokio::time::timeout(Duration::from_secs(20), windows_shim_resolution_is_safe_and_invalid_output_is_rejected_inner())
        .await
        .expect("test timed out");
}
