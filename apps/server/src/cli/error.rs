//! Command line errors carry the exit code the shell should see.
#[derive(Debug)]
pub struct CliError {
    pub message: String,
    pub code: u8,
}

impl CliError {
    pub fn new(message: impl Into<String>, code: u8) -> Self {
        Self { message: message.into(), code }
    }
    pub fn usage(message: impl Into<String>) -> Self {
        Self::new(message, 2)
    }
    pub fn fail(message: impl Into<String>) -> Self {
        Self::new(message, 1)
    }
}
