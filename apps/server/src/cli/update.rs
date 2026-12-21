//! Self-update: latest GitHub release, SHA-256SUMS.txt check, safe replacement,
//! and the six-hourly check before a start.
use super::process::{self, RunInfo};
use super::style::{glyphs, MaintenanceUi};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::Read as _;
use std::path::Path;
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::process::Command;

pub fn newer(a: &str, b: &str) -> bool {
    let parse = |value: &str| {
        let value = value.trim_start_matches('v');
        let mut parts = [0i64; 3];
        for (index, part) in value.split(['.', '-']).take(3).enumerate() {
            let digits: String = part.chars().take_while(|ch| ch.is_ascii_digit()).collect();
            parts[index] = digits.parse().unwrap_or(0);
        }
        parts
    };
    let (x, y) = (parse(a), parse(b));
    for index in 0..3 {
        if x[index] != y[index] {
            return x[index] > y[index];
        }
    }
    let beta = |v: &str| v.split_once("-beta.")?.1.parse::<u64>().ok();
    match (beta(a), beta(b)) {
        (Some(next), Some(current)) => next > current,
        _ => !a.contains('-') && b.contains('-'),
    }
}

#[allow(deprecated)] // ring is the required TLS provider for Quanta.
fn ensure_tls() {
    static ONCE: OnceLock<()> = OnceLock::new();
    ONCE.get_or_init(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

fn repo() -> String {
    crate::config::var("QUANTA_REPO").unwrap_or_else(|| "real-kijmoshi/quanta".into())
}

fn client(timeout: Duration) -> Result<reqwest::Client, String> {
    ensure_tls();
    reqwest::Client::builder()
        .timeout(timeout)
        .user_agent("quanta-cli")
        .build()
        .map_err(|error| error.to_string())
}

pub async fn latest_version(timeout: Duration) -> Result<String, String> {
    if let Some(override_version) = crate::config::var("QUANTA_UPDATE_LATEST") {
        return Ok(override_version.trim().trim_start_matches('v').to_string());
    }
    let repo = repo();
    let api_client = client(timeout)?;
    let api = api_client
        .get(format!("https://api.github.com/repos/{repo}/releases/latest"))
        .header("accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let status = api.status();
    if status.is_success() {
        let body: Value = api.json().await.map_err(|error| error.to_string())?;
        if let Some(tag) = body.get("tag_name").and_then(Value::as_str) {
            return Ok(tag.trim_start_matches('v').to_string());
        }
    }
    // The API is rate limited; the release page redirect carries the tag too.
    let page_client = reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("quanta-cli")
        .build()
        .map_err(|error| error.to_string())?;
    let page = page_client
        .get(format!("https://github.com/{repo}/releases/latest"))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let location = page.headers().get("location").and_then(|value| value.to_str().ok()).unwrap_or("");
    if let Some(tag) = location.rsplit("/tag/").next().filter(|_| location.contains("/tag/")) {
        let tag = tag.trim_start_matches('v');
        if !tag.is_empty() && !tag.contains('/') {
            return Ok(tag.to_string());
        }
    }
    Err(format!("could not find the latest release (HTTP {})", status.as_u16()))
}

pub fn archive_for_this_platform() -> Result<(String, bool), String> {
    let target = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => "x86_64-pc-windows-msvc",
        ("macos", "x86_64") => "x86_64-apple-darwin",
        ("macos", "aarch64") => "aarch64-apple-darwin",
        ("linux", "x86_64") => "x86_64-unknown-linux-musl",
        ("linux", "aarch64") => "aarch64-unknown-linux-musl",
        (os, arch) => return Err(format!("No Quanta build for {os}/{arch}.")),
    };
    let windows = std::env::consts::OS == "windows";
    let extension = if windows { "zip" } else { "tar.gz" };
    Ok((format!("quanta-{target}.{extension}"), windows))
}

fn release_base(latest: &str) -> String {
    if let Some(base) = crate::config::var("QUANTA_BASE_URL") {
        return base.trim_end_matches('/').trim_start_matches("file://").to_string();
    }
    format!("https://github.com/{}/releases/download/v{}", repo(), latest.trim_start_matches('v'))
}

async fn fetch_release_file(base: &str, name: &str, timeout: Duration) -> Result<Vec<u8>, String> {
    let url = format!("{}/{}", base.trim_end_matches('/'), name);
    if base.starts_with("http://") || base.starts_with("https://") {
        let http = client(timeout)?;
        let response = http.get(&url).send().await.map_err(|error| format!("could not download {url}: {error}"))?;
        let status = response.status();
        if !status.is_success() {
            return Err(format!("could not download {url} (HTTP {})", status.as_u16()));
        }
        let bytes = response.bytes().await.map_err(|error| format!("could not download {url}: {error}"))?;
        return Ok(bytes.to_vec());
    }
    std::fs::read(format!("{base}/{name}")).map_err(|error| format!("could not read {url}: {error}"))
}

fn expected_checksum(sums: &str, filename: &str) -> Option<String> {
    for line in sums.lines() {
        let mut parts = line.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next()?;
        let name = name.trim_start_matches('*');
        if name == filename || name.ends_with(&format!("/{filename}")) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn extract_binary(archive: &[u8], archive_name: &str) -> Result<Vec<u8>, String> {
    let wanted = if archive_name.ends_with(".zip") { "quanta.exe" } else { "quanta" };
    if archive_name.ends_with(".zip") {
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(archive))
            .map_err(|error| format!("could not unpack the release: {error}"))?;
        for index in 0..zip.len() {
            let mut file = zip.by_index(index).map_err(|error| format!("could not unpack the release: {error}"))?;
            let name = file
                .name()
                .map_err(|error| format!("could not unpack the release: {error}"))?
                .into_owned();
            let file_name = Path::new(&name).file_name().and_then(|name| name.to_str()).unwrap_or("");
            if file_name == wanted || file_name == "quanta" || file_name == "quanta.exe" {
                let mut bytes = Vec::new();
                file.read_to_end(&mut bytes).map_err(|error| format!("could not unpack the release: {error}"))?;
                return Ok(bytes);
            }
        }
        return Err("the release archive did not contain the quanta program".into());
    }
    let decoder = flate2::read::GzDecoder::new(archive);
    let mut tar = tar::Archive::new(decoder);
    let entries = tar.entries().map_err(|error| format!("could not unpack the release: {error}"))?;
    for entry in entries {
        let mut entry = entry.map_err(|error| format!("could not unpack the release: {error}"))?;
        let path = entry.path().map_err(|error| format!("could not unpack the release: {error}"))?;
        let file_name = path.file_name().and_then(|name| name.to_str()).unwrap_or("");
        if file_name == wanted || file_name == "quanta" || file_name == "quanta.exe" {
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes).map_err(|error| format!("could not unpack the release: {error}"))?;
            return Ok(bytes);
        }
    }
    Err("the release archive did not contain the quanta program".into())
}

pub fn install_binary(bytes: &[u8], exe: &Path) -> Result<(), String> {
    let parent = exe.parent().ok_or_else(|| "could not find the install folder".to_string())?;
    let name = exe.file_name().and_then(|name| name.to_str()).ok_or_else(|| "could not find the program name".to_string())?;
    let temp = parent.join(format!(".{name}.new-{}", std::process::id()));
    std::fs::write(&temp, bytes).map_err(|error| format!("could not write the new Quanta: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o755))
            .map_err(|error| format!("could not make the new Quanta executable: {error}"))?;
    }
    #[cfg(windows)]
    {
        let old = parent.join(format!("{name}.old"));
        let _ = std::fs::remove_file(&old);
        if let Err(error) = std::fs::rename(exe, &old) {
            let _ = std::fs::remove_file(&temp);
            return Err(format!("could not replace the running program: {error}"));
        }
        if let Err(error) = std::fs::rename(&temp, exe) {
            let _ = std::fs::rename(&old, exe);
            let _ = std::fs::remove_file(&temp);
            return Err(format!("could not install the new Quanta: {error}"));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        if let Err(error) = std::fs::rename(&temp, exe) {
            let _ = std::fs::remove_file(&temp);
            return Err(format!("could not install the new Quanta: {error}"));
        }
        Ok(())
    }
}

async fn executable_version(exe: &Path) -> Option<String> {
    let mut command = Command::new(exe);
    command
        .arg("--version")
        .env("QUANTA_SKIP_UPDATE", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    process::hide_window_tokio(&mut command);
    let output = tokio::time::timeout(Duration::from_secs(5), command.output()).await.ok()?.ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() { None } else { Some(text) }
}

pub fn in_source_checkout(exe: &Path) -> bool {
    let mut dir = exe.parent();
    for _ in 0..6 {
        let Some(current) = dir else { break };
        if current.join("Cargo.toml").is_file() && current.join(".git").exists() {
            return true;
        }
        dir = current.parent();
    }
    false
}

async fn restart_workspace(exe: &Path, home: &Path, info: &RunInfo) -> Result<(), String> {
    let mut command = Command::new(exe);
    command.arg(format!("--{}", info.mode));
    command.arg("--no-open");
    command.arg("--port").arg(info.port.to_string());
    if let Some(data) = &info.data {
        command.arg("--data").arg(data);
    }
    command.current_dir(std::env::temp_dir());
    command.env("QUANTA_HOME", home);
    command.env("QUANTA_SKIP_UPDATE", "1");
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    process::hide_window_tokio(&mut command);
    let output = command.output().await.map_err(|error| error.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        let code = output.status.code().unwrap_or(1);
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(format!("{} exited with code {code}\n{stderr}", exe.display()).trim().to_string())
    }
}

fn quote_error(error: &str) -> String {
    error.trim().to_string()
}

pub async fn run_update(check: bool, force: bool, home: &Path, data: &Path, run_file: &Path) -> i32 {
    let ui = MaintenanceUi::new("Update");
    let latest = match ui.step("Check latest release", async { latest_version(Duration::from_secs(10)).await }).await {
        Ok(latest) => latest,
        Err(error) => {
            eprintln!("quanta: update check failed: {}", quote_error(&error));
            return 1;
        }
    };
    let current = crate::VERSION;
    let available = newer(&latest, current);
    if !available && !force {
        ui.note(&format!("Quanta {current} is up to date.\n"));
        return 0;
    }
    let note = if available {
        format!("Quanta {latest} is available (you have {current}).")
    } else {
        format!("Reinstalling Quanta {latest}.")
    };
    ui.note(&note);
    ui.note(&format!("Version   {current} {} {latest}", glyphs().arrow));
    ui.note(&format!("Boards    {} (kept)", data.display()));
    if check {
        ui.note("Install it with: quanta update\n");
        return 0;
    }
    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(error) => {
            eprintln!("quanta: update failed: {error}");
            return 1;
        }
    };
    if in_source_checkout(&exe) {
        ui.note("This is a source checkout. Update it with:  git pull && cargo build --release\n");
        return 0;
    }
    let was = process::running(run_file).await;
    let result = async {
        let (archive_name, _) = archive_for_this_platform()?;
        let base = release_base(&latest);
        let (bytes, sums) = ui
            .step("Download release", async {
                let bytes = fetch_release_file(&base, &archive_name, Duration::from_secs(300)).await?;
                let sums = fetch_release_file(&base, "SHA256SUMS.txt", Duration::from_secs(30)).await?;
                let sums = String::from_utf8(sums).map_err(|_| "SHA256SUMS.txt is not valid text".to_string())?;
                Ok((bytes, sums))
            })
            .await?;
        let bytes = ui
            .step("Verify checksum", async {
                let expected = expected_checksum(&sums, &archive_name)
                    .ok_or_else(|| format!("could not verify the release (no checksum for {archive_name})"))?;
                let actual = hex::encode(Sha256::digest(&bytes));
                if !actual.eq_ignore_ascii_case(&expected) {
                    return Err("checksum mismatch; refusing to install.".to_string());
                }
                Ok(bytes)
            })
            .await?;
        let binary = ui
            .step("Unpack release", async { extract_binary(&bytes, &archive_name) })
            .await?;
        if let Some(info) = &was {
            ui.step("Stop running workspace", async { process::stop_workspace(info, run_file).await }).await?;
        }
        ui.step("Install release", async { install_binary(&binary, &exe) }).await?;
        ui.step("Verify installed version", async {
            let actual = executable_version(&exe).await.unwrap_or_default();
            if actual != latest {
                return Err(format!("expected {latest}, found {actual}"));
            }
            Ok(())
        })
        .await?;
        if let Some(info) = &was {
            ui.step(&format!("Restart workspace ({})", info.mode), restart_workspace(&exe, home, info)).await?;
        }
        Ok::<(), String>(())
    }
    .await;
    match result {
        Ok(()) => {
            ui.note(&format!("Updated to Quanta {latest}. Your boards were not touched."));
            if let Some(info) = &was {
                ui.note(&format!("Workspace ready at http://localhost:{}\n", info.port));
            } else {
                ui.note("Start your workspace: quanta\n");
            }
            0
        }
        Err(error) => {
            if let Some(info) = &was {
                ui.note(&format!("Start the installed version again with: quanta --{}", info.mode));
            }
            eprintln!("quanta: update failed: {}", quote_error(&error));
            1
        }
    }
}

pub enum AutoUpdate {
    Continue,
    Ran(i32),
}

/// Before starting, install a newer release if there is one. Skipped while a
/// workspace is already running, so nobody is disconnected; cached for 6 hours.
pub async fn auto_update(home: &Path, run_file: &Path, cache_file: &Path, auto_update_enabled: bool, checkout: bool, args: &[std::ffi::OsString]) -> AutoUpdate {
    if crate::config::var("QUANTA_SKIP_UPDATE").is_some() || !auto_update_enabled || checkout {
        return AutoUpdate::Continue;
    }
    if process::running(run_file).await.is_some() {
        return AutoUpdate::Continue;
    }
    let now = crate::now_ms();
    let mut cached_latest: Option<String> = None;
    if let Some(value) = process::read_json(cache_file) {
        let at = value.get("at").and_then(Value::as_i64).unwrap_or(0);
        let latest = value.get("latest").and_then(Value::as_str).unwrap_or("");
        if !latest.is_empty() && now - at <= 6 * 3600 * 1000 {
            cached_latest = Some(latest.to_string());
        }
    }
    let latest = match cached_latest {
        Some(latest) => latest,
        None => match tokio::time::timeout(Duration::from_secs(3), latest_version(Duration::from_secs(3))).await {
            Ok(Ok(latest)) => {
                let _ = process::ensure_home(home);
                let _ = process::write_json(cache_file, &json!({ "at": now, "latest": latest }));
                latest
            }
            _ => return AutoUpdate::Continue,
        },
    };
    if !newer(&latest, crate::VERSION) {
        return AutoUpdate::Continue;
    }
    println!(
        "Updating Quanta {} {} {latest} (turn this off with: quanta config autoupdate off)",
        crate::VERSION,
        glyphs().arrow
    );
    let Ok(exe) = std::env::current_exe() else { return AutoUpdate::Continue };
    let mut update = Command::new(&exe);
    update.arg("update").current_dir(std::env::temp_dir());
    let update_status = update.status().await;
    match update_status {
        Ok(status) if status.success() => {}
        _ => {
            eprintln!("quanta: the update failed; starting the installed version.");
            return AutoUpdate::Continue;
        }
    }
    let mut rerun = Command::new(&exe);
    rerun.args(args).env("QUANTA_SKIP_UPDATE", "1");
    match rerun.status().await {
        Ok(status) => AutoUpdate::Ran(status.code().unwrap_or(1)),
        Err(error) => {
            eprintln!("quanta: {error}");
            AutoUpdate::Continue
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_comparison_matches_014() {
        assert!(newer("1.0.0-beta.10", "1.0.0-beta.2"));
        assert!(!newer("1.0.0-beta.1", "1.0.0-beta.2"));
        assert!(newer("1.0.0", "1.0.0-beta.1"));
        assert!(!newer("1.0.0-beta.1", "1.0.0"));
        assert!(newer("0.14.0", "0.13.9"));
        assert!(newer("v1.0.0", "0.99.0"));
        assert!(!newer("1.0.0-rc1", "1.0.0"));
        assert!(!newer("0.0.1", "1.0.0"));
        assert!(!newer("1.0.0", "1.0.0"));
    }

    #[test]
    fn checksum_lookup_reads_sha256sums() {
        let sums = "abcdef  quanta-x86_64-unknown-linux-musl.tar.gz\n1234 *install.sh\n";
        assert_eq!(expected_checksum(sums, "quanta-x86_64-unknown-linux-musl.tar.gz").as_deref(), Some("abcdef"));
        assert_eq!(expected_checksum(sums, "install.sh").as_deref(), Some("1234"));
        assert_eq!(expected_checksum(sums, "missing.tar.gz"), None);
    }

    #[test]
    fn extracts_and_installs_a_release_binary() {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        {
            let mut builder = tar::Builder::new(&mut encoder);
            let data = b"#!/bin/sh\necho 9.9.9\n";
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder.append_data(&mut header, "quanta", &data[..]).expect("tar entry");
            builder.finish().expect("tar finish");
        }
        let archive = encoder.finish().expect("gzip finish");
        let binary = extract_binary(&archive, "quanta-x86_64-unknown-linux-musl.tar.gz").expect("binary");
        assert!(String::from_utf8_lossy(&binary).contains("9.9.9"));

        let dir = tempfile::tempdir().expect("temp dir");
        #[cfg(windows)]
        let exe = dir.path().join("quanta.exe");
        #[cfg(not(windows))]
        let exe = dir.path().join("quanta");
        std::fs::write(&exe, b"old").expect("old exe");
        install_binary(&binary, &exe).expect("replace exe");
        assert_eq!(std::fs::read(&exe).expect("new exe"), binary);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&exe).expect("metadata").permissions().mode();
            assert_eq!(mode & 0o111, 0o111);
        }
    }

    #[test]
    fn checkout_detection_needs_git_and_cargo() {
        let dir = tempfile::tempdir().expect("temp dir");
        let nested = dir.path().join("target").join("debug");
        std::fs::create_dir_all(&nested).expect("nested");
        let exe = nested.join("quanta");
        assert!(!in_source_checkout(&exe));
        std::fs::write(dir.path().join("Cargo.toml"), "[package]\nname=\"quanta\"\n").expect("cargo");
        assert!(!in_source_checkout(&exe));
        std::fs::write(dir.path().join(".git"), "gitdir: elsewhere\n").expect("git");
        assert!(in_source_checkout(&exe));
    }
}
