//! Startup checks and wording. Port of server/startup.mjs.
use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::time::Duration;

pub struct Summary {
    pub url: String,
    pub sharing: bool,
    pub share_urls: Vec<String>,
    pub data: String,
    pub boards: usize,
    pub languages: Vec<String>,
    pub assistant: String,
    pub next: Vec<String>,
}

/// Parses a port the way the command line does: digits only, 1 to 65535.
pub fn parse_port(value: &str) -> Option<u16> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    match value.parse::<u32>() {
        Ok(port) if (1..=65535).contains(&port) => Some(port as u16),
        _ => None,
    }
}

pub fn invalid_port(value: &str) -> String {
    format!("invalid port \"{value}\". Use a number from 1 to 65535.")
}

fn probe_host(host: &str) -> &str {
    match host {
        "" | "0.0.0.0" => "127.0.0.1",
        "::" => "::1",
        other => other,
    }
}

/// Binding alone can succeed next to a listener on another address (Windows,
/// macOS), so also see whether anything answers on the port.
/// A listener on this computer answers within a millisecond or two; Windows spends seconds
/// retrying a closed port, so stop early.
pub async fn port_taken(port: u16, host: &str) -> bool {
    let host = probe_host(host).to_string();
    let connect = tokio::net::TcpStream::connect((host.as_str(), port));
    matches!(tokio::time::timeout(Duration::from_millis(120), connect).await, Ok(Ok(_)))
}

pub fn port_in_use(port: u16) -> String {
    format!("port {port} is already in use. Stop what is using it, or pick another port with --port or PORT.")
}

fn lower_first(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_lowercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

/// One line for anything that stops the server from listening.
pub fn listen_error(error: &std::io::Error, port: u16, host: &str) -> String {
    let raw = error.raw_os_error();
    let addr_in_use = error.kind() == ErrorKind::AddrInUse || matches!(raw, Some(98 | 48 | 10048));
    if addr_in_use {
        return port_in_use(port);
    }
    let permission = error.kind() == ErrorKind::PermissionDenied || matches!(raw, Some(13 | 10013));
    if permission {
        return format!("not allowed to listen on port {port}. Pick another port with --port or PORT.");
    }
    let unavailable = error.kind() == ErrorKind::AddrNotAvailable
        || error.kind() == ErrorKind::NotFound
        || matches!(raw, Some(99 | 49 | 10049 | 11001));
    if unavailable {
        return format!("cannot listen on \"{host}\". Check the HOST environment variable.");
    }
    let message = error.to_string();
    let first = message.split('\n').next().unwrap_or("");
    format!("could not start: {}", lower_first(first))
}

/// The host people should type. Wildcard and loopback binds are all "localhost".
pub fn display_host(host: &str) -> String {
    if ["", "127.0.0.1", "0.0.0.0", "::", "::1", "localhost"].contains(&host) {
        "localhost".into()
    } else if host.contains(':') {
        format!("[{host}]")
    } else {
        host.into()
    }
}

/// The languages this server can actually run, unique, in detection order.
pub fn code_languages(runtimes: &BTreeMap<String, bool>) -> Vec<String> {
    let mut languages = Vec::new();
    for (key, ok) in runtimes {
        if !*ok {
            continue;
        }
        let label = match key.as_str() {
            "javascript" | "node" => "JavaScript",
            "python" => "Python",
            other => other,
        };
        if !languages.iter().any(|existing| existing == label) {
            languages.push(label.to_string());
        }
    }
    languages
}

fn row(label: &str, value: &str) -> String {
    let padding = 14usize.saturating_sub(label.chars().count());
    format!("{label}{}{value}", " ".repeat(padding))
}

/// The "where is everything" block printed after a start and by `quanta status`.
pub fn summary_lines(summary: &Summary) -> Vec<String> {
    let mut rows = vec![
        ("App".to_string(), summary.url.clone()),
        ("MCP endpoint".to_string(), format!("{}/mcp", summary.url)),
    ];
    if summary.sharing {
        if summary.share_urls.is_empty() {
            rows.push(("Share".to_string(), "no network address found".to_string()));
        } else {
            for address in &summary.share_urls {
                rows.push(("Share".to_string(), address.clone()));
            }
        }
    }
    if !summary.data.is_empty() {
        let noun = if summary.boards == 1 { "board" } else { "boards" };
        rows.push(("Data".to_string(), format!("{} ({} {noun})", summary.data, summary.boards)));
    }
    if !summary.languages.is_empty() {
        rows.push(("Code cards".to_string(), summary.languages.join(", ")));
    }
    if !summary.assistant.is_empty() {
        rows.push(("Assistant".to_string(), summary.assistant.clone()));
    }
    for (index, step) in summary.next.iter().enumerate() {
        rows.push((if index == 0 { "Next".to_string() } else { String::new() }, step.clone()));
    }
    rows.iter().map(|(label, value)| row(label, value)).collect()
}

pub fn next_steps(url: &str, sharing: bool, hosted: bool) -> Vec<String> {
    if hosted {
        return vec![format!("Open {url} and sign in.")];
    }
    vec![
        format!("Open {url} in your browser."),
        if sharing {
            "Let others in: open a board, then Share > Copy link.".into()
        } else {
            "Collaborate with: quanta --share (your network) or quanta --tunnel (the internet).".into()
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ports_are_strict() {
        assert_eq!(parse_port("4173"), Some(4173));
        assert_eq!(parse_port("0"), None);
        assert_eq!(parse_port("65536"), None);
        assert_eq!(parse_port("+10"), None);
        assert_eq!(parse_port(" 10"), None);
        assert_eq!(parse_port("abc"), None);
        assert_eq!(invalid_port("0"), "invalid port \"0\". Use a number from 1 to 65535.");
    }

    #[test]
    fn hosts_and_steps_match_014() {
        assert_eq!(display_host("0.0.0.0"), "localhost");
        assert_eq!(display_host("::1"), "localhost");
        assert_eq!(display_host("fe80::1"), "[fe80::1]");
        assert_eq!(display_host("board.example.com"), "board.example.com");
        assert_eq!(next_steps("http://localhost:4173", false, false)[1], "Collaborate with: quanta --share (your network) or quanta --tunnel (the internet).");
        assert_eq!(next_steps("https://x", true, true), vec!["Open https://x and sign in."]);
    }

    #[test]
    fn summary_columns() {
        let lines = summary_lines(&Summary {
            url: "http://localhost:4173".into(),
            sharing: true,
            share_urls: vec!["https://a.trycloudflare.com".into()],
            data: "/tmp/data".into(),
            boards: 1,
            languages: vec!["JavaScript".into(), "Python".into()],
            assistant: String::new(),
            next: vec!["Open http://localhost:4173 in your browser.".into(), "second".into()],
        });
        assert_eq!(lines[0], "App           http://localhost:4173");
        assert_eq!(lines[1], "MCP endpoint  http://localhost:4173/mcp");
        assert_eq!(lines[2], "Share         https://a.trycloudflare.com");
        assert_eq!(lines[3], "Data          /tmp/data (1 board)");
        assert_eq!(lines[4], "Code cards    JavaScript, Python");
        assert_eq!(lines[5], "Next          Open http://localhost:4173 in your browser.");
        assert_eq!(lines[6], "              second");
    }

    #[test]
    fn listen_errors_are_actionable() {
        let busy = std::io::Error::new(ErrorKind::AddrInUse, "busy");
        assert_eq!(listen_error(&busy, 4173, "127.0.0.1"), port_in_use(4173));
        let denied = std::io::Error::new(ErrorKind::PermissionDenied, "no");
        assert!(listen_error(&denied, 80, "127.0.0.1").starts_with("not allowed to listen on port 80."));
        let missing = std::io::Error::new(ErrorKind::AddrNotAvailable, "no");
        assert_eq!(listen_error(&missing, 4173, "bad.host"), "cannot listen on \"bad.host\". Check the HOST environment variable.");
    }

    #[tokio::test]
    async fn occupied_port_is_taken() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        assert!(port_taken(port, "").await);
        assert!(port_taken(port, "0.0.0.0").await);
        drop(listener);
        assert!(!port_taken(port, "127.0.0.1").await);
    }
}
