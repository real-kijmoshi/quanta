//! CLI behaviour that does not need the Rust HTTP server implementation.
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

fn binary() -> &'static str {
    env!("CARGO_BIN_EXE_quanta")
}

struct TempHome {
    dir: PathBuf,
}

impl TempHome {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "quanta-cli-test-{name}-{}-{}",
            std::process::id(),
            hex::encode(quanta::random_bytes::<4>())
        ));
        fs::create_dir_all(&dir).expect("temp home");
        Self { dir }
    }
    fn path(&self) -> &Path {
        &self.dir
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn run(home: &TempHome, args: &[&str], extra_env: &[(&str, &str)]) -> Output {
    let mut command = Command::new(binary());
    command
        .args(args)
        .env("QUANTA_HOME", home.path())
        .env("QUANTA_SKIP_UPDATE", "1")
        .env("NO_COLOR", "1");
    for key in ["QUANTA_UPDATE_LATEST", "QUANTA_DATA", "PORT", "HOST"] {
        command.env_remove(key);
    }
    for (key, value) in extra_env {
        command.env(key, value);
    }
    command.output().expect("quanta runs")
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

#[test]
fn version_help_and_usage_errors() {
    let home = TempHome::new("usage");
    let version = run(&home, &["--version"], &[]);
    assert!(version.status.success());
    assert_eq!(text(&version.stdout).trim(), "1.0.0");
    assert_eq!(text(&run(&home, &["-v"], &[]).stdout).trim(), "1.0.0");

    let help = text(&run(&home, &["--help"], &[]).stdout);
    assert!(help.contains("Usage: quanta"));
    assert!(help.contains("Examples:"));
    assert!(help.contains("Exit codes:"));
    assert!(help.contains("-v, --version"));
    assert!(help.contains("quanta -p 5000 -d ./boards"));
    assert!(help.contains("setup                         Interactive server setup"));
    assert!(help.contains("Open the dashboard without starting anything"));
    let ui = run(&home, &["ui"], &[]);
    assert_eq!(ui.status.code(), Some(1));
    assert!(text(&ui.stderr).contains("needs an interactive terminal"));
    assert!(text(&run(&home, &["setup", "--help"], &[]).stdout).contains("Usage: quanta setup"));
    assert!(text(&run(&home, &["--no-ui", "setup", "--help"], &[]).stdout).contains("Usage: quanta setup"));
    assert!(text(&run(&home, &["status", "--help"], &[]).stdout).contains("Usage: quanta status"));
    assert!(text(&run(&home, &["uninstall", "--help"], &[]).stdout).contains("--dry-run"));

    let unknown = run(&home, &["nonsense"], &[]);
    assert_eq!(unknown.status.code(), Some(2));
    assert!(text(&unknown.stderr).contains("unknown command"));

    let invalid = run(&home, &["start", "--port", "99999"], &[]);
    assert_eq!(invalid.status.code(), Some(2));
    assert!(text(&invalid.stderr).contains("invalid port"));

    for option in ["--port", "--data"] {
        let missing = run(&home, &[option], &[]);
        assert_eq!(missing.status.code(), Some(2));
        assert!(text(&missing.stderr).contains(&format!("quanta: {option} needs a value")));
    }

    let typo = run(&home, &["--prot"], &[]);
    assert_eq!(typo.status.code(), Some(2));
    assert!(text(&typo.stderr).contains("unknown option --prot. Did you mean --port?"));
}

#[test]
fn config_round_trips_and_keeps_unknown_keys() {
    let home = TempHome::new("config");
    let initial = text(&run(&home, &["config"], &[]).stdout);
    assert!(initial.contains("\"mode\": \"local\""));
    assert!(initial.contains("\"autoUpdate\": true"));
    assert!(initial.contains("config.json"));

    fs::write(home.path().join("config.json"), "{\"mode\":\"local\",\"open\":true,\"autoUpdate\":true,\"custom\":42}")
        .expect("write config");
    let saved = run(&home, &["config", "autoupdate", "off"], &[]);
    assert!(saved.status.success());
    assert!(text(&saved.stdout).contains("autoupdate = off"));
    let raw = fs::read_to_string(home.path().join("config.json")).expect("read config");
    assert!(raw.contains("\"custom\": 42"));
    assert!(raw.contains("\"autoUpdate\": false"));

    assert!(run(&home, &["config", "mode", "share"], &[]).status.success());
    assert!(text(&run(&home, &["config"], &[]).stdout).contains("\"mode\": \"share\""));
    assert_eq!(run(&home, &["config", "autoupdate", "maybe"], &[]).status.code(), Some(2));
    assert_eq!(run(&home, &["config", "mode", "sideways"], &[]).status.code(), Some(2));
    let port = run(&home, &["config", "port", "5000"], &[]);
    assert!(port.status.success());
    assert!(text(&port.stdout).contains("port = 5000"));
    assert!(text(&run(&home, &["config"], &[]).stdout).contains("\"port\": 5000"));
}

#[test]
fn logs_show_the_last_lines() {
    let home = TempHome::new("logs");
    let (empty, _) = (run(&home, &["logs"], &[]), ());
    assert!(empty.status.success());
    assert!(text(&empty.stdout).contains("No log yet."));
    let logs_dir = home.path().join("logs");
    fs::create_dir_all(&logs_dir).expect("logs dir");
    let content = (1..=65).map(|n| format!("line {n}")).collect::<Vec<_>>().join("\n");
    fs::write(logs_dir.join("quanta.log"), content).expect("log");
    let output = run(&home, &["logs"], &[]);
    assert!(output.status.success());
    let stdout = text(&output.stdout);
    assert!(!stdout.contains("line 5\n"));
    assert!(stdout.starts_with("line 6\n"));
    assert!(stdout.trim_end().ends_with("line 65"));
}

#[test]
fn update_check_and_checkout_guard() {
    let home = TempHome::new("update");
    let up_to_date = run(&home, &["update", "--check"], &[("QUANTA_UPDATE_LATEST", "0.0.1")]);
    assert!(up_to_date.status.success());
    assert!(text(&up_to_date.stdout).contains("is up to date"));

    let available = run(&home, &["update", "--check"], &[("QUANTA_UPDATE_LATEST", "99.0.0")]);
    assert!(text(&available.stdout).contains("Quanta 99.0.0 is available"));
    let out = text(&available.stdout);
    assert!(!out.contains('\u{1b}'));
    assert_eq!(out.matches("Check latest release").count(), 1);

    // The test binary lives under target/debug inside a checkout, so update refuses to replace it.
    let checkout = run(&home, &["update"], &[("QUANTA_UPDATE_LATEST", "99.0.0")]);
    assert!(text(&checkout.stdout).contains("source checkout"));
}

#[test]
fn status_open_restart_and_backup_usage() {
    let home = TempHome::new("not-running");
    for args in [vec!["status"], vec!["--port", "0", "status"], vec!["restart"], vec!["--port", "0", "open"]] {
        let output = run(&home, &args, &[]);
        assert_eq!(output.status.code(), Some(3), "{args:?}");
        assert!(text(&output.stdout).contains("not running"));
    }
    let verify = run(&home, &["backup", "--verify"], &[]);
    assert_eq!(verify.status.code(), Some(2));
    assert!(text(&verify.stderr).contains("usage: quanta backup --verify"));
    let reset = run(&home, &["reset-password"], &[]);
    assert_eq!(reset.status.code(), Some(2));
    assert!(text(&reset.stderr).contains("usage: quanta reset-password"));
    let stop = run(&home, &["stop"], &[]);
    assert!(stop.status.success());
    assert!(text(&stop.stdout).contains("Quanta is not running."));
    if cfg!(not(target_os = "linux")) {
        let setup = run(&home, &["setup"], &[]);
        assert_eq!(setup.status.code(), Some(1));
        assert!(text(&setup.stderr).contains("Linux server"));
    }
}

#[test]
fn doctor_lists_checks() {
    let home = TempHome::new("doctor");
    let doctor = run(&home, &["doctor"], &[]);
    assert!(doctor.status.success());
    let out = text(&doctor.stdout);
    assert!(out.contains("Quanta      1.0.0"));
    assert!(out.contains("Node.js"));
    assert!(out.contains("Data"));
    assert!(out.contains("cloudflared"));
}

#[test]
fn uninstall_preview_confirmation_and_removal_preserve_data() {
    let home = TempHome::new("uninstall");
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).expect("bin");
    let exe_name = if cfg!(windows) { "quanta.exe" } else { "quanta" };
    let exe = bin.join(exe_name);
    fs::copy(binary(), &exe).expect("copy binary");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).expect("chmod");
    }
    let data = home.path().join("data");
    fs::create_dir_all(&data).expect("data");
    fs::write(data.join("board.json"), "{\"keep\":true}").expect("board");
    fs::write(home.path().join("config.json"), "{\"autoUpdate\":false}").expect("config");
    fs::write(home.path().join("backups.txt"), "keep").expect("backups");

    // The old Node version goes; a folder that only happens to share the name stays.
    let old_node = home.path().join("app").join("bin");
    fs::create_dir_all(&old_node).expect("old app");
    fs::write(old_node.join("quanta.mjs"), "").expect("old cli");
    let mine = home.path().join("app.old");
    fs::create_dir_all(&mine).expect("own folder");
    fs::write(mine.join("thesis.txt"), "keep").expect("own file");

    let run_copied = |args: &[&str]| {
        let mut command = Command::new(&exe);
        command
            .args(args)
            .env("QUANTA_HOME", home.path())
            .env("QUANTA_SKIP_UPDATE", "1")
            .env("NO_COLOR", "1")
            .env("HOME", home.path())
            .env("USERPROFILE", home.path())
            .env("APPDATA", home.path().join("appdata"))
            .env("PATH", home.path())
            .env_remove("QUANTA_BIN");
        command.output().expect("run copied quanta")
    };

    let preview = run_copied(&["uninstall", "--dry-run"]);
    assert!(preview.status.success());
    let out = text(&preview.stdout);
    assert!(out.contains("Preview only. Nothing was removed."));
    assert!(out.matches("Preview only. Nothing was removed.").count() == 1);
    assert!(out.contains("quanta  Uninstall"));
    assert!(out.contains("(older Quanta)") && !out.contains("app.old"));
    assert!(!out.contains('\u{1b}'));
    assert!(exe.exists());

    let no_yes = run_copied(&["uninstall"]);
    assert_eq!(no_yes.status.code(), Some(1));
    assert!(text(&no_yes.stderr).contains("--yes"));
    assert!(exe.exists());

    let extra = run_copied(&["uninstall", "--yes", "unexpected"]);
    assert_eq!(extra.status.code(), Some(2));
    assert!(text(&extra.stderr).contains("unknown uninstall argument"));

    let removed = run_copied(&["uninstall", "--yes"]);
    assert!(removed.status.success(), "{}", text(&removed.stderr));
    assert!(text(&removed.stdout).contains("Quanta uninstalled"));
    assert!(!exe.exists());
    assert!(!home.path().join("app").exists());
    assert_eq!(fs::read_to_string(mine.join("thesis.txt")).expect("own file"), "keep");
    assert_eq!(fs::read_to_string(data.join("board.json")).expect("board"), "{\"keep\":true}");
    assert_eq!(fs::read_to_string(home.path().join("config.json")).expect("config"), "{\"autoUpdate\":false}");
    assert_eq!(fs::read_to_string(home.path().join("backups.txt")).expect("backups"), "keep");
}

#[test]
fn background_start_status_and_stop() {
    let home = TempHome::new("background");
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port();
    drop(listener);
    let data = home.path().join("data");
    let started = run(
        &home,
        &["--no-open", "--port", &port.to_string(), "--data", data.to_str().expect("data")],
        &[],
    );
    assert!(started.status.success(), "{}", text(&started.stderr));
    assert!(text(&started.stdout).contains("Quanta is running (local"));
    let status = run(&home, &["status"], &[]);
    assert!(status.status.success());
    assert!(text(&status.stdout).contains(&format!("localhost:{port}")));
    let stopped = run(&home, &["stop"], &[]);
    assert!(stopped.status.success());
    assert!(text(&stopped.stdout).contains("Stopped Quanta"));
}

/// The dashboard in a real pseudo-terminal: it starts the workspace, answers keys,
/// gives the terminal back and leaves the workspace running until it is stopped.
#[cfg(target_os = "linux")]
#[test]
fn dashboard_starts_stops_and_restores_the_terminal() {
    use std::io::{Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::process::CommandExt;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    let home = TempHome::new("dashboard");
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port().to_string();
    drop(listener);

    let (mut main, mut other) = (0, 0);
    let size = libc::winsize { ws_row: 40, ws_col: 100, ws_xpixel: 0, ws_ypixel: 0 };
    let opened = unsafe { libc::openpty(&mut main, &mut other, std::ptr::null_mut(), std::ptr::null_mut(), &size) };
    assert_eq!(opened, 0);
    let (main, other) = unsafe { (OwnedFd::from_raw_fd(main), OwnedFd::from_raw_fd(other)) };
    let modes = |fd: &OwnedFd| unsafe {
        let mut modes: libc::termios = std::mem::zeroed();
        assert_eq!(libc::tcgetattr(fd.as_raw_fd(), &mut modes), 0);
        modes.c_lflag
    };
    let before = modes(&other);

    let mut command = Command::new(binary());
    command
        .args(["--no-open", "--port", &port])
        .env("QUANTA_HOME", home.path())
        .env("QUANTA_SKIP_UPDATE", "1")
        .env("NO_COLOR", "1")
        .env("TERM", "xterm-256color")
        .stdin(other.try_clone().expect("stdin"))
        .stdout(other.try_clone().expect("stdout"))
        .stderr(other.try_clone().expect("stderr"));
    for key in ["QUANTA_DATA", "PORT", "HOST", "CI", "QUANTA_NO_UI"] {
        command.env_remove(key);
    }
    unsafe {
        command.pre_exec(|| {
            libc::setsid();
            libc::ioctl(0, libc::TIOCSCTTY, 0);
            Ok(())
        });
    }
    let mut child = command.spawn().expect("dashboard");
    let screen = Arc::new(Mutex::new(String::new()));
    let mut reader = fs::File::from(main.try_clone().expect("reader"));
    let copy = screen.clone();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        while let Ok(count) = reader.read(&mut buffer) {
            if count == 0 {
                break;
            }
            copy.lock().expect("screen").push_str(&String::from_utf8_lossy(&buffer[..count]));
        }
    });
    let mut keys = fs::File::from(main.try_clone().expect("keys"));
    let wait = |what: &str| {
        let deadline = Instant::now() + Duration::from_secs(40);
        loop {
            let mut seen = screen.lock().expect("screen");
            if seen.contains(what) {
                seen.clear();
                return;
            }
            assert!(Instant::now() < deadline, "no {what:?} in {seen}");
            drop(seen);
            std::thread::sleep(Duration::from_millis(50));
        }
    };

    wait("Running on this computer");
    assert_ne!(modes(&other), before, "keys arrive one by one");
    assert!(text(&run(&home, &["status"], &[]).stdout).contains(&format!("localhost:{port}")));
    keys.write_all(b"d").expect("doctor");
    wait("press any key to go back");
    keys.write_all(b" l").expect("logs");
    wait("following");
    keys.write_all(b"q").expect("back");
    wait("Stop");
    keys.write_all(b"s").expect("stop");
    wait("Stopped. Your boards are saved");
    assert_eq!(run(&home, &["status"], &[]).status.code(), Some(3));
    keys.write_all(b"q").expect("quit");
    wait("Quanta is stopped.");
    assert!(child.wait().expect("exit").success());
    assert_eq!(modes(&other), before, "the terminal is as it was");
}
