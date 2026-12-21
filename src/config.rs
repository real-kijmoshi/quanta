//! Settings resolved once from the command line and the environment.
use std::{env, path::PathBuf};

pub const DEFAULT_PORT: u16 = 4173;

#[derive(Debug, Clone)]
pub struct Config {
    pub port: u16,
    /// Initial bind address. Sharing can change the live one; see sharing.rs.
    pub host: String,
    /// True when HOST was set: the address is the operator's decision.
    pub host_fixed: bool,
    pub data: PathBuf,
    pub home: PathBuf,
    /// Accounts mode (QUANTA_AUTH=1).
    pub hosted: bool,
    pub public_url: String,
    pub owner_token: Option<String>,
    pub allowed_hosts: Vec<String>,
    /// A public address somebody else set up.
    pub tunnel_url: Option<String>,
    pub remote_run: bool,
    /// JSON run file describing the background process, kept in step by sharing.rs.
    pub run_file: Option<PathBuf>,
    /// Only a start through the `quanta` command reads its saved default mode.
    pub can_remember: bool,
    /// Open the internet link as soon as the server is up (`quanta --tunnel`).
    pub start_tunnel: bool,
}

pub fn var(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}
pub fn quanta_home() -> PathBuf {
    var("QUANTA_HOME").map(PathBuf::from).unwrap_or_else(default_home)
}

pub fn default_home() -> PathBuf {
    let home = var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_else(|| ".".into());
    PathBuf::from(home).join(".quanta")
}

impl Config {
    /// Environment only. cli overrides fields afterwards. Err is a user-facing line.
    pub fn from_env() -> Result<Self, String> {
        let port = match var("PORT") {
            None => DEFAULT_PORT,
            Some(text) => text.parse::<u16>().ok().filter(|p| *p > 0)
                .ok_or_else(|| format!("invalid port \"{text}\". Use a number from 1 to 65535."))?,
        };
        let home = quanta_home();
        let host = var("HOST");
        Ok(Self {
            port,
            host_fixed: host.is_some(),
            host: host.unwrap_or_else(|| "127.0.0.1".into()),
            data: var("QUANTA_DATA").map(PathBuf::from).unwrap_or_else(|| home.join("data")),
            home,
            hosted: var("QUANTA_AUTH").as_deref() == Some("1"),
            public_url: var("QUANTA_PUBLIC_URL").unwrap_or_default(),
            owner_token: var("QUANTA_OWNER_TOKEN"),
            allowed_hosts: var("QUANTA_ALLOWED_HOSTS").unwrap_or_default().split(',')
                .map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).collect(),
            tunnel_url: var("QUANTA_TUNNEL_URL"),
            remote_run: var("QUANTA_REMOTE_RUN").as_deref() == Some("1"),
            run_file: var("QUANTA_RUN_FILE").map(PathBuf::from),
            can_remember: var("QUANTA_CLI").as_deref() == Some("1"),
            start_tunnel: false,
        })
    }
}
