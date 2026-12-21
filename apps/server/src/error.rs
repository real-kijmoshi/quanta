//! One error type with an HTTP status. 5xx messages are logged, never sent.
use std::fmt;

#[derive(Debug, Clone)]
pub struct Error {
    pub status: u16,
    pub message: String,
}
pub type Result<T, E = Error> = std::result::Result<T, E>;

impl Error {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }
    pub fn bad(message: impl Into<String>) -> Self { Self::new(400, message) }
    pub fn unauthorized(message: impl Into<String>) -> Self { Self::new(401, message) }
    pub fn forbidden(message: impl Into<String>) -> Self { Self::new(403, message) }
    pub fn not_found(message: impl Into<String>) -> Self { Self::new(404, message) }
    pub fn internal(message: impl Into<String>) -> Self { Self::new(500, message) }
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str(&self.message) }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self { Self::internal(error.to_string()) }
}
impl From<serde_json::Error> for Error {
    fn from(error: serde_json::Error) -> Self { Self::internal(error.to_string()) }
}
impl From<anyhow::Error> for Error {
    fn from(error: anyhow::Error) -> Self { Self::internal(error.to_string()) }
}
