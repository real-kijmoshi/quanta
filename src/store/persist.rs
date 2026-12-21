//! Atomic, fsynced JSON files with a rotating `.bak` and recovery. Port of
//! server/persistence.mjs. Everything here blocks: call it from spawn_blocking.
use crate::error::{Error, Result};
use serde::{Serialize, de::DeserializeOwned};
use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    time::Duration,
};

fn with_suffix(file: &Path, suffix: &str) -> PathBuf {
    let mut name = file.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

/// Run blocking file work off the async threads.
pub async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| Error::internal(format!("background task failed: {error}")))?
}

/// Windows refuses to replace a file another program has open for a moment
/// (virus scanners, indexers). A few short retries ride that out.
fn rename_over(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut attempt = 0;
    loop {
        match fs::rename(from, to) {
            Err(error) if cfg!(windows) && attempt < 8 && error.kind() == ErrorKind::PermissionDenied && !to.is_dir() => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(15 * attempt));
            }
            other => return other,
        }
    }
}

#[cfg(unix)]
fn sync_directory(directory: &Path) {
    if let Ok(handle) = fs::File::open(directory) {
        let _ = handle.sync_all();
    }
}
#[cfg(not(unix))]
fn sync_directory(_directory: &Path) {}

/// Write `bytes` so a crash leaves either the old file or the new one, never half of
/// either. `backup` keeps the previous contents as `<file>.bak`.
pub fn write_bytes(file: &Path, bytes: &[u8], backup: bool) -> Result<()> {
    let id = uuid::Uuid::new_v4();
    let temporary = with_suffix(file, &format!(".{id}.tmp"));
    let previous = with_suffix(&temporary, ".bak");
    let result = (|| -> std::io::Result<()> {
        let mut handle = fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
        handle.write_all(bytes)?;
        handle.sync_all()?;
        drop(handle);
        if backup {
            match fs::copy(file, &previous) {
                Ok(_) => rename_over(&previous, &with_suffix(file, ".bak"))?,
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        rename_over(&temporary, file)?;
        if let Some(parent) = file.parent() {
            sync_directory(parent);
        }
        Ok(())
    })();
    let _ = fs::remove_file(&temporary);
    let _ = fs::remove_file(&previous);
    result.map_err(Error::from)
}

pub fn write_json<T: Serialize + ?Sized>(file: &Path, value: &T, backup: bool) -> Result<()> {
    write_bytes(file, &serde_json::to_vec(value)?, backup)
}

fn parse<T: DeserializeOwned>(bytes: &[u8]) -> std::result::Result<T, serde_json::Error> {
    serde_json::from_slice(bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes))
}

/// Read a JSON file. If it is missing or damaged, fall back to `<file>.bak`, keep the
/// damaged bytes as `<file>.corrupt-<time>` and put the recovered copy back. Nothing
/// readable anywhere is an error: unreadable data is never silently replaced.
pub fn read_json<T: DeserializeOwned + Serialize>(file: &Path) -> Result<Option<T>> {
    let primary = match fs::read(file) {
        Ok(bytes) => match parse::<T>(&bytes) {
            Ok(value) => return Ok(Some(value)),
            Err(error) => Err(error.to_string()),
        },
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    };
    let backup_file = with_suffix(file, ".bak");
    let unreadable = || Error::internal(format!("Unable to load data file: {}", file.display()));
    match fs::read(&backup_file) {
        Ok(bytes) => {
            let recovered = parse::<T>(&bytes).map_err(|_| unreadable())?;
            if primary.is_err() {
                // Keep the damaged bytes for inspection; do not rotate them over the backup.
                let corrupt = with_suffix(file, &format!(".corrupt-{}", crate::now_ms()));
                let _ = fs::copy(file, corrupt);
            }
            write_json(file, &recovered, false)?;
            eprintln!("Recovered JSON from backup: {}", file.display());
            Ok(Some(recovered))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => match primary {
            Ok(()) => Ok(None),
            Err(_) => Err(unreadable()),
        },
        Err(_) => Err(unreadable()),
    }
}
