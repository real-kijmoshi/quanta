//! Opening the workspace: in its own app window when a Chromium browser exists.
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn launch(program: &Path, args: &[String], app: bool) {
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    #[cfg(unix)]
    if app {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(not(unix))]
    let _ = app;
    let _ = command.spawn();
}

#[cfg(windows)]
fn find_browser() -> Option<PathBuf> {
    let roots = ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"]
        .into_iter()
        .filter_map(|name| std::env::var_os(name).map(PathBuf::from))
        .collect::<Vec<_>>();
    let relatives = [
        "Microsoft/Edge/Application/msedge.exe",
        "Google/Chrome/Application/chrome.exe",
        "Chromium/Application/chrome.exe",
        "BraveSoftware/Brave-Browser/Application/brave.exe",
    ];
    for relative in relatives {
        for root in &roots {
            let candidate = root.join(relative);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn find_browser() -> Option<PathBuf> {
    let mut roots = vec![PathBuf::from("/Applications")];
    if let Some(home) = std::env::var_os("HOME") {
        roots.push(PathBuf::from(home).join("Applications"));
    }
    let relatives = [
        "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "Google Chrome.app/Contents/MacOS/Google Chrome",
        "Chromium.app/Contents/MacOS/Chromium",
        "Brave Browser.app/Contents/MacOS/Brave Browser",
    ];
    for relative in relatives {
        for root in &roots {
            let candidate = root.join(relative);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(all(unix, not(target_os = "macos")))]
fn find_in_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(all(unix, not(target_os = "macos")))]
fn find_browser() -> Option<PathBuf> {
    for name in [
        "microsoft-edge",
        "microsoft-edge-stable",
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
        "brave-browser",
        "brave",
    ] {
        if let Some(found) = find_in_path(name) {
            return Some(found);
        }
    }
    None
}

#[cfg(not(any(windows, unix)))]
fn find_browser() -> Option<PathBuf> {
    None
}

pub fn open_browser(url: &str) {
    if let Some(browser) = find_browser() {
        launch(&browser, &[format!("--app={url}")], true);
        return;
    }
    #[cfg(windows)]
    launch(
        Path::new("cmd"),
        &["/C".to_string(), "start".to_string(), String::new(), url.to_string()],
        false,
    );
    #[cfg(target_os = "macos")]
    launch(Path::new("open"), &[url.to_string()], false);
    #[cfg(all(unix, not(target_os = "macos")))]
    launch(Path::new("xdg-open"), &[url.to_string()], false);
    #[cfg(not(any(windows, unix)))]
    let _ = url;
}
