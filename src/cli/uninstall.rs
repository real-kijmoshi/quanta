//! `quanta uninstall`: remove the program and its launchers, keep user data.
use super::error::CliError;
use super::process;
use super::style::MaintenanceUi;
use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::process::Stdio;

#[cfg(unix)]
fn resolve_lexical(base: &Path, path: &Path) -> PathBuf {
    let joined = if path.is_absolute() { path.to_path_buf() } else { base.join(path) };
    let mut out = PathBuf::new();
    for component in joined.components() {
        use std::path::Component;
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(unix)]
fn same_file(a: &Path, b: &Path) -> bool {
    let a = resolve_lexical(&std::env::current_dir().unwrap_or_default(), a);
    let b = resolve_lexical(&std::env::current_dir().unwrap_or_default(), b);
    a == b
}

#[cfg(windows)]
fn owns_windows_shim(path: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else { return false };
    text.replace('\r', "").trim() == "@echo off\nnode \"%~dp0..\\app\\bin\\quanta.mjs\" %*"
}

#[cfg(unix)]
fn owned_symlink(path: &Path, exe: &Path, home: &Path) -> bool {
    let Ok(metadata) = std::fs::symlink_metadata(path) else { return false };
    if !metadata.file_type().is_symlink() {
        return false;
    }
    let Ok(target) = std::fs::read_link(path) else { return false };
    let parent = path.parent().unwrap_or(Path::new("."));
    let target = resolve_lexical(parent, &target);
    let old_cli = home.join("app").join("bin").join("quanta.mjs");
    same_file(&target, &old_cli) || same_file(&target, exe) || same_file(&target, &home.join("bin").join("quanta"))
}

#[cfg(unix)]
fn owned_desktop(path: &Path, exe: &Path, home: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else { return false };
    text.contains("X-Quanta=1")
        || text.contains(&exe.to_string_lossy().to_string())
        || text.contains(&home.join("bin").join("quanta").to_string_lossy().to_string())
}

#[cfg(windows)]
fn windows_start_menu() -> Option<PathBuf> {
    if let Some(appdata) = std::env::var_os("APPDATA") {
        let path = PathBuf::from(appdata)
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join("Quanta.lnk");
        if path.exists() {
            return Some(path);
        }
    }
    None
}

fn launcher_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(bin) = crate::config::var("QUANTA_BIN") {
        dirs.push(PathBuf::from(bin));
    }
    if let Some(user_home) = crate::config::var(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
        dirs.push(PathBuf::from(user_home).join(".local").join("bin"));
    }
    dirs.push(home.join("bin"));
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            let dir = dir.to_string_lossy().trim_matches('"').to_string();
            if !dir.is_empty() {
                dirs.push(PathBuf::from(dir));
            }
        }
    }
    dirs.sort();
    dirs.dedup();
    dirs
}

fn find_launchers(exe: &Path, home: &Path) -> Vec<PathBuf> {
    #[cfg(not(unix))]
    let _ = exe;
    let mut found = Vec::new();
    for dir in launcher_dirs(home) {
        #[cfg(windows)]
        {
            let shim = dir.join("quanta.cmd");
            if owns_windows_shim(&shim) && !found.contains(&shim) {
                found.push(shim);
            }
        }
        #[cfg(unix)]
        {
            let candidate = dir.join("quanta");
            if owned_symlink(&candidate, exe, home) && !found.contains(&candidate) {
                found.push(candidate);
            }
        }
    }
    #[cfg(windows)]
    if let Some(shortcut) = windows_start_menu() {
        found.push(shortcut);
    }
    #[cfg(unix)]
    {
        let user_home = crate::config::var("HOME").map(PathBuf::from).unwrap_or_default();
        let desktop_files = [
            user_home.join(".local").join("share").join("applications").join("quanta.desktop"),
            user_home.join("Desktop").join("quanta.desktop"),
        ];
        for file in desktop_files {
            if file.is_file() && owned_desktop(&file, exe, home) {
                found.push(file);
            }
        }
    }
    found
}

#[cfg(windows)]
fn schedule_delete(path: &Path) {
    use std::os::windows::process::CommandExt;
    let escaped = path.to_string_lossy().replace('\'', "''");
    let script = format!(
        "Start-Sleep -Milliseconds 700; Remove-Item -LiteralPath '{escaped}' -Force -ErrorAction SilentlyContinue"
    );
    let _ = std::process::Command::new("powershell")
        .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(0x0800_0000 | 0x0000_0200)
        .spawn();
}

#[cfg(windows)]
fn remove_user_path_entry(bin: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let escaped = bin.to_string_lossy().replace('\'', "''");
    let script = format!(
        "$bin = '{escaped}'; $p = [Environment]::GetEnvironmentVariable('Path', 'User'); $parts = @($p -split ';' | Where-Object {{ $_.TrimEnd('\\') -ine $bin.TrimEnd('\\') }}); [Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')"
    );
    let status = std::process::Command::new("powershell")
        .args(["-NoProfile", "-Command", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(0x0800_0000)
        .status()
        .map_err(|error| error.to_string())?;
    if status.success() { Ok(()) } else { Err("could not update PATH".into()) }
}

/// Program folders left by the old Node version. Anything else called `app` is somebody's own folder.
fn old_app_dirs(home: &Path) -> Vec<PathBuf> {
    ["app", "app.new", "app.old"]
        .iter()
        .map(|name| home.join(name))
        .filter(|dir| dir.join("bin").join("quanta.mjs").is_file())
        .collect()
}

pub async fn run_uninstall(
    yes: bool,
    dry_run: bool,
    extra: &[String],
    home: &Path,
    run_file: &Path,
) -> Result<i32, CliError> {
    let ui = MaintenanceUi::new("Uninstall");
    if let Some(argument) = extra.first() {
        return Err(CliError::usage(format!("unknown uninstall argument: {argument}")));
    }
    let exe = std::env::current_exe().map_err(|error| CliError::fail(format!("uninstall failed: {error}")))?;
    if super::update::in_source_checkout(&exe) {
        if !dry_run {
            return Err(CliError::fail(
                "this is a source checkout. Remove its directory yourself; no files were changed.",
            ));
        }
        ui.note("This is a source checkout: uninstall would not remove anything.");
        ui.note("Preview only. Nothing was removed.\n");
        return Ok(0);
    }

    let launchers = find_launchers(&exe, home);
    let old_apps = old_app_dirs(home);
    ui.note(&format!("Remove    {}", exe.display()));
    for dir in &old_apps {
        ui.note(&format!("Remove    {} (older Quanta)", dir.display()));
    }
    for launcher in &launchers {
        ui.note(&format!("Launcher  {}", launcher.display()));
    }
    ui.note(&format!("Keep      {} (boards, settings and backups)", home.display()));
    ui.note("Custom data folders and hosted Docker servers are kept.");
    if dry_run {
        ui.note("Preview only. Nothing was removed.\n");
        return Ok(0);
    }
    if !yes {
        if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
            return Err(CliError::fail(
                "not an interactive terminal. Run quanta uninstall --yes to confirm, or --dry-run to preview.",
            ));
        }
        print!("\n  Uninstall Quanta? [y/N] ");
        let _ = std::io::stdout().flush();
        let mut answer = String::new();
        let _ = std::io::stdin().read_line(&mut answer);
        let answer = answer.trim().to_ascii_lowercase();
        if answer != "y" && answer != "yes" {
            ui.note("Cancelled. Nothing was removed.\n");
            return Ok(0);
        }
    }

    if let Some(info) = process::running(run_file).await {
        ui.step("Stop running workspace", async { process::stop_workspace(&info, run_file).await })
            .await
            .map_err(|error| CliError::fail(format!("uninstall failed: {error}")))?;
    }
    let _ = std::env::set_current_dir(std::env::temp_dir());

    let bin_dir = exe.parent().map(Path::to_path_buf);
    let remove_exe = exe.clone();
    let launchers_clone = launchers.clone();
    let bin_dir_clone = bin_dir.clone();
    ui.step("Remove app and launchers", async move {
        for launcher in &launchers_clone {
            if let Err(error) = std::fs::remove_file(launcher)
                && error.kind() != std::io::ErrorKind::NotFound
            {
                return Err(format!("could not remove {}: {error}", launcher.display()));
            }
        }
        for dir in &old_apps {
            std::fs::remove_dir_all(dir).map_err(|error| format!("could not remove {}: {error}", dir.display()))?;
        }
        #[cfg(windows)]
        {
            if std::fs::remove_file(&remove_exe).is_err() {
                let name = remove_exe.file_name().and_then(|name| name.to_str()).unwrap_or("quanta.exe");
                let old = remove_exe.with_file_name(format!("{name}.old"));
                let _ = std::fs::remove_file(&old);
                std::fs::rename(&remove_exe, &old)
                    .map_err(|error| format!("could not remove {}: {error}", remove_exe.display()))?;
                schedule_delete(&old);
            }
        }
        #[cfg(not(windows))]
        {
            std::fs::remove_file(&remove_exe)
                .map_err(|error| format!("could not remove {}: {error}", remove_exe.display()))?;
        }
        if let Some(bin_dir) = bin_dir_clone.as_ref() {
            let empty = std::fs::read_dir(bin_dir).map(|mut entries| entries.next().is_none()).unwrap_or(false);
            if empty {
                let _ = std::fs::remove_dir(bin_dir);
            }
        }
        Ok::<(), String>(())
    })
    .await
    .map_err(|error| CliError::fail(format!("uninstall failed: {error}")))?;

    #[cfg(windows)]
    if bin_dir.as_deref() == Some(home.join("bin").as_path()) && !home.join("bin").exists() {
        let bin_clone = bin_dir.clone();
        if let Some(bin_clone) = bin_clone {
            let _ = ui
                .step("Remove launcher from user PATH", async move { remove_user_path_entry(&bin_clone) })
                .await;
        }
    }

    ui.note("Quanta uninstalled. Your boards and settings were kept.");
    if cfg!(windows) {
        ui.note("Open a new terminal to refresh PATH.");
    }
    ui.note("Reinstall Quanta anytime to use your boards again.\n");
    Ok(0)
}
