//! The `quanta` command. Port of bin/quanta.mjs and bin/maintenance.mjs.
mod browser;
mod error;
mod help;
mod mcp;
mod process;
mod style;
mod tui;
mod uninstall;
mod update;

use crate::config::DEFAULT_PORT;
use crate::startup;
use error::CliError;
use process::RunInfo;
use serde_json::{json, Map, Value};
use std::ffi::OsString;
use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::process::Stdio;
use std::time::Duration;

fn table_row(label: &str, value: &str) -> String {
    let pad = 14usize.saturating_sub(label.chars().count());
    format!("{label}{}{value}", " ".repeat(pad))
}

#[derive(Default, Clone)]
struct Opts {
    help: bool,
    version: bool,
    open: Option<bool>,
    mode: Option<String>,
    foreground: bool,
    follow: bool,
    ui: Option<bool>,
    check: bool,
    yes: bool,
    dry_run: bool,
    force: bool,
    port: Option<String>,
    data: Option<String>,
}

struct Parsed {
    opts: Opts,
    rest: Vec<String>,
}

fn value_name(name: &str) -> Option<&'static str> {
    match name {
        "-p" | "--port" => Some("port"),
        "-d" | "--data" => Some("data"),
        _ => None,
    }
}

fn looks_like_option(value: &str) -> bool {
    if !value.starts_with('-') {
        return false;
    }
    match value.chars().nth(1) {
        Some(ch) => !ch.is_ascii_digit(),
        None => true,
    }
}

fn distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for i in 1..=a.len() {
        let mut diagonal = row[0];
        row[0] = i;
        for j in 1..=b.len() {
            let above = row[j];
            row[j] = (above + 1).min(row[j - 1] + 1).min(diagonal + usize::from(a[i - 1] != b[j - 1]));
            diagonal = above;
        }
    }
    row[b.len()]
}

fn unknown_option(name: &str) -> CliError {
    let known = [
        "-h", "--help", "-v", "--version", "-o", "--open", "--no-open", "-t", "--tunnel",
        "-s", "--share", "-l", "--local", "--foreground", "--fg", "--no-ui", "--check", "--yes",
        "-y", "--dry-run", "--force", "-p", "--port", "-d", "--data", "--verify",
    ];
    let mut close: Option<(usize, &str)> = None;
    if name.chars().count() > 2 {
        for option in known {
            if !option.starts_with("--") {
                continue;
            }
            let candidate = (distance(name.trim_start_matches('-'), option.trim_start_matches('-')), option);
            if close.is_none_or(|(best, _)| candidate.0 < best) {
                close = Some(candidate);
            }
        }
    }
    match close {
        Some((score, option)) if score <= 2 => {
            CliError::usage(format!("unknown option {name}. Did you mean {option}?"))
        }
        _ => CliError::usage(format!("unknown option {name}. Run \"quanta --help\".")),
    }
}

fn parse_args(argv: &[String]) -> Result<Parsed, CliError> {
    let mut opts = Opts::default();
    let mut rest = Vec::new();
    let mut index = 0usize;
    while index < argv.len() {
        let argument = &argv[index];
        let equals = if argument.starts_with("--") { argument.find('=') } else { None };
        let name = match equals {
            Some(position) => &argument[..position],
            None => argument.as_str(),
        };
        if let Some(long) = value_name(name) {
            let value = if let Some(position) = equals {
                let value = argument[position + 1..].to_string();
                if value.is_empty() {
                    return Err(CliError::usage(format!("--{long} needs a value")));
                }
                value
            } else {
                let next = argv.get(index + 1);
                let Some(next) = next else {
                    return Err(CliError::usage(format!("--{long} needs a value")));
                };
                if next.is_empty() || looks_like_option(next) {
                    return Err(CliError::usage(format!("--{long} needs a value")));
                }
                index += 1;
                next.clone()
            };
            if long == "port" {
                opts.port = Some(value);
            } else {
                opts.data = Some(value);
            }
        } else if argument == "-f" {
            opts.follow = true;
            opts.foreground = true;
        } else if argument == "-h" || argument == "--help" {
            opts.help = true;
        } else if argument == "-v" || argument == "--version" {
            opts.version = true;
        } else if argument == "-o" || argument == "--open" {
            opts.open = Some(true);
        } else if argument == "--no-open" {
            opts.open = Some(false);
        } else if argument == "-t" || argument == "--tunnel" {
            opts.mode = Some("tunnel".into());
        } else if argument == "-s" || argument == "--share" {
            opts.mode = Some("share".into());
        } else if argument == "-l" || argument == "--local" {
            opts.mode = Some("local".into());
        } else if argument == "--foreground" || argument == "--fg" {
            opts.foreground = true;
        } else if argument == "--no-ui" {
            opts.ui = Some(false);
        } else if argument == "--check" {
            opts.check = true;
        } else if argument == "--yes" || argument == "-y" {
            opts.yes = true;
        } else if argument == "--dry-run" {
            opts.dry_run = true;
        } else if argument == "--force" {
            opts.force = true;
        } else if argument == "--verify" {
            rest.push(argument.clone());
        } else if argument.starts_with('-') && argument.len() > 1 {
            return Err(unknown_option(name));
        } else {
            rest.push(argument.clone());
        }
        index += 1;
    }
    Ok(Parsed { opts, rest })
}

fn setup_args(args: &[String]) -> Option<Vec<String>> {
    let flags = [
        "-h", "--help", "-v", "--version", "-o", "--open", "--no-open", "-t", "--tunnel",
        "-s", "--share", "-l", "--local", "--foreground", "--fg", "--no-ui", "--check", "--yes",
        "-y", "--dry-run", "--force",
    ];
    let mut index = 0usize;
    while index < args.len() {
        let argument = &args[index];
        if argument == "setup" {
            return Some(args[index + 1..].to_vec());
        }
        if ["-h", "--help", "-v", "--version"].contains(&argument.as_str()) {
            return None;
        }
        if argument == "-f" || flags.contains(&argument.as_str()) {
            index += 1;
            continue;
        }
        let name = if argument.starts_with("--") && argument.contains('=') {
            let position = argument.find('=').unwrap_or(argument.len());
            &argument[..position]
        } else {
            argument.as_str()
        };
        if value_name(name).is_some() {
            if name == argument {
                index += 1;
            }
            index += 1;
            continue;
        }
        return None;
    }
    None
}

// ------------------------------------------------------------------ paths

fn resolve_path(base: &Path, path: &Path) -> PathBuf {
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
    if out.as_os_str().is_empty() { PathBuf::from(".") } else { out }
}

fn same_path(a: &Path, b: &Path) -> bool {
    let cwd = std::env::current_dir().unwrap_or_default();
    let a = resolve_path(&cwd, a);
    let b = resolve_path(&cwd, b);
    #[cfg(windows)]
    {
        a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

fn load_config(path: &Path) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("mode".into(), json!("local"));
    map.insert("open".into(), json!(true));
    map.insert("autoUpdate".into(), json!(true));
    if let Some(Value::Object(loaded)) = process::read_json(path) {
        for (key, value) in loaded {
            map.insert(key, value);
        }
    }
    map
}

fn tool_on_path(name: &str) -> bool {
    let Some(path) = std::env::var_os("PATH") else { return false };
    for dir in std::env::split_paths(&path) {
        let dir = dir.to_string_lossy();
        let dir = dir.trim_matches('"');
        if dir.is_empty() {
            continue;
        }
        let base = Path::new(dir);
        if base.join(name).is_file() {
            return true;
        }
        #[cfg(windows)]
        for ext in ["exe", "cmd", "bat", "com"] {
            if base.join(format!("{name}.{ext}")).is_file() {
                return true;
            }
        }
    }
    false
}

struct Settings {
    port: u16,
    mode: String,
    data: PathBuf,
}

struct Cli {
    paths: process::Paths,
    config: Map<String, Value>,
    opts: Opts,
    extra: Vec<String>,
    raw_args: Vec<OsString>,
    data_path: PathBuf,
}

impl Cli {
    fn config_bool(&self, key: &str, default: bool) -> bool {
        self.config.get(key).and_then(Value::as_bool).unwrap_or(default)
    }

    fn ensure_home(&self) -> Result<(), CliError> {
        process::ensure_home(&self.paths.home).map_err(CliError::fail)
    }

    fn use_settings(&self, previous: Option<&RunInfo>) -> Result<Settings, CliError> {
        if let Some(raw) = &self.opts.port
            && startup::parse_port(raw).is_none()
        {
            return Err(CliError::usage(startup::invalid_port(raw)));
        }
        let config_port = match self.config.get("port") {
            Some(Value::Number(number)) => Some(number.to_string()),
            Some(Value::String(text)) => Some(text.clone()),
            _ => None,
        };
        let raw_port = if let Some(port) = &self.opts.port {
            port.clone()
        } else if let Some(previous) = previous {
            previous.port.to_string()
        } else if let Some(port) = config_port {
            port
        } else if let Some(port) = crate::config::var("PORT") {
            port
        } else {
            DEFAULT_PORT.to_string()
        };
        let port = startup::parse_port(&raw_port).ok_or_else(|| CliError::fail(startup::invalid_port(&raw_port)))?;
        let mode = if let Some(mode) = &self.opts.mode {
            mode.clone()
        } else if let Some(previous) = previous {
            previous.mode.clone()
        } else if let Some(mode) = self.config.get("mode").and_then(Value::as_str) {
            mode.to_string()
        } else {
            "local".into()
        };
        if !["local", "share", "tunnel"].contains(&mode.as_str()) {
            return Err(CliError::fail(format!("unknown mode \"{mode}\" (use local, share or tunnel)")));
        }
        let data = if self.opts.data.is_some() {
            self.data_path.clone()
        } else if let Some(data) = previous.and_then(|previous| previous.data.clone()) {
            let cwd = std::env::current_dir().unwrap_or_default();
            resolve_path(&cwd, Path::new(&data))
        } else {
            self.data_path.clone()
        };
        Ok(Settings { port, mode, data })
    }

    async fn require_free_port(&self, port: u16) -> Result<(), CliError> {
        let host = crate::config::var("HOST").unwrap_or_default();
        if !startup::port_taken(port, &host).await {
            return Ok(());
        }
        if process::healthy(port).await {
            return Err(CliError::fail(format!(
                "something is already serving port {port}. Stop it, or pick another port with --port."
            )));
        }
        Err(CliError::fail(startup::port_in_use(port)))
    }

    fn require_same_options(&self, current: &RunInfo) -> Result<(), CliError> {
        if let Some(raw) = &self.opts.port
            && let Some(port) = startup::parse_port(raw)
            && port != current.port
        {
            return Err(CliError::fail(format!(
                "already running on port {}, not {raw}. Run \"quanta restart --port {raw}\" to switch.",
                current.port
            )));
        }
        if let Some(data) = &self.opts.data
            && let Some(current_data) = &current.data
        {
            let cwd = std::env::current_dir().unwrap_or_default();
            let requested = resolve_path(&cwd, Path::new(data));
            if !same_path(&requested, Path::new(current_data)) {
                return Err(CliError::fail(format!(
                    "already running with data folder {current_data}, not {}. Run \"quanta restart --data <dir>\" to switch.",
                    requested.display()
                )));
            }
        }
        Ok(())
    }

    async fn print_links(&self, info: &RunInfo) {
        let health = process::fetch_health(info.port).await;
        let url = format!("http://localhost:{}", info.port);
        let sharing = info.mode != "local";
        let languages = process::health_languages(health.as_ref());
        let mut rows: Vec<(String, String)> = vec![
            ("App".into(), url.clone()),
            ("MCP endpoint".into(), format!("{url}/mcp")),
        ];
        if sharing {
            let addresses = if let Some(public) = &info.public_url {
                vec![public.clone()]
            } else if info.mode == "share" {
                health.as_ref().map(process::health_lan).unwrap_or_default()
            } else {
                Vec::new()
            };
            if addresses.is_empty() {
                rows.push(("Share".into(), "no network address found".into()));
            } else {
                for address in addresses {
                    rows.push(("Share".into(), address));
                }
            }
        }
        if let Some(data) = &info.data
            && !data.is_empty()
        {
            rows.push(("Data".into(), data.clone()));
        }
        if !languages.is_empty() {
            rows.push(("Code cards".into(), languages.join(", ")));
        }
        if let Some(owner) = &info.owner_url {
            rows.push(("Owner".into(), format!("{owner}   (keep private)")));
        }
        rows.push(("Logs".into(), self.paths.log_file.display().to_string()));
        let mut next = startup::next_steps(&url, sharing, false);
        next.push("Stop it with: quanta stop".into());
        for (index, step) in next.iter().enumerate() {
            rows.push((if index == 0 { "Next".into() } else { String::new() }, step.clone()));
        }
        println!("Quanta is running ({}, pid {})", info.mode, info.pid);
        for (label, value) in rows {
            println!("  {}", table_row(&label, &value));
        }
    }

    async fn start_background(&self, settings: &Settings) -> Result<i32, CliError> {
        let open = self.opts.open.unwrap_or_else(|| self.config_bool("open", true));
        if let Some(info) = process::running(&self.paths.run_file).await {
            self.require_same_options(&info)?;
            if let Some(mode) = &self.opts.mode
                && mode != &info.mode
            {
                return Err(CliError::fail(format!(
                    "already running in {} mode. Run \"quanta restart --{mode}\" to switch.",
                    info.mode
                )));
            }
            self.print_links(&info).await;
            if open {
                browser::open_browser(&format!("http://localhost:{}", info.port));
            }
            return Ok(0);
        }
        self.require_free_port(settings.port).await?;
        self.ensure_home()?;
        if let Some(parent) = self.paths.log_file.parent() {
            std::fs::create_dir_all(parent).map_err(|error| {
                CliError::fail(format!("cannot write to {} ({}).", parent.display(), process::fs_error_code(&error)))
            })?;
        }
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.paths.log_file)
            .map_err(|error| CliError::fail(format!("could not open {}: {error}", self.paths.log_file.display())))?;
        let log_start = log.metadata().map(|metadata| metadata.len()).unwrap_or(0);
        let log_err = log.try_clone().map_err(|error| CliError::fail(error.to_string()))?;
        let exe = std::env::current_exe().map_err(|error| CliError::fail(error.to_string()))?;
        let mut command = std::process::Command::new(exe);
        command
            .arg("start")
            .arg("--foreground")
            .arg(format!("--{}", settings.mode))
            .arg("--port")
            .arg(settings.port.to_string())
            .arg("--data")
            .arg(&settings.data)
            .stdin(Stdio::null())
            .stdout(Stdio::from(log))
            .stderr(Stdio::from(log_err))
            .env("QUANTA_HOME", &self.paths.home)
            .env("QUANTA_CLI", "1")
            .env("PORT", settings.port.to_string())
            .env("QUANTA_DATA", &settings.data);
        process::detach_std(&mut command);
        let mut child = command.spawn().map_err(|error| CliError::fail(format!("could not start Quanta: {error}")))?;
        let child_pid = child.id();
        let tunnel = settings.mode == "tunnel";
        let label = if tunnel { "Starting Quanta and opening a tunnel" } else { "Starting Quanta" };
        print!("{label}");
        let _ = std::io::stdout().flush();
        let tty = std::io::stdout().is_terminal();
        let deadline = tokio::time::Instant::now()
            + Duration::from_millis(if tunnel { 120_000 } else { 30_000 });
        let mut found: Option<RunInfo> = None;
        loop {
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
            if tty {
                print!(".");
                let _ = std::io::stdout().flush();
            }
            if matches!(child.try_wait(), Ok(Some(_))) {
                break;
            }
            if let Some(info) = process::read_run_info(&self.paths.run_file)
                && info.pid == child_pid
                && process::healthy(settings.port).await
                && (!tunnel || info.public_url.as_deref().is_some_and(|url| !url.is_empty()))
            {
                found = Some(info);
                break;
            }
        }
        println!();
        if let Some(info) = found {
            self.print_links(&info).await;
            if open {
                browser::open_browser(&format!("http://localhost:{}", settings.port));
            }
            return Ok(0);
        }
        process::kill_tree(child_pid);
        let _ = child.kill();
        let _ = child.wait();
        let log_bytes = std::fs::read(&self.paths.log_file).unwrap_or_default();
        let start = (log_start as usize).min(log_bytes.len());
        let text = String::from_utf8_lossy(&log_bytes[start..]);
        let trimmed = text.trim_end();
        let lines: Vec<&str> = trimmed.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
        if let Some(reason) = lines.iter().find_map(|line| line.strip_prefix("quanta: ")) {
            return Err(CliError::fail(reason.to_string()));
        }
        let skip = lines.len().saturating_sub(15);
        Err(CliError::fail(format!(
            "workspace did not start. Last log lines:\n{}",
            lines[skip..].join("\n")
        )))
    }

    async fn command_start(&self) -> Result<i32, CliError> {
        let settings = self.use_settings(None)?;
        let existing = process::running(&self.paths.run_file).await;
        if self.opts.foreground {
            if let Some(other) = &existing
                && other.pid != std::process::id()
            {
                return Err(CliError::fail(format!(
                    "already running in the background (pid {}). Run \"quanta stop\" first.",
                    other.pid
                )));
            }
            self.require_free_port(settings.port).await?;
            self.ensure_home()?;
            if self.opts.open == Some(true) {
                let port = settings.port;
                tokio::spawn(async move {
                    for _ in 0..60 {
                        if process::healthy(port).await {
                            browser::open_browser(&format!("http://localhost:{port}"));
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(500)).await;
                    }
                });
            }
            let supervisor = process::SupervisorSettings {
                home: self.paths.home.clone(),
                run_file: self.paths.run_file.clone(),
                port: settings.port,
                mode: settings.mode.clone(),
                data: settings.data.clone(),
            };
            return process::run_supervisor(&supervisor).await.map_err(CliError::fail);
        }
        if let Some(info) = existing {
            if info.outdated() {
                println!("Replacing the running Quanta {} with {}.", info.version.as_deref().unwrap_or("0.x"), crate::VERSION);
                return self.replace(&info).await;
            }
            self.require_same_options(&info)?;
            if let Some(mode) = &self.opts.mode
                && mode != &info.mode
            {
                return Err(CliError::fail(format!(
                    "already running in {} mode. Run \"quanta restart --{mode}\" to switch.",
                    info.mode
                )));
            }
            self.print_links(&info).await;
            let open = self.opts.open.unwrap_or_else(|| self.config_bool("open", true));
            if open {
                browser::open_browser(&format!("http://localhost:{}", info.port));
            }
            return Ok(0);
        }
        self.require_free_port(settings.port).await?;
        let auto_enabled = self.config_bool("autoUpdate", true);
        let exe = std::env::current_exe().map_err(|error| CliError::fail(error.to_string()))?;
        let checkout = update::in_source_checkout(&exe);
        match update::auto_update(
            &self.paths.home,
            &self.paths.run_file,
            &self.paths.update_cache,
            auto_enabled,
            checkout,
            &self.raw_args,
        )
        .await
        {
            update::AutoUpdate::Ran(code) => return Ok(code),
            update::AutoUpdate::Continue => {}
        }
        self.start_background(&settings).await
    }

    /// Open the terminal dashboard. With `auto_start` it starts the workspace first, like plain `quanta`.
    async fn command_dashboard(&self, auto_start: bool) -> Result<i32, CliError> {
        let settings = self.use_settings(None)?;
        if auto_start {
            if let Some(info) = process::running(&self.paths.run_file).await
                && !info.outdated()
            {
                self.require_same_options(&info)?;
            }
            let exe = std::env::current_exe().map_err(|error| CliError::fail(error.to_string()))?;
            let updated = update::auto_update(
                &self.paths.home,
                &self.paths.run_file,
                &self.paths.update_cache,
                self.config_bool("autoUpdate", true),
                update::in_source_checkout(&exe),
                &self.raw_args,
            )
            .await;
            if let update::AutoUpdate::Ran(code) = updated {
                return Ok(code);
            }
        }
        self.ensure_home()?;
        let exit = tui::run(tui::Options {
            paths: process::paths(),
            mode: settings.mode,
            mode_given: self.opts.mode.is_some(),
            port: self.opts.port.clone(),
            data: self.opts.data.as_ref().map(|_| self.data_path.display().to_string()),
            open: self.opts.open,
            auto_start,
        })
        .await
        .map_err(CliError::fail)?;
        if matches!(exit, tui::Exit::Quit) {
            return Ok(0);
        }
        let code = update::run_update(false, false, &self.paths.home, &self.data_path, &self.paths.run_file).await;
        if code == 0 {
            println!("Run quanta to open the dashboard again.");
        }
        Ok(code)
    }

    async fn command_stop(&self) -> Result<i32, CliError> {
        let Some(info) = process::running(&self.paths.run_file).await else {
            println!("Quanta is not running.");
            return Ok(0);
        };
        process::stop_workspace(&info, &self.paths.run_file).await.map_err(CliError::fail)?;
        println!("Stopped Quanta (pid {}).", info.pid);
        Ok(0)
    }

    async fn command_restart(&mut self) -> Result<i32, CliError> {
        let Some(previous) = process::running(&self.paths.run_file).await else {
            return Ok(not_running());
        };
        if self.opts.open.is_none() {
            self.opts.open = Some(false);
        }
        self.replace(&previous).await
    }

    /// Stop a running workspace and start it again with the same options, except those given now.
    async fn replace(&self, previous: &RunInfo) -> Result<i32, CliError> {
        let settings = self.use_settings(Some(previous))?;
        if settings.port != previous.port {
            self.require_free_port(settings.port).await?;
        }
        process::stop_workspace(previous, &self.paths.run_file).await.map_err(CliError::fail)?;
        println!("Stopped Quanta (pid {}).", previous.pid);
        let host = crate::config::var("HOST").unwrap_or_default();
        for _ in 0..20 {
            if !startup::port_taken(previous.port, &host).await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        self.start_background(&settings).await
    }

    async fn command_status(&self) -> Result<i32, CliError> {
        let Some(info) = process::running(&self.paths.run_file).await else {
            return Ok(not_running());
        };
        self.print_links(&info).await;
        Ok(0)
    }

    async fn command_open(&self) -> Result<i32, CliError> {
        let Some(info) = process::running(&self.paths.run_file).await else {
            return Ok(not_running());
        };
        browser::open_browser(&format!("http://localhost:{}", info.port));
        Ok(0)
    }

    async fn command_logs(&self) -> Result<i32, CliError> {
        if !self.paths.log_file.exists() {
            println!("No log yet.");
            return Ok(0);
        }
        let bytes = std::fs::read(&self.paths.log_file).unwrap_or_default();
        let text = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = text.split('\n').collect();
        let skip = lines.len().saturating_sub(60);
        print!("{}", lines[skip..].join("\n"));
        let _ = std::io::stdout().flush();
        if self.opts.follow {
            let mut printed = bytes.len();
            loop {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => break,
                    _ = tokio::time::sleep(Duration::from_millis(500)) => {
                        if let Ok(metadata) = std::fs::metadata(&self.paths.log_file) {
                            let len = metadata.len() as usize;
                            if len > printed {
                                if let Ok(raw) = std::fs::read(&self.paths.log_file) {
                                    if raw.len() > printed {
                                        print!("{}", String::from_utf8_lossy(&raw[printed..]));
                                        let _ = std::io::stdout().flush();
                                    }
                                    printed = raw.len();
                                }
                            } else if len < printed {
                                printed = len;
                            }
                        }
                    }
                }
            }
        }
        Ok(0)
    }

    fn command_config(&self) -> Result<i32, CliError> {
        let key = self.extra.first();
        let value = self.extra.get(1);
        let Some(key) = key else {
            let text = serde_json::to_string_pretty(&Value::Object(self.config.clone()))
                .map_err(|error| CliError::fail(error.to_string()))?;
            println!("{text}");
            println!("({})", self.paths.config_file.display());
            return Ok(0);
        };
        let mut next = match process::read_json(&self.paths.config_file) {
            Some(Value::Object(map)) => map,
            _ => Map::new(),
        };
        match key.as_str() {
            "mode" => {
                let Some(value) = value else {
                    return Err(CliError::usage("usage: quanta config mode local|share|tunnel"));
                };
                if !["local", "share", "tunnel"].contains(&value.as_str()) {
                    return Err(CliError::usage("usage: quanta config mode local|share|tunnel"));
                }
                next.insert("mode".into(), json!(value));
            }
            "open" => {
                let Some(value) = value else {
                    return Err(CliError::usage("usage: quanta config open on|off"));
                };
                if !["on", "off", "true", "false"].contains(&value.as_str()) {
                    return Err(CliError::usage("usage: quanta config open on|off"));
                }
                next.insert("open".into(), json!(value == "on" || value == "true"));
            }
            "autoupdate" => {
                let Some(value) = value else {
                    return Err(CliError::usage("usage: quanta config autoupdate on|off"));
                };
                if !["on", "off", "true", "false"].contains(&value.as_str()) {
                    return Err(CliError::usage("usage: quanta config autoupdate on|off"));
                }
                next.insert("autoUpdate".into(), json!(value == "on" || value == "true"));
            }
            "port" => {
                let Some(value) = value else {
                    return Err(CliError::usage("usage: quanta config port <1-65535>"));
                };
                let Some(port) = startup::parse_port(value) else {
                    return Err(CliError::usage("usage: quanta config port <1-65535>"));
                };
                next.insert("port".into(), json!(port));
            }
            other => {
                return Err(CliError::usage(format!(
                    "unknown setting \"{other}\" (mode, open, port, autoupdate)"
                )));
            }
        }
        self.ensure_home()?;
        let text = serde_json::to_string_pretty(&Value::Object(next.clone()))
            .map_err(|error| CliError::fail(error.to_string()))?;
        process::atomic_write(&self.paths.config_file, text.as_bytes())
            .map_err(|error| CliError::fail(options_error(&self.paths.config_file, &error)))?;
        let shown = if key == "autoupdate" {
            if next.get("autoUpdate").and_then(Value::as_bool) == Some(true) { "on".into() } else { "off".into() }
        } else {
            match next.get(key) {
                Some(Value::String(value)) => value.clone(),
                Some(value) => value.to_string(),
                None => String::new(),
            }
        };
        println!("Saved: {key} = {shown}");
        Ok(0)
    }

    async fn command_backup(&self) -> Result<i32, CliError> {
        let cwd = std::env::current_dir().unwrap_or_default();
        if self.extra.first().map(String::as_str) == Some("--verify") {
            let Some(directory) = self.extra.get(1) else {
                return Err(CliError::usage("usage: quanta backup --verify <directory>"));
            };
            let directory = resolve_path(&cwd, Path::new(directory));
            return match crate::backup::verify(&directory).await {
                Ok(count) => {
                    println!("Verified {count} files");
                    Ok(0)
                }
                Err(error) => {
                    eprintln!("{}", error.message);
                    Ok(1)
                }
            };
        }
        let destination = match self.extra.first() {
            Some(directory) => resolve_path(&cwd, Path::new(directory)),
            None => self.paths.home.join("backups").join(iso_stamp_now()),
        };
        match crate::backup::create(&self.data_path, &destination).await {
            Ok(count) => {
                println!("Saved and verified {count} files in {}", destination.display());
                Ok(0)
            }
            Err(error) => {
                eprintln!("{}", error.message);
                Ok(1)
            }
        }
    }

    async fn command_reset_password(&self) -> Result<i32, CliError> {
        let Some(email) = self.extra.first() else {
            return Err(CliError::usage(
                "usage: quanta reset-password <email>   (set QUANTA_AUTH=1 and QUANTA_PUBLIC_URL first)",
            ));
        };
        let password = crate::config::var("QUANTA_RESET_PASSWORD").unwrap_or_default();
        let mut config = crate::config::Config::from_env().map_err(CliError::fail)?;
        config.data = self.data_path.clone();
        config.home = self.paths.home.clone();
        match crate::auth::Auth::reset_password(&config, email, &password).await {
            Ok(()) => {
                println!("Password updated. All sessions for this account have been revoked.");
                Ok(0)
            }
            Err(error) => {
                eprintln!("{}", error.message);
                Ok(1)
            }
        }
    }

    async fn command_doctor(&self) -> Result<i32, CliError> {
        let line = |label: &str, value: &str| println!("{label:<12}{value}");
        line("Quanta", crate::VERSION);
        let node = command_version("node").await;
        if let Some(version) = &node {
            line("Node.js", &format!("{version} ok"));
        } else {
            line("Node.js", "not found (optional for local JavaScript code cards)");
        }
        let runtimes = crate::exec::Runtimes::detect().await;
        let available = runtimes.available();
        if available.get("python") == Some(&true) {
            let version = match command_version("python").await.or(command_version("python3").await) {
                Some(version) => format!("{version} ok"),
                None => "ok".into(),
            };
            line("Python", &version);
        } else {
            line("Python", "not found (optional for local Python code cards)");
        }
        let exe = std::env::current_exe().map(|path| path.display().to_string()).unwrap_or_default();
        line("Install", &exe);
        let data = self.data_path.display().to_string();
        line("Data", &format!("{data}{}", if self.data_path.exists() { "" } else { " (created on first start)" }));
        let running = process::running(&self.paths.run_file).await.is_some();
        line("Running", if running { "yes" } else { "no" });
        let bundled = self.paths.home.join("bin").join(if cfg!(windows) { "cloudflared.exe" } else { "cloudflared" }).exists();
        let override_path = crate::config::var("QUANTA_CLOUDFLARED").is_some_and(|path| Path::new(&path).exists());
        line(
            "cloudflared",
            if tool_on_path("cloudflared") || bundled || override_path {
                "found"
            } else {
                "not found (downloaded automatically by quanta --tunnel)"
            },
        );
        line("claude CLI", if tool_on_path("claude") { "found" } else { "not found (optional AI provider)" });
        line("codex CLI", if tool_on_path("codex") { "found" } else { "not found (optional AI provider)" });
        line("ollama", if tool_on_path("ollama") { "found" } else { "not found (optional local models)" });
        Ok(0)
    }
}

fn options_error(path: &Path, error: &std::io::Error) -> String {
    format!("cannot write to {} ({}).", path.display(), process::fs_error_code(error))
}

fn not_running() -> i32 {
    println!("Quanta is not running. Start it with: quanta");
    3
}

async fn command_version(program: &str) -> Option<String> {
    let mut command = tokio::process::Command::new(program);
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    process::hide_window_tokio(&mut command);
    let output = tokio::time::timeout(Duration::from_secs(2), command.output()).await.ok()?.ok()?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let text = if stdout.is_empty() { stderr } else { stdout };
    let first = text.lines().next().unwrap_or("").trim().to_string();
    if first.is_empty() { None } else { Some(first) }
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m as u32, d as u32)
}

fn iso_stamp_now() -> String {
    let millis = crate::now_ms();
    let seconds = millis.div_euclid(1000);
    let ms = millis.rem_euclid(1000);
    let days = seconds.div_euclid(86_400);
    let rem = seconds.rem_euclid(86_400);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}-{minute:02}-{second:02}-{ms:03}Z")
}

async fn run_setup(rest: Vec<String>) -> Result<i32, CliError> {
    if rest.iter().any(|argument| argument == "--help" || argument == "-h") {
        println!("{}", help::SETUP_HELP);
        return Ok(0);
    }
    if !cfg!(target_os = "linux") {
        return Err(CliError::fail(
            "quanta setup runs on your Linux server. Use quanta for a local workspace.",
        ));
    }
    let script = include_str!("../../../../deployment/server/install.sh");
    let suffix = hex::encode(crate::random_bytes::<6>());
    let path = std::env::temp_dir().join(format!("quanta-setup-{}-{suffix}.sh", std::process::id()));
    std::fs::write(&path, script).map_err(|error| CliError::fail(format!("could not write the setup wizard: {error}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700));
    }
    let mut command = tokio::process::Command::new("bash");
    command.arg(&path).args(&rest).stdin(Stdio::inherit()).stdout(Stdio::inherit()).stderr(Stdio::inherit());
    let result = match command.status().await {
        Ok(status) => Ok(status.code().unwrap_or(1)),
        Err(error) => {
            eprintln!("quanta: could not start the server wizard: {error}");
            Ok(1)
        }
    };
    let _ = std::fs::remove_file(&path);
    result
}

async fn serve() -> i32 {
    let mut config = match crate::config::Config::from_env() {
        Ok(config) => config,
        Err(message) => {
            eprintln!("quanta: {message}");
            return 1;
        }
    };
    let mode = crate::config::var("QUANTA_CLI_MODE").unwrap_or_else(|| "local".into());
    if mode == "share" && !config.host_fixed {
        config.host = "0.0.0.0".into();
    }
    if mode == "tunnel" {
        config.start_tunnel = true;
    }
    match crate::server::run(config).await {
        Ok(()) => 0,
        Err(message) => {
            eprintln!("quanta: {message}");
            1
        }
    }
}

async fn run_inner(raw_args: Vec<OsString>, args: Vec<String>) -> Result<i32, CliError> {
    let parsed = parse_args(&args)?;
    let mut opts = parsed.opts;
    let rest = parsed.rest;
    let first = rest.first().cloned();
    let others = if rest.len() > 1 { rest[1..].to_vec() } else { Vec::new() };
    if opts.help || first.as_deref() == Some("help") {
        let topic = if first.as_deref() == Some("help") { others.first().cloned() } else { first.clone() };
        let text = match topic {
            Some(topic) => help::help_for(&topic)
                .ok_or_else(|| CliError::usage(format!("unknown command \"{topic}\". Run \"quanta --help\".")))?,
            None => help::help(),
        };
        println!("{text}");
        return Ok(0);
    }
    if opts.version {
        println!("{}", crate::VERSION);
        return Ok(0);
    }
    let mut command = first.unwrap_or_else(|| "start".into());
    let mut extra = others;
    if command == "share" || command == "tunnel" {
        if opts.mode.is_none() {
            opts.mode = Some(command.clone());
        }
        command = "start".into();
    }
    if command == "dashboard" {
        command = "ui".into();
    }
    let known = [
        "start", "stop", "restart", "status", "open", "logs", "config", "update", "uninstall",
        "backup", "reset-password", "doctor", "version", "help", "mcp", "ui",
    ];
    if !known.contains(&command.as_str()) {
        return Err(CliError::usage(format!("unknown command \"{command}\". Run \"quanta --help\".")));
    }
    if command != "backup" && rest.iter().any(|argument| argument == "--verify") {
        return Err(unknown_option("--verify"));
    }
    let paths = process::paths();
    let config = load_config(&paths.config_file);
    let cwd = std::env::current_dir().unwrap_or_default();
    let data_path = if let Some(data) = &opts.data {
        resolve_path(&cwd, Path::new(data))
    } else if let Some(data) = crate::config::var("QUANTA_DATA") {
        resolve_path(&cwd, Path::new(&data))
    } else {
        paths.home.join("data")
    };
    let mut cli = Cli {
        paths,
        config,
        opts,
        extra: std::mem::take(&mut extra),
        raw_args,
        data_path,
    };
    // Commands that only print: end quietly when the reader is done (`quanta status | head`).
    #[cfg(unix)]
    if matches!(command.as_str(), "status" | "logs" | "config" | "doctor" | "version") {
        unsafe { libc::signal(libc::SIGPIPE, libc::SIG_DFL) };
    }
    // In a real terminal plain `quanta` opens the dashboard; scripts and pipes get plain text.
    let interactive = process::is_interactive()
        && cli.opts.ui != Some(false)
        && crate::config::var("QUANTA_NO_UI").is_none()
        && crate::config::var("CI").is_none()
        && std::env::var("TERM").as_deref() != Ok("dumb");
    match command.as_str() {
        "ui" if interactive => cli.command_dashboard(false).await,
        "ui" => Err(CliError::fail("the dashboard needs an interactive terminal. Try: quanta status")),
        "start" if interactive && !cli.opts.foreground => cli.command_dashboard(true).await,
        "start" => cli.command_start().await,
        "stop" => cli.command_stop().await,
        "restart" => cli.command_restart().await,
        "status" => cli.command_status().await,
        "open" => cli.command_open().await,
        "logs" => cli.command_logs().await,
        "mcp" => Ok(mcp::run(&cli.paths.run_file, &cli.data_path).await),
        "config" => cli.command_config(),
        "update" => Ok(update::run_update(cli.opts.check, cli.opts.force, &cli.paths.home, &cli.data_path, &cli.paths.run_file).await),
        "uninstall" => uninstall::run_uninstall(cli.opts.yes, cli.opts.dry_run, &cli.extra, &cli.paths.home, &cli.paths.run_file).await,
        "backup" => cli.command_backup().await,
        "reset-password" => cli.command_reset_password().await,
        "doctor" => cli.command_doctor().await,
        "version" => {
            println!("{}", crate::VERSION);
            Ok(0)
        }
        _ => Err(CliError::usage(format!("unknown command \"{command}\". Run \"quanta --help\"."))),
    }
}

fn report(error: CliError) -> u8 {
    if !error.message.is_empty() {
        eprintln!("quanta: {}", error.message);
    }
    error.code
}

async fn run() -> u8 {
    if cfg!(windows) {
        process::cleanup_old_executable();
    }
    let raw_args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let args: Vec<String> = raw_args.iter().map(|arg| arg.to_string_lossy().into_owned()).collect();
    if args.first().map(String::as_str) == Some("__serve") {
        return (serve().await & 0xff) as u8;
    }
    if let Some(setup_rest) = setup_args(&args) {
        return match run_setup(setup_rest).await {
            Ok(code) => (code & 0xff) as u8,
            Err(error) => report(error),
        };
    }
    match run_inner(raw_args, args).await {
        Ok(code) => (code & 0xff) as u8,
        Err(error) => report(error),
    }
}

pub fn main() -> ExitCode {
    process::keep_std_handles_private();
    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("quanta: {error}");
            return ExitCode::from(1);
        }
    };
    ExitCode::from(runtime.block_on(run()))
}
