//! Verified backups. Port of scripts/backup.mjs, same manifest format.
//! A backup is a folder holding `manifest.json` and a copy of the data under `data/`.
use crate::{error::{Error, Result}, store::persist::blocking};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Component, Path, PathBuf},
};

#[derive(Serialize, Deserialize)]
struct Entry {
    path: String,
    bytes: u64,
    sha256: String,
}
#[derive(Serialize, Deserialize)]
struct Manifest {
    format: u32,
    #[serde(rename = "createdAt", default)]
    created_at: String,
    files: Vec<Entry>,
}

fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// An absolute path with `.` and `..` folded away, without touching the disk.
fn resolve(path: &Path) -> PathBuf {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let mut out = PathBuf::new();
    for part in absolute.components() {
        match part {
            Component::ParentDir => { out.pop(); }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn files(directory: &Path, out: &mut Vec<PathBuf>) -> Result<()> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".quanta.lock" {
            continue; // A process lease is not portable data.
        }
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            return Err(Error::internal("Backup does not follow symbolic links"));
        }
        if kind.is_dir() {
            files(&entry.path(), out)?;
        } else if kind.is_file() && !name.ends_with(".tmp") {
            out.push(entry.path());
        }
    }
    Ok(())
}

fn utc_now() -> String {
    let millis = crate::now_ms();
    let (days, rest) = (millis.div_euclid(86_400_000), millis.rem_euclid(86_400_000));
    // Days since 1970-01-01 to a calendar date (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_part = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_part + 2) / 5 + 1;
    let month = if month_part < 10 { month_part + 3 } else { month_part - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1000 % 60,
        rest % 1000
    )
}

/// Copy `source` into a new folder `destination` and check every file. Returns the
/// number of files copied.
pub async fn create(source: &Path, destination: &Path) -> Result<usize> {
    let (root, target) = (resolve(source), resolve(destination));
    blocking(move || {
        if target == root || target.starts_with(&root) || root.starts_with(&target) {
            return Err(Error::bad("Backup destination must be separate from the data directory"));
        }
        match fs::metadata(&target) {
            Ok(_) => return Err(Error::bad("Backup destination already exists")),
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        let mut found = Vec::new();
        files(&root, &mut found)?;
        found.sort();
        fs::create_dir_all(&target)?;
        let mut manifest = Manifest { format: 1, created_at: utc_now(), files: Vec::new() };
        for path in found {
            let bytes = fs::read(&path)?;
            if path.extension().is_some_and(|ext| ext == "json") {
                serde_json::from_slice::<serde_json::Value>(&bytes).map_err(|error| Error::bad(format!("{} is not valid JSON: {error}", path.display())))?;
            }
            let relative = path.strip_prefix(&root).map_err(|_| Error::internal("Backup path outside the data directory"))?;
            let copy = target.join("data").join(relative);
            if let Some(parent) = copy.parent() {
                fs::create_dir_all(parent)?;
            }
            write_private(&copy, &bytes)?;
            let listed = copy.strip_prefix(&target).map_err(|_| Error::internal("Backup path outside the destination"))?;
            let listed = listed.components().map(|part| part.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/");
            manifest.files.push(Entry { path: listed, bytes: bytes.len() as u64, sha256: sha256(&bytes) });
        }
        write_private(&target.join("manifest.json"), &serde_json::to_vec_pretty(&manifest)?)?;
        check(&target).map(|_| manifest.files.len())
    })
    .await
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut handle = options.open(path)?;
    handle.write_all(bytes)?;
    handle.sync_all()?;
    Ok(())
}

fn check(directory: &Path) -> Result<usize> {
    let root = resolve(directory);
    let manifest: Manifest = fs::read(root.join("manifest.json"))
        .map_err(Error::from)
        .and_then(|bytes| serde_json::from_slice(&bytes).map_err(|_| Error::bad("Invalid backup manifest")))?;
    if manifest.format != 1 {
        return Err(Error::bad("Invalid backup manifest"));
    }
    for entry in &manifest.files {
        let path = resolve(&root.join(&entry.path));
        if !path.starts_with(&root) || path == root {
            return Err(Error::bad("Invalid backup path"));
        }
        let bytes = fs::read(&path)?;
        if bytes.len() as u64 != entry.bytes || sha256(&bytes) != entry.sha256 {
            return Err(Error::bad(format!("Backup checksum mismatch: {}", entry.path)));
        }
    }
    Ok(manifest.files.len())
}

/// Check every file in a backup against its manifest. Returns how many files it holds.
pub async fn verify(directory: &Path) -> Result<usize> {
    let directory = directory.to_path_buf();
    blocking(move || check(&directory)).await
}
