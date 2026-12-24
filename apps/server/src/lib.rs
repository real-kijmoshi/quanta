//! Quanta: one self-contained binary that stores boards, serves the embedded web
//! app, syncs everyone live and opens a public link. See docs/ARCHITECTURE.md.
pub mod access;
pub mod ai;
pub mod auth;
pub mod backup;
pub mod cli;
pub mod config;
pub mod connections;
pub mod error;
pub mod exec;
pub mod http;
pub mod mcp;
pub mod model;
pub mod selection;
pub mod server;
pub mod sharing;
pub mod startup;
pub mod store;
pub mod tunnel;
mod tunnel_ssh;
pub mod validation;

use std::sync::{Arc, OnceLock};

/// Everything a request handler needs. Cheap to clone.
pub type App = Arc<AppState>;

pub struct AppState {
    pub config: config::Config,
    pub store: store::Store,
    pub auth: auth::Auth,
    pub connections: connections::Connections,
    pub ai: ai::Ai,
    pub exec: exec::Runtimes,
    pub live: http::live::Hub,
    /// Set once by server.rs, after the listener exists.
    pub sharing: OnceLock<sharing::Sharing>,
}

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Milliseconds since the epoch, like JavaScript's Date.now().
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0; N];
    getrandom::fill(&mut out).expect("the operating system supplies randomness");
    out
}
