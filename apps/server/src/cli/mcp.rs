//! `quanta mcp`: MCP over standard input and output, for programs such as Claude Desktop that
//! start their tools themselves. Each line is passed on to the running workspace, which is
//! started first when it is not. Nothing but MCP messages may be written to standard output.
use super::process;
use serde_json::{Value, json};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// The port of the running workspace, starting it for this computer only when needed.
async fn workspace(run_file: &Path, data: &Path) -> Result<u16, String> {
    if let Some(info) = process::running(run_file).await {
        return Ok(info.port);
    }
    let exe = std::env::current_exe().map_err(|error| format!("cannot find the quanta program: {error}"))?;
    let mut command = std::process::Command::new(exe);
    command.args(["start", "--local", "--no-open", "--data"]).arg(data).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    process::detach_std(&mut command);
    let mut child = command.spawn().map_err(|error| format!("could not start Quanta: {error}"))?;
    for _ in 0..150 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        if let Some(info) = process::running(run_file).await
            && process::healthy(info.port).await
        {
            return Ok(info.port);
        }
        if matches!(child.try_wait(), Ok(Some(status)) if !status.success()) {
            break;
        }
    }
    Err("Quanta did not start. Open it once yourself, or run \"quanta doctor\".".into())
}

async fn forward(client: &reqwest::Client, port: u16, line: &str) -> Result<Option<String>, reqwest::Error> {
    let response = client.post(format!("http://localhost:{port}/mcp")).header("content-type", "application/json").body(line.to_string()).send().await?;
    let text = response.text().await?;
    // Compact JSON has no line breaks; an error page might.
    Ok(serde_json::from_str::<Value>(&text).ok().filter(|answer| answer.get("jsonrpc").is_some() || answer.is_array()).map(|answer| answer.to_string()))
}

pub async fn run(run_file: &Path, data: &Path) -> i32 {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let Ok(client) = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(60)).build() else { return 1 };
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut out = tokio::io::stdout();
    let mut port = None;
    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        let id = serde_json::from_str::<Value>(&line).ok().and_then(|message| message.get("id").cloned());
        let mut answer = Err(String::new());
        // Twice: Quanta may have been stopped or restarted on another port since the last message.
        for _ in 0..2 {
            let at = match port {
                Some(at) => at,
                None => match workspace(run_file, data).await {
                    Ok(at) => *port.insert(at),
                    Err(error) => { answer = Err(error); break }
                },
            };
            match forward(&client, at, &line).await {
                Ok(text) => { answer = Ok(text); break }
                Err(error) => {
                    answer = Err(format!("could not reach Quanta: {error}"));
                    port = None;
                    // Anything but a refused connection may have arrived; sending it again could repeat it.
                    if !error.is_connect() { break }
                }
            }
        }
        let reply = match (answer, id) {
            (Ok(Some(text)), _) => text,
            (Ok(None), None) | (Err(_), None) => continue,
            (Ok(None), Some(id)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32603, "message": "Quanta did not accept this request. It may be set up with accounts; use its web address and a personal token instead." } }).to_string(),
            (Err(error), Some(id)) => {
                eprintln!("quanta mcp: {error}");
                json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32603, "message": error } }).to_string()
            }
        };
        if out.write_all(format!("{reply}\n").as_bytes()).await.is_err() || out.flush().await.is_err() {
            break;
        }
    }
    0
}
