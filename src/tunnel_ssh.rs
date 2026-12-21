//! The second way onto the internet: srv.us, a free service reached with the SSH
//! program every current system already has. It is used when Cloudflare's quick
//! tunnels are not working. No account is needed; the address comes from a key we
//! make for this purpose, so it stays the same when sharing is turned on again.
//!
//! srv.us passes on whatever Host header a visitor sends. That is why tunnels
//! connect to a listener of their own (see `Listeners::public_port`).
use crate::{
    error::{Error, Result},
    tunnel::{self, Event, Tunnel},
};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

const SERVER: &str = "srv.us";
const LINK_WAIT: Duration = Duration::from_secs(15);
const REACH_WAIT: Duration = Duration::from_secs(15);

/// `ssh` or `ssh-keygen` from PATH, or where Windows keeps its own.
fn program(name: &str) -> Option<PathBuf> {
    if tunnel::find_on_path(name) {
        return Some(PathBuf::from(name));
    }
    let root = crate::config::var("SystemRoot")?;
    let file = Path::new(&root).join("System32").join("OpenSSH").join(format!("{name}.exe"));
    file.is_file().then_some(file)
}

fn quiet(program: &Path) -> Command {
    let mut command = Command::new(program);
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    command
}

/// A key used for nothing else: the person's own SSH keys are never offered.
async fn key(home: &Path) -> Result<PathBuf> {
    let file = home.join("share-key");
    if file.is_file() {
        return Ok(file);
    }
    std::fs::create_dir_all(home).map_err(|error| Error::internal(format!("could not make a sharing key: {error}")))?;
    let keygen = program("ssh-keygen").ok_or_else(|| Error::internal("SSH is not installed"))?;
    let made = quiet(&keygen).args(["-q", "-t", "ed25519", "-N", "", "-C", "quanta", "-f"]).arg(&file).output().await;
    match made {
        Ok(output) if output.status.success() && file.is_file() => Ok(file),
        Ok(output) => Err(Error::internal(format!("could not make a sharing key: {}", String::from_utf8_lossy(&output.stderr).trim()))),
        Err(error) => Err(Error::internal(format!("could not make a sharing key: {error}"))),
    }
}

/// A path as an `-o` value: ssh reads it like its config file, where spaces need quotes.
fn quoted(path: &Path) -> String {
    format!("\"{}\"", path.display().to_string().replace('\\', "/"))
}

fn arguments(port: u16, home: &Path, key: &Path) -> Vec<String> {
    let mut args: Vec<String> = ["-T", "-F", "none"].map(String::from).to_vec();
    for option in [
        "BatchMode=yes".to_string(),
        "IdentitiesOnly=yes".into(),
        "IdentityAgent=none".into(),
        format!("IdentityFile={}", quoted(key)),
        format!("UserKnownHostsFile={}", quoted(&home.join("share-known-hosts"))),
        // The service publishes no fingerprint. Trust it once, then insist on the same key.
        "StrictHostKeyChecking=accept-new".into(),
        "ExitOnForwardFailure=yes".into(),
        "ForwardAgent=no".into(),
        "ConnectTimeout=10".into(),
        // Notice a dead connection within a minute, so a new one can be opened.
        "ServerAliveInterval=15".into(),
        "ServerAliveCountMax=3".into(),
    ] {
        args.push("-o".into());
        args.push(option);
    }
    args.push("-R".into());
    args.push(format!("1:127.0.0.1:{port}"));
    // A fixed name, or ssh would send the person's login name.
    args.push(format!("quanta@{SERVER}"));
    args
}

fn find_link(text: &str) -> Option<String> {
    text.split("https://").skip(1).find_map(|rest| {
        let end = rest.find(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.')).filter(|end| *end > 0)?;
        let name = rest[..end].strip_suffix(".srv.us")?;
        (name.len() >= 16 && !name.contains('.')).then(|| rest[..end].to_string())
    })
}

/// True once a request to the public address comes back from a Quanta server.
/// The name is not allowed in yet, so a refusal with our header counts.
async fn reaches_us(hostname: &str) -> bool {
    let Ok(client) = tunnel::http_client(Duration::from_secs(5)) else { return false };
    let deadline = tokio::time::Instant::now() + REACH_WAIT;
    while tokio::time::Instant::now() < deadline {
        if let Ok(response) = client.get(format!("https://{hostname}/health")).send().await
            && response.headers().contains_key("x-request-id")
        {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(700)).await;
    }
    false
}

/// Opens a link to `port` on this computer. Dropping the future ends ssh.
pub async fn open(port: u16, home: &Path, cancel: &CancellationToken) -> Result<Tunnel> {
    let attempt = async {
        let ssh = program("ssh").ok_or_else(|| Error::internal("SSH is not installed"))?;
        let key = key(home).await?;
        let mut command = Command::new(ssh);
        command.args(arguments(port, home, &key));
        let mut running = tunnel::launch(command, "ssh")?;
        let mut seen = String::new();
        let hostname = tokio::time::timeout(LINK_WAIT, async {
            while let Some(event) = running.events.recv().await {
                if let Event::Output(text) = event {
                    seen.push_str(&text);
                    if let Some(hostname) = find_link(&seen) {
                        return Some(hostname);
                    }
                }
            }
            None
        })
        .await
        .ok()
        .flatten()
        .ok_or_else(|| {
            let reason: String = seen.lines().map(str::trim).rfind(|line| !line.is_empty()).unwrap_or("no answer").chars().take(160).collect();
            Error::new(503, format!("srv.us gave no link ({reason})"))
        })?;
        if !reaches_us(&hostname).await {
            return Err(Error::new(503, "srv.us gave a link that does not open"));
        }
        // Nobody reads its output from here on, but ssh must never block on writing it.
        let mut events = running.events;
        tokio::spawn(async move { while events.recv().await.is_some() {} });
        Ok(Tunnel { url: format!("https://{hostname}"), hostname, service: SERVER, closed: running.closed, stop: running.stop, guard: Some(running.guard) })
    };
    tokio::select! {
        _ = cancel.cancelled() => Err(Error::internal("Sharing was cancelled.")),
        result = attempt => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_tunnel_address_counts_as_the_link() {
        assert_eq!(find_link("Usage: ssh srv.us -R 1:localhost:3000\r\n1: https://zchbfoqpxhlw2rpnlhlvr24l3u.srv.us/\r\n").as_deref(), Some("zchbfoqpxhlw2rpnlhlvr24l3u.srv.us"));
        for text in ["", "https://docs.srv.us/", "https://srv.us/", "https://zchbfoqpxhlw2rpnlhlvr24l3u.srv.us.evil.test/", "https://zchbfoqpxhlw2rpnlhlvr24l3u.srv.us"] {
            assert_eq!(find_link(text), None, "{text}");
        }
    }

    #[test]
    fn ssh_gets_our_key_and_none_of_the_persons() {
        let args = arguments(5001, Path::new("/home/a b/.quanta"), Path::new("/home/a b/.quanta/share-key"));
        assert!(args.contains(&"IdentityFile=\"/home/a b/.quanta/share-key\"".to_string()));
        assert!(args.contains(&"IdentityAgent=none".to_string()) && args.contains(&"IdentitiesOnly=yes".to_string()));
        assert_eq!(args[args.len() - 3..], ["-R".to_string(), "1:127.0.0.1:5001".into(), "quanta@srv.us".into()]);
    }
}
