//! The terminal dashboard: live status, links, mode switching, logs, settings
//! and updates. Actions run the CLI itself as a child process, so the dashboard
//! and the plain commands always behave the same.
use super::process::{self, Paths, RunInfo};
use super::{browser, style, update};
use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::terminal::{self, DisableLineWrap, EnableLineWrap, EnterAlternateScreen, LeaveAlternateScreen};
use crossterm::{cursor, execute};
use serde_json::{json, Map, Value};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

pub struct Options {
    pub paths: Paths,
    /// The mode to start in, and whether it was asked for on the command line.
    pub mode: String,
    pub mode_given: bool,
    pub port: Option<String>,
    pub data: Option<String>,
    pub open: Option<bool>,
    pub auto_start: bool,
}

pub enum Exit {
    Quit,
    Update,
}

const MODES: [&str; 3] = ["local", "share", "tunnel"];
const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// ---------------------------------------------------------------- colours

type Rgb = (u8, u8, u8);
const CITRON: Rgb = (228, 237, 135);
const INK: Rgb = (37, 40, 36);
const STOPS: [Rgb; 3] = [CITRON, (150, 210, 110), (90, 190, 160)];

#[derive(Clone, Copy)]
struct Pen {
    plain: bool,
    truecolor: bool,
}

impl Pen {
    fn detect() -> Self {
        let var = |name: &str| std::env::var(name).unwrap_or_default().to_lowercase();
        let program = var("TERM_PROGRAM");
        let truecolor = cfg!(windows)
            || ["truecolor", "24bit"].iter().any(|name| var("COLORTERM").contains(name))
            || ["iterm", "vscode", "wezterm", "ghostty"].iter().any(|name| program.contains(name));
        Self { plain: style::no_color(), truecolor }
    }

    fn sgr(self, open: &str, close: &str, text: &str) -> String {
        if self.plain { text.into() } else { format!("\x1b[{open}m{text}\x1b[{close}m") }
    }
    fn code(self, (r, g, b): Rgb, background: bool) -> String {
        let layer = if background { 48 } else { 38 };
        if self.truecolor {
            return format!("{layer};2;{r};{g};{b}");
        }
        let cube = |value: u8| (f32::from(value) / 255.0 * 5.0).round() as u16;
        format!("{layer};5;{}", 16 + 36 * cube(r) + 6 * cube(g) + cube(b))
    }

    fn bold(self, text: &str) -> String {
        self.sgr("1", "22", text)
    }
    fn dim(self, text: &str) -> String {
        self.sgr("2", "22", text)
    }
    fn link(self, text: &str) -> String {
        self.sgr("4", "24", text)
    }
    fn red(self, text: &str) -> String {
        self.sgr("31", "39", text)
    }
    fn green(self, text: &str) -> String {
        self.sgr("32", "39", text)
    }
    fn yellow(self, text: &str) -> String {
        self.sgr("33", "39", text)
    }
    fn gray(self, text: &str) -> String {
        self.sgr("90", "39", text)
    }
    fn citron(self, text: &str) -> String {
        self.sgr(&self.code(CITRON, false), "39", text)
    }
    fn chip(self, text: &str) -> String {
        if self.plain {
            return format!("[{text}]");
        }
        format!("\x1b[{};{}m {text} \x1b[39;49m", self.code(CITRON, true), self.code(INK, false))
    }

    fn gradient(self, line: &str, total: usize) -> String {
        if self.plain {
            return line.into();
        }
        let mut out = String::new();
        for (x, ch) in line.chars().enumerate() {
            if ch == ' ' {
                out.push(ch);
                continue;
            }
            let at = x as f32 / total.saturating_sub(1).max(1) as f32 * (STOPS.len() - 1) as f32;
            let index = (at as usize).min(STOPS.len() - 1);
            let (a, b) = (STOPS[index], STOPS[(index + 1).min(STOPS.len() - 1)]);
            let mix = |from: u8, to: u8| (f32::from(from) + (f32::from(to) - f32::from(from)) * at.fract()).round() as u8;
            out.push_str(&format!("\x1b[{}m{ch}", self.code((mix(a.0, b.0), mix(a.1, b.1), mix(a.2, b.2)), false)));
        }
        out + "\x1b[39m"
    }
}

/// The word QUANTA in block letters.
const LOGO: [&str; 6] = [
    " ██████╗ ██╗   ██╗ █████╗ ███╗   ██╗████████╗ █████╗ ",
    "██╔═══██╗██║   ██║██╔══██╗████╗  ██║╚══██╔══╝██╔══██╗",
    "██║   ██║██║   ██║███████║██╔██╗ ██║   ██║   ███████║",
    "██║▄▄ ██║██║   ██║██╔══██║██║╚██╗██║   ██║   ██╔══██║",
    "╚██████╔╝╚██████╔╝██║  ██║██║ ╚████║   ██║   ██║  ██║",
    " ╚══▀▀═╝  ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═══╝   ╚═╝   ╚═╝  ╚═╝",
];

// ------------------------------------------------------------------- text

/// Drop escape sequences and control characters, so logs cannot steer the terminal.
fn strip(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.next() {
                Some('[') => while chars.next().is_some_and(|c| !('\x40'..='\x7e').contains(&c)) {},
                Some(']') => while let Some(c) = chars.next() {
                    if c == '\x07' {
                        break;
                    }
                    if c == '\x1b' {
                        chars.next();
                        break;
                    }
                },
                _ => {}
            }
        } else if ch == '\t' {
            out.push_str("  ");
        } else if !ch.is_control() {
            out.push(ch);
        }
    }
    out
}

fn width(text: &str) -> usize {
    strip(text).chars().count()
}

fn pad(text: &str, to: usize) -> String {
    format!("{text}{}", " ".repeat(to.saturating_sub(width(text))))
}

fn cut(text: &str, to: usize) -> String {
    if text.chars().count() <= to {
        return text.into();
    }
    let kept: String = text.chars().take(to.saturating_sub(1)).collect();
    kept + "…"
}

/// Cut a coloured line to the terminal width without breaking its colour codes.
fn fit(line: &str, to: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    let mut chars = line.chars();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            out.push(ch);
            for c in chars.by_ref() {
                out.push(c);
                if c.is_ascii_alphabetic() {
                    break;
                }
            }
        } else if used == to {
            return out + "\x1b[0m";
        } else {
            out.push(ch);
            used += 1;
        }
    }
    out
}

fn since(seconds: u64) -> String {
    match seconds {
        0..60 => format!("{seconds}s"),
        60..3600 => format!("{}m {:02}s", seconds / 60, seconds % 60),
        _ => format!("{}h {:02}m", seconds / 3600, seconds / 60 % 60),
    }
}

/// The last lines of a file that may be large.
fn tail(file: &Path, bytes: u64) -> Vec<String> {
    let read = || -> std::io::Result<(Vec<u8>, bool)> {
        let mut file = std::fs::File::open(file)?;
        let size = file.metadata()?.len();
        file.seek(SeekFrom::Start(size.saturating_sub(bytes)))?;
        let mut buffer = Vec::new();
        file.take(bytes).read_to_end(&mut buffer)?;
        Ok((buffer, size > bytes))
    };
    let Ok((buffer, partial)) = read() else { return Vec::new() };
    String::from_utf8_lossy(&buffer)
        .lines()
        .skip(usize::from(partial))
        .map(strip)
        .filter(|line| !line.trim().is_empty())
        .collect()
}

// ------------------------------------------------------------------ state

#[derive(Default, Clone)]
struct Snapshot {
    info: Option<RunInfo>,
    health: Option<Value>,
}

impl Snapshot {
    async fn take(run_file: &Path) -> Self {
        let info = process::running(run_file).await;
        let health = match &info {
            Some(info) => tokio::time::timeout(Duration::from_millis(900), process::fetch_health(info.port)).await.ok().flatten(),
            None => None,
        };
        Self { info, health }
    }
    fn lan(&self) -> Vec<String> {
        self.health.as_ref().map(process::health_lan).unwrap_or_default()
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Tone {
    Good,
    Info,
    Bad,
}

#[derive(PartialEq)]
enum Screen {
    Main,
    Logs,
    Settings,
    Output,
}

/// What a finished child command was for.
enum Job {
    Start,
    Restart,
    Stop,
    Report(&'static str),
}

enum Message {
    Key(KeyEvent),
    Resize,
    Poll(u64, Snapshot),
    Done { job: Job, ok: bool, text: String, snapshot: Snapshot },
    Latest { quiet: bool, result: Result<String, String> },
    Copied { text: String, ok: bool },
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Action {
    Start,
    Switch,
    Open,
    Copy,
    Restart,
    Stop,
    Logs,
    Settings,
    CheckUpdate,
    Update,
    Backup,
    Doctor,
    Quit,
}

struct Item {
    label: String,
    hint: &'static str,
    key: char,
    action: Action,
}

struct App {
    options: Options,
    pen: Pen,
    screen: Screen,
    selected: usize,
    mode: String,
    now: Snapshot,
    /// Counts state changes, so a status check begun before an action cannot undo its result.
    generation: u64,
    polling: bool,
    busy: Option<(&'static str, Instant)>,
    flash: Option<(String, Tone, Instant)>,
    latest: Option<String>,
    output: (String, bool, Vec<String>),
    setting: usize,
    port_edit: Option<String>,
    log_back: usize,
    /// The browser opens after the first start only.
    may_open: bool,
    exit: Option<Exit>,
    sender: mpsc::UnboundedSender<Message>,
}

impl App {
    fn new(options: Options, pen: Pen, sender: mpsc::UnboundedSender<Message>) -> Self {
        Self {
            mode: options.mode.clone(),
            may_open: options.auto_start,
            options,
            pen,
            screen: Screen::Main,
            selected: 0,
            now: Snapshot::default(),
            generation: 0,
            polling: false,
            busy: None,
            flash: None,
            latest: None,
            output: Default::default(),
            setting: 0,
            port_edit: None,
            log_back: 0,
            exit: None,
            sender,
        }
    }

    fn say(&mut self, text: impl Into<String>, tone: Tone) {
        self.flash = Some((text.into(), tone, Instant::now() + Duration::from_secs(5)));
    }

    fn show(&mut self, title: &str, ok: bool, text: &str) {
        let lines = text.trim().lines().map(strip).collect::<Vec<_>>();
        self.output = (title.into(), ok, if lines.is_empty() { vec!["(no output)".into()] } else { lines });
        self.screen = Screen::Output;
    }

    // ------------------------------------------------------------- actions

    /// Run this program with other arguments; the answer arrives as `Message::Done`.
    fn run(&mut self, label: &'static str, job: Job, args: Vec<String>) {
        self.busy = Some((label, Instant::now()));
        self.generation += 1;
        let sender = self.sender.clone();
        let run_file = self.options.paths.run_file.clone();
        let home = self.options.paths.home.clone();
        tokio::spawn(async move {
            let (ok, text) = match child(&home, &args).await {
                Ok(output) => {
                    let text = [output.stdout, output.stderr].map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).concat();
                    (output.status.success(), text)
                }
                Err(error) => (false, error.to_string()),
            };
            let snapshot = Snapshot::take(&run_file).await;
            let _ = sender.send(Message::Done { job, ok, text, snapshot });
        });
    }

    fn start(&mut self, mode: Option<&str>) {
        let mut args = vec!["start".to_string(), "--no-open".into()];
        args.extend(mode.map(|mode| format!("--{mode}")));
        for (flag, value) in [("--port", &self.options.port), ("--data", &self.options.data)] {
            if let Some(value) = value {
                args.extend([flag.to_string(), value.clone()]);
            }
        }
        let tunnel = mode == Some("tunnel");
        self.run(if tunnel { "Starting Quanta and opening a tunnel" } else { "Starting Quanta" }, Job::Start, args);
    }

    fn restart(&mut self, mode: &str) {
        let label = match mode {
            "share" => "Restarting in share mode",
            "tunnel" => "Restarting in tunnel mode",
            _ => "Restarting in local mode",
        };
        self.run(label, Job::Restart, vec!["restart".into(), format!("--{mode}")]);
    }

    fn act(&mut self, action: Action) {
        let mode = self.mode.clone();
        match action {
            Action::Start => self.start(Some(&mode)),
            Action::Switch => self.restart(&mode),
            Action::Restart => {
                let mode = self.now.info.as_ref().map_or(mode, |info| info.mode.clone());
                self.restart(&mode);
            }
            Action::Open => {
                if let Some(info) = &self.now.info {
                    browser::open_browser(&format!("http://localhost:{}", info.port));
                    self.say("Opened Quanta", Tone::Info);
                }
            }
            Action::Copy => self.copy(),
            Action::Stop => self.run("Stopping Quanta", Job::Stop, vec!["stop".into()]),
            Action::Logs => {
                self.log_back = 0;
                self.screen = Screen::Logs;
            }
            Action::Settings => {
                self.setting = 0;
                self.screen = Screen::Settings;
            }
            Action::CheckUpdate => {
                self.busy = Some(("Checking for updates", Instant::now()));
                self.check_update(false);
            }
            Action::Update => self.exit = Some(Exit::Update),
            Action::Backup => {
                let mut args = vec!["backup".to_string()];
                // Back up the boards of the running workspace, wherever they are.
                let data = self.now.info.as_ref().and_then(|info| info.data.clone()).or_else(|| self.options.data.clone());
                if let Some(data) = data {
                    args.extend(["--data".into(), data]);
                }
                self.run("Backing up your boards", Job::Report("Backup"), args);
            }
            Action::Doctor => self.run("Checking this computer", Job::Report("Doctor"), vec!["doctor".into()]),
            Action::Quit => self.exit = Some(Exit::Quit),
        }
    }

    fn copy(&mut self) {
        let Some(info) = &self.now.info else { return };
        let text = info
            .public_url
            .clone()
            .or_else(|| self.now.lan().first().cloned())
            .unwrap_or_else(|| format!("http://localhost:{}", info.port));
        let sender = self.sender.clone();
        tokio::task::spawn_blocking(move || {
            let ok = copy_with_tool(&text);
            let _ = sender.send(Message::Copied { text, ok });
        });
    }

    fn check_update(&mut self, quiet: bool) {
        let cache = self.options.paths.update_cache.clone();
        let sender = self.sender.clone();
        tokio::spawn(async move {
            let cached = process::read_json(&cache).filter(|value| {
                let at = value.get("at").and_then(Value::as_i64).unwrap_or(0);
                quiet && crate::now_ms() - at <= 6 * 3600 * 1000
            });
            let known = cached.and_then(|value| value.get("latest").and_then(Value::as_str).map(str::to_string));
            let result = match known {
                Some(latest) => Ok(latest),
                None => update::latest_version(Duration::from_secs(10)).await.inspect(|latest| {
                    let _ = process::write_json(&cache, &json!({ "at": crate::now_ms(), "latest": latest }));
                }),
            };
            let _ = sender.send(Message::Latest { quiet, result });
        });
    }

    fn poll(&mut self) {
        if self.polling || self.busy.is_some() {
            return;
        }
        self.polling = true;
        let (sender, generation, run_file) = (self.sender.clone(), self.generation, self.options.paths.run_file.clone());
        tokio::spawn(async move {
            let snapshot = Snapshot::take(&run_file).await;
            let _ = sender.send(Message::Poll(generation, snapshot));
        });
    }

    // ------------------------------------------------------------ messages

    fn handle(&mut self, message: Message) {
        match message {
            Message::Key(key) => self.key(key),
            Message::Resize => {}
            Message::Poll(generation, snapshot) => {
                self.polling = false;
                if generation == self.generation {
                    self.now = snapshot;
                }
            }
            Message::Done { job, ok, text, snapshot } => {
                self.busy = None;
                self.generation += 1;
                self.now = snapshot;
                self.done(job, ok, &text);
            }
            Message::Latest { quiet, result } => {
                if !quiet {
                    self.busy = None;
                }
                match result {
                    Ok(latest) => {
                        self.latest = update::newer(&latest, crate::VERSION).then_some(latest);
                        let (text, tone) = match &self.latest {
                            Some(latest) => (format!("Quanta {latest} is available. Press u to install it"), Tone::Info),
                            None => (format!("Quanta {} is up to date", crate::VERSION), Tone::Good),
                        };
                        if !quiet {
                            self.say(text, tone);
                        }
                    }
                    Err(error) if !quiet => self.say(format!("Update check failed: {}", strip(&error)), Tone::Bad),
                    Err(_) => {}
                }
            }
            Message::Copied { text, ok } => {
                if !ok {
                    // OSC 52 asks the terminal itself to set the clipboard; it works over SSH too.
                    use base64::Engine;
                    print!("\x1b]52;c;{}\x07", base64::engine::general_purpose::STANDARD.encode(&text));
                    let _ = std::io::stdout().flush();
                }
                self.say(format!("Copied {text}"), Tone::Info);
            }
        }
    }

    fn done(&mut self, job: Job, ok: bool, text: &str) {
        match job {
            Job::Report(title) => self.show(title, ok, text),
            Job::Start if !ok => self.show("Quanta did not start", false, text),
            Job::Restart if !ok => self.show("Quanta did not restart", false, text),
            Job::Stop if !ok => self.show("Quanta did not stop", false, text),
            Job::Stop => self.say("Stopped. Your boards are saved", Tone::Info),
            Job::Start | Job::Restart => {
                let Some(info) = self.now.info.clone() else { return };
                self.mode = info.mode.clone();
                self.say(
                    match info.mode.as_str() {
                        "local" => "Running on this computer",
                        "share" => "Shared on your network. To let others in, open a board, then Share > Copy link",
                        _ => "Shared over the internet. To let others in, open a board, then Share > Copy link",
                    },
                    Tone::Good,
                );
                if std::mem::take(&mut self.may_open) && self.open_wanted() {
                    browser::open_browser(&format!("http://localhost:{}", info.port));
                }
            }
        }
    }

    // ------------------------------------------------------------ settings

    fn config(&self) -> Map<String, Value> {
        super::load_config(&self.options.paths.config_file)
    }

    fn open_wanted(&self) -> bool {
        self.options.open.unwrap_or_else(|| self.config().get("open").and_then(Value::as_bool).unwrap_or(true))
    }

    fn save(&mut self, key: &str, value: Value) {
        let file = &self.options.paths.config_file;
        let mut config = match process::read_json(file) {
            Some(Value::Object(map)) => map,
            _ => Map::new(),
        };
        config.insert(key.into(), value);
        match process::write_json(file, &Value::Object(config)) {
            Ok(()) => self.say("Saved", Tone::Good),
            Err(error) => self.say(format!("Could not save: {error}"), Tone::Bad),
        }
    }

    fn change_setting(&mut self, forward: bool) {
        let config = self.config();
        let on = |key: &str| config.get(key).and_then(Value::as_bool).unwrap_or(true);
        match self.setting {
            0 => {
                let mode = step(config.get("mode").and_then(Value::as_str).unwrap_or("local"), forward);
                if self.now.info.is_none() {
                    self.mode = mode.into();
                }
                self.save("mode", json!(mode));
            }
            1 => self.save("open", json!(!on("open"))),
            2 => self.save("autoUpdate", json!(!on("autoUpdate"))),
            _ => {}
        }
    }

    // ---------------------------------------------------------------- menu

    fn menu(&self) -> Vec<Item> {
        let mut items = Vec::new();
        let mut add = |label: &str, key: char, action: Action, hint: &'static str| items.push(Item { label: label.into(), hint, key, action });
        let info = self.now.info.as_ref();
        match info {
            None => add(&format!("Start in {} mode", self.mode), '↵', Action::Start, ""),
            Some(info) if info.mode != self.mode => {
                add(&format!("Switch to {} mode", self.mode), '↵', Action::Switch, "restarts; people reconnect");
            }
            _ => {}
        }
        if let Some(info) = info {
            add("Open Quanta", 'o', Action::Open, "");
            let address = if info.public_url.is_some() {
                "Copy public address"
            } else if self.now.lan().is_empty() {
                "Copy address"
            } else {
                "Copy network address"
            };
            add(address, 'c', Action::Copy, "");
            add("Restart", 'r', Action::Restart, "");
            add("Stop", 's', Action::Stop, "");
        }
        add("Logs", 'l', Action::Logs, "");
        add("Settings", ',', Action::Settings, "");
        match &self.latest {
            Some(latest) => add(&format!("Update to {latest}"), 'u', Action::Update, ""),
            None => add("Check for updates", 'u', Action::CheckUpdate, ""),
        }
        add("Back up boards", 'b', Action::Backup, "");
        add("Doctor", 'd', Action::Doctor, "");
        add("Quit", 'q', Action::Quit, if info.is_some() { "Quanta keeps running" } else { "" });
        items
    }

    // ---------------------------------------------------------------- keys

    fn key(&mut self, key: KeyEvent) {
        if key.modifiers.contains(KeyModifiers::CONTROL) {
            if matches!(key.code, KeyCode::Char('c' | 'd')) {
                self.exit = Some(Exit::Quit);
            }
            return;
        }
        if self.busy.is_some() {
            return;
        }
        match self.screen {
            Screen::Output => self.screen = Screen::Main,
            Screen::Logs => self.logs_key(key.code),
            Screen::Settings => self.settings_key(key.code),
            Screen::Main => self.main_key(key.code),
        }
    }

    fn main_key(&mut self, code: KeyCode) {
        let items = self.menu();
        let count = items.len();
        self.selected = self.selected.min(count - 1);
        match code {
            KeyCode::Up | KeyCode::Char('k') => self.selected = (self.selected + count - 1) % count,
            KeyCode::Down | KeyCode::Char('j') | KeyCode::Tab => self.selected = (self.selected + 1) % count,
            KeyCode::Left | KeyCode::Right => {
                self.mode = step(&self.mode, code == KeyCode::Right).into();
                self.selected = 0;
            }
            KeyCode::Char(number @ '1'..='3') => {
                self.mode = MODES[number as usize - '1' as usize].into();
                self.selected = 0;
            }
            KeyCode::Enter => self.act(items[self.selected].action),
            KeyCode::Esc => self.exit = Some(Exit::Quit),
            KeyCode::Char(letter) => {
                if let Some(item) = items.iter().find(|item| item.key == letter.to_ascii_lowercase()) {
                    self.act(item.action);
                }
            }
            _ => {}
        }
    }

    fn logs_key(&mut self, code: KeyCode) {
        let page = usize::from(terminal::size().map_or(24, |(_, rows)| rows)).saturating_sub(6).max(1);
        match code {
            KeyCode::Esc | KeyCode::Backspace | KeyCode::Char('q' | 'l') => self.screen = Screen::Main,
            KeyCode::Up | KeyCode::Char('k') => self.log_back += 1,
            KeyCode::Down | KeyCode::Char('j') => self.log_back = self.log_back.saturating_sub(1),
            KeyCode::PageUp => self.log_back += page,
            KeyCode::PageDown => self.log_back = self.log_back.saturating_sub(page),
            KeyCode::Home => self.log_back = usize::MAX / 2,
            KeyCode::End => self.log_back = 0,
            _ => {}
        }
    }

    fn settings_key(&mut self, code: KeyCode) {
        const PORT: usize = 3;
        const BACK: usize = 4;
        if let Some(edit) = &mut self.port_edit {
            match code {
                KeyCode::Esc => self.port_edit = None,
                KeyCode::Backspace => drop(edit.pop()),
                KeyCode::Char(digit) if digit.is_ascii_digit() && edit.len() < 5 => edit.push(digit),
                KeyCode::Enter => {
                    let port = crate::startup::parse_port(edit);
                    self.port_edit = None;
                    match port {
                        Some(port) => {
                            self.options.port = None;
                            self.save("port", json!(port));
                        }
                        None => self.say("Ports go from 1 to 65535", Tone::Bad),
                    }
                }
                _ => {}
            }
            return;
        }
        match code {
            KeyCode::Esc | KeyCode::Char('q' | ',') => self.screen = Screen::Main,
            KeyCode::Up | KeyCode::Char('k') => self.setting = (self.setting + BACK) % (BACK + 1),
            KeyCode::Down | KeyCode::Char('j') | KeyCode::Tab => self.setting = (self.setting + 1) % (BACK + 1),
            KeyCode::Enter if self.setting == PORT => self.port_edit = Some(String::new()),
            KeyCode::Enter | KeyCode::Char(' ') if self.setting == BACK => self.screen = Screen::Main,
            KeyCode::Left | KeyCode::Right | KeyCode::Enter | KeyCode::Char(' ') => self.change_setting(code != KeyCode::Left),
            _ => {}
        }
    }

    // -------------------------------------------------------------- render

    fn header(&self, rows: usize, cols: usize) -> Vec<String> {
        let pen = self.pen;
        let version = format!("v{}", crate::VERSION);
        let update = self.latest.as_ref().map_or(String::new(), |latest| format!("   {}", pen.yellow(&format!("↑ {latest} available"))));
        let wide = LOGO[0].chars().count();
        let mut lines = vec![String::new()];
        if rows >= 30 && cols >= wide + 4 {
            lines.extend(LOGO.iter().map(|line| format!("  {}", pen.gradient(line, wide))));
            lines.push(format!("  {}{update}", pen.gray(&format!("{version}  ·  whiteboard and notebook for maths, physics and code"))));
        } else {
            lines.push(format!("  {} {}{update}", pen.bold(&pen.citron("◆ quanta")), pen.gray(&version)));
        }
        lines.push(String::new());
        lines
    }

    fn status(&self, cols: usize) -> Vec<String> {
        let pen = self.pen;
        let mut lines = Vec::new();
        if let Some((label, started)) = &self.busy {
            let frame = SPINNER[(started.elapsed().as_millis() / 90) as usize % SPINNER.len()];
            lines.push(format!("  {} {}  {}", pen.citron(frame), pen.bold(label), pen.gray(&since(started.elapsed().as_secs()))));
            let last = tail(&self.options.paths.log_file, 4096).pop().unwrap_or_default();
            lines.push(format!("    {}", pen.gray(&cut(&last, cols.saturating_sub(6)))));
        } else if let Some(info) = &self.now.info {
            let people = self.now.health.as_ref().and_then(|health| health.get("clients")).and_then(Value::as_u64).unwrap_or(0);
            let up = info.started_at.map_or(0, |at| (crate::now_ms() - at).max(0) as u64 / 1000);
            let facts = format!("{}  ·  up {}  ·  {people} {}", info.mode, since(up), if people == 1 { "connection" } else { "connections" });
            let (dot, word) = if self.now.health.is_some() { (pen.green("●"), "Running") } else { (pen.yellow("●"), "Starting") };
            lines.push(format!("  {dot} {}   {}", pen.bold(word), pen.gray(&facts)));
            lines.push(String::new());
            let mut row = |label: &str, url: &str, note: String| lines.push(format!("  {}  {url}{note}", pen.gray(&format!("{label:<7}"))));
            row("Local", &pen.link(&format!("http://localhost:{}", info.port)), String::new());
            for url in self.now.lan().iter().take(2) {
                row("Network", &pen.link(&strip(url)), format!("   {}", pen.gray("same Wi-Fi")));
            }
            if let Some(url) = &info.public_url {
                row("Public", &pen.link(&pen.citron(&strip(url))), String::new());
            }
            if let Some(url) = &info.owner_url {
                row("Owner", &pen.link(&strip(url)), format!("   {}", pen.yellow("keep private")));
            }
            if info.mode != "local" {
                row("Invite", &pen.gray("open a board, then Share > Copy link"), String::new());
            }
        } else {
            lines.push(format!("  {} {}   {}", pen.gray("○"), pen.bold("Stopped"), pen.gray("your boards are saved")));
        }
        lines.push(String::new());
        let chips = MODES.map(|mode| if mode == self.mode { pen.chip(mode) } else { pen.gray(&format!(" {mode} ")) }).join(" ");
        let switching = self.now.info.as_ref().is_some_and(|info| info.mode != self.mode);
        let note = if switching {
            pen.yellow("enter restarts in this mode")
        } else {
            pen.gray(match self.mode.as_str() {
                "share" => "devices on your network",
                "tunnel" => "anyone with the link, via Cloudflare",
                _ => "only this computer",
            })
        };
        lines.push(format!("  {}   {} {chips} {}   {note}", pen.gray("Mode"), pen.gray("‹"), pen.gray("›")));
        lines
    }

    fn flash_line(&self) -> String {
        let pen = self.pen;
        match &self.flash {
            Some((text, tone, until)) if Instant::now() < *until => {
                let mark = match tone {
                    Tone::Good => pen.green("✓"),
                    Tone::Info => pen.citron("•"),
                    Tone::Bad => pen.red("✗"),
                };
                format!("  {mark} {text}")
            }
            _ => String::new(),
        }
    }

    fn main_screen(&self, rows: usize, cols: usize) -> Vec<String> {
        let pen = self.pen;
        let items = self.menu();
        let selected = self.selected.min(items.len() - 1);
        let mut menu: Vec<String> = items
            .iter()
            .enumerate()
            .map(|(index, item)| {
                let active = index == selected && self.busy.is_none();
                let label = if item.action == Action::Update { pen.yellow(&item.label) } else { item.label.clone() };
                let left = if active {
                    format!("  {} {}", pen.citron("▸"), pen.bold(&label))
                } else if self.busy.is_some() {
                    format!("    {}", pen.gray(&item.label))
                } else {
                    format!("    {label}")
                };
                let hint = if active && !item.hint.is_empty() { format!("   {}", pen.gray(item.hint)) } else { String::new() };
                format!("{}{}{hint}", pad(&left, 32), pen.gray(&item.key.to_string()))
            })
            .collect();
        let mut top = self.header(rows, cols);
        top.extend(self.status(cols));
        top.push(String::new());
        let footer = [String::new(), self.flash_line(), format!("  {}", pen.gray("↑↓ move   ↵ select   ←→ mode   letters are shortcuts   q quit"))];

        // In a short window give up the empty lines first, then scroll the menu.
        if top.len() + menu.len() + footer.len() > rows {
            top.retain(|line| !line.is_empty());
        }
        let room = rows.saturating_sub(top.len() + footer.len()).max(1);
        if menu.len() > room {
            let first = selected.saturating_sub(room / 2).min(menu.len() - room);
            menu = menu[first..first + room].to_vec();
        }
        let mut lines = top;
        lines.extend(menu);

        let left = rows.saturating_sub(lines.len() + footer.len());
        if left >= 5 {
            let log = tail(&self.options.paths.log_file, 16384);
            let rule = "─".repeat(cols.min(72).saturating_sub(8));
            lines.extend([String::new(), format!("  {}", pen.gray(&format!("Log {rule}")))]);
            if log.is_empty() {
                lines.push(format!("  {}", pen.gray("(empty)")));
            }
            let shown = (left - 3).min(8);
            lines.extend(log[log.len().saturating_sub(shown)..].iter().map(|line| format!("  {}", pen.dim(&cut(line, cols.saturating_sub(4))))));
        }
        lines.extend(footer);
        lines
    }

    fn logs_screen(&mut self, rows: usize, cols: usize) -> Vec<String> {
        let pen = self.pen;
        let log = tail(&self.options.paths.log_file, 262_144);
        let view = rows.saturating_sub(4).max(1);
        self.log_back = self.log_back.min(log.len().saturating_sub(view));
        let end = log.len() - self.log_back;
        let place = if self.log_back > 0 { pen.yellow(&format!("↑ {} lines back", self.log_back)) } else { pen.green("following") };
        let mut lines = vec![
            format!("  {}  {place}   {}", pen.bold("Logs"), pen.gray(&self.options.paths.log_file.display().to_string())),
            String::new(),
        ];
        lines.extend(log[end.saturating_sub(view)..end].iter().map(|line| format!("  {}", cut(line, cols.saturating_sub(4)))));
        lines.resize(view + 3, String::new());
        lines.push(format!("  {}", pen.gray("↑↓ PgUp PgDn scroll   End follow   esc back")));
        lines
    }

    fn settings_screen(&self) -> Vec<String> {
        let pen = self.pen;
        let config = self.config();
        let switch = |key: &str| if config.get(key).and_then(Value::as_bool).unwrap_or(true) { pen.green("on") } else { pen.gray("off") };
        let port = config.get("port").map_or(crate::config::DEFAULT_PORT.to_string(), |port| port.to_string().trim_matches('"').to_string());
        // --port wins until the dashboard closes; the row edits the saved port.
        let started_with = self.options.port.as_ref().map(|port| format!("saved for later; --port {port} applies now"));
        let (port, port_note) = match &self.port_edit {
            Some(edit) => (format!("{edit}{}", pen.citron("▏")), "type a port, enter saves, esc cancels"),
            None => (port, started_with.as_deref().unwrap_or("used on the next start")),
        };
        let rows = [
            ("Start mode", pen.chip(config.get("mode").and_then(Value::as_str).unwrap_or("local")), "what plain quanta starts"),
            ("Open browser", switch("open"), "when Quanta starts"),
            ("Auto-update", switch("autoUpdate"), "install new releases when Quanta starts"),
            ("Port", port, port_note),
            ("Back", String::new(), ""),
        ];
        let mut lines = vec![
            String::new(),
            format!("  {}  {}", pen.bold("Settings"), pen.gray(&self.options.paths.config_file.display().to_string())),
            String::new(),
        ];
        for (index, (label, value, note)) in rows.iter().enumerate() {
            let name = if index == self.setting { format!("  {} {}", pen.citron("▸"), pen.bold(label)) } else { format!("    {label}") };
            lines.push(format!("{}{}{}", pad(&name, 22), pad(value, 14), pen.gray(note)));
        }
        lines.extend([String::new(), format!("  {}", pen.gray("↑↓ move   ←→ or ↵ change   esc back")), String::new(), self.flash_line()]);
        lines
    }

    fn output_screen(&self, rows: usize, cols: usize) -> Vec<String> {
        let pen = self.pen;
        let (title, ok, text) = &self.output;
        let mark = if *ok { pen.green("✓") } else { pen.red("✗") };
        let mut lines = vec![String::new(), format!("  {mark} {}", pen.bold(title)), String::new()];
        let skip = text.len().saturating_sub(rows.saturating_sub(6).max(1));
        lines.extend(text[skip..].iter().map(|line| format!("  {}", cut(line, cols.saturating_sub(4)))));
        lines.extend([String::new(), format!("  {}", pen.gray("press any key to go back"))]);
        lines
    }

    fn frame(&mut self, rows: usize, cols: usize) -> String {
        let lines = match self.screen {
            Screen::Main => self.main_screen(rows, cols),
            Screen::Logs => self.logs_screen(rows, cols),
            Screen::Settings => self.settings_screen(),
            Screen::Output => self.output_screen(rows, cols),
        };
        let body: Vec<String> = lines.iter().take(rows).map(|line| format!("{}\x1b[K", fit(line, cols.saturating_sub(1)))).collect();
        format!("\x1b[H{}\x1b[J", body.join("\r\n"))
    }
}

fn step(mode: &str, forward: bool) -> &'static str {
    let at = MODES.iter().position(|name| *name == mode).unwrap_or(0);
    MODES[(at + if forward { 1 } else { MODES.len() - 1 }) % MODES.len()]
}

async fn child(home: &Path, args: &[String]) -> std::io::Result<std::process::Output> {
    let mut command = tokio::process::Command::new(std::env::current_exe()?);
    command.args(args).env("QUANTA_HOME", home).env("QUANTA_NO_UI", "1").stdin(Stdio::null());
    process::hide_window_tokio(&mut command);
    command.output().await
}

/// Hand text to a clipboard program. Over SSH that would be the wrong computer's clipboard.
fn copy_with_tool(text: &str) -> bool {
    if std::env::var_os("SSH_CONNECTION").is_some() {
        return false;
    }
    let tools: &[(&str, &[&str])] = if cfg!(windows) {
        &[("clip", &[])]
    } else if cfg!(target_os = "macos") {
        &[("pbcopy", &[])]
    } else {
        &[("wl-copy", &[]), ("xclip", &["-selection", "clipboard"]), ("xsel", &["-ib"])]
    };
    tools.iter().any(|(program, args)| {
        let child = std::process::Command::new(program).args(*args).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
        let Ok(mut child) = child else { return false };
        let written = child.stdin.take().is_some_and(|mut input| input.write_all(text.as_bytes()).is_ok());
        child.wait().is_ok_and(|status| status.success()) && written
    })
}

// --------------------------------------------------------------- terminal

/// Takes over the terminal; dropping it always gives the terminal back.
struct Terminal {
    stop: Arc<AtomicBool>,
    reader: Option<std::thread::JoinHandle<()>>,
}

impl Terminal {
    fn open(sender: mpsc::UnboundedSender<Message>) -> std::io::Result<Self> {
        terminal::enable_raw_mode()?;
        let stop = Arc::new(AtomicBool::new(false));
        let mut screen = Self { stop: stop.clone(), reader: None };
        execute!(std::io::stdout(), EnterAlternateScreen, cursor::Hide, DisableLineWrap)?;
        // Reading keys blocks, so it has its own thread. It must end before another program reads them.
        screen.reader = Some(std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                match event::poll(Duration::from_millis(80)) {
                    Ok(false) => continue,
                    Ok(true) => {}
                    Err(_) => break,
                }
                let message = match event::read() {
                    Ok(Event::Key(key)) if key.kind != KeyEventKind::Release => Message::Key(key),
                    Ok(Event::Resize(..)) => Message::Resize,
                    Ok(_) => continue,
                    Err(_) => break,
                };
                if sender.send(message).is_err() {
                    break;
                }
            }
        }));
        Ok(screen)
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        let _ = execute!(std::io::stdout(), EnableLineWrap, cursor::Show, LeaveAlternateScreen);
        let _ = terminal::disable_raw_mode();
    }
}

/// The terminal was closed or this process was asked to end.
async fn ended() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        if let (Ok(mut hangup), Ok(mut terminate)) = (signal(SignalKind::hangup()), signal(SignalKind::terminate())) {
            tokio::select! {
                _ = hangup.recv() => {}
                _ = terminate.recv() => {}
            }
            return;
        }
    }
    std::future::pending::<()>().await;
}

pub async fn run(options: Options) -> Result<Exit, String> {
    let (sender, mut messages) = mpsc::unbounded_channel();
    let failed = |error: std::io::Error| format!("could not open the dashboard: {error}. Try: quanta --no-ui");
    let screen = Terminal::open(sender.clone()).map_err(failed)?;
    let mut app = App::new(options, Pen::detect(), sender);
    app.now = Snapshot::take(&app.options.paths.run_file).await;
    let running = app.now.info.as_ref().map(|info| (info.mode.clone(), info.outdated()));
    let asked = app.options.mode_given.then(|| app.mode.clone());
    if let Some((mode, _)) = &running
        && asked.is_none()
    {
        app.mode = mode.clone();
    }
    if app.options.auto_start {
        match (running, asked) {
            (None, _) => app.act(Action::Start),
            // Started by another version: `quanta start` replaces it and keeps its mode.
            (Some((_, true)), asked) => app.start(asked.as_deref()),
            (Some((mode, false)), Some(asked)) if asked != mode => app.act(Action::Switch),
            _ => {}
        }
    }
    if crate::config::var("QUANTA_SKIP_UPDATE").is_none() {
        app.check_update(true);
    }

    let mut ended = Box::pin(ended());
    let mut fast = tokio::time::interval(Duration::from_millis(90));
    fast.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut slow = tokio::time::interval(Duration::from_secs(1));
    slow.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut shown = String::new();
    let exit = loop {
        let (cols, rows) = terminal::size().unwrap_or((80, 24));
        let frame = app.frame(usize::from(rows.max(1)), usize::from(cols.max(2)));
        if frame != shown {
            let mut out = std::io::stdout().lock();
            if out.write_all(frame.as_bytes()).and_then(|()| out.flush()).is_err() {
                break Exit::Quit;
            }
            shown = frame;
        }
        tokio::select! {
            message = messages.recv() => match message {
                Some(message) => {
                    if matches!(message, Message::Resize) {
                        shown.clear();
                    }
                    app.handle(message);
                }
                None => break Exit::Quit,
            },
            _ = fast.tick(), if app.busy.is_some() => {}
            _ = slow.tick() => app.poll(),
            _ = &mut ended => return Ok(Exit::Quit),
        }
        if let Some(exit) = app.exit.take() {
            break exit;
        }
    };
    drop(screen);
    if matches!(exit, Exit::Quit) {
        match &app.now.info {
            Some(info) => {
                println!("Quanta keeps running in the background ({})", info.mode);
                println!("  Local    http://localhost:{}", info.port);
                if let Some(url) = &info.public_url {
                    println!("  Public   {url}");
                }
                println!("Run quanta to open the dashboard again, or quanta stop to stop it.");
            }
            None if app.busy.is_some() => println!("Quanta is still working in the background. Check it with: quanta status"),
            None => println!("Quanta is stopped. Run quanta to start it."),
        }
    }
    Ok(exit)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app() -> (App, mpsc::UnboundedReceiver<Message>, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("temp dir");
        let home = dir.path().to_path_buf();
        let paths = Paths {
            config_file: home.join("config.json"),
            run_file: home.join("run.json"),
            log_file: home.join("quanta.log"),
            update_cache: home.join("update-check.json"),
            home,
        };
        let options = Options { paths, mode: "local".into(), mode_given: false, port: None, data: None, open: Some(false), auto_start: false };
        let (sender, receiver) = mpsc::unbounded_channel();
        (App::new(options, Pen { plain: true, truecolor: false }, sender), receiver, dir)
    }

    fn running(mode: &str) -> Snapshot {
        Snapshot {
            info: Some(RunInfo {
                pid: 1,
                port: 4999,
                mode: mode.into(),
                data: None,
                public_url: (mode == "tunnel").then(|| "https://example.trycloudflare.com".into()),
                owner_url: (mode == "tunnel").then(|| "https://example.trycloudflare.com/?owner=secret".into()),
                control_port: None,
                control_token: None,
                version: Some(crate::VERSION.into()),
                started_at: Some(crate::now_ms() - 65_000),
            }),
            health: Some(json!({ "clients": 2, "lan": ["http://192.168.1.4:4999", "http://10.0.0.2:4999"] })),
        }
    }

    fn press(app: &mut App, code: KeyCode) {
        app.handle(Message::Key(KeyEvent::new(code, KeyModifiers::NONE)));
    }

    #[test]
    fn logs_cannot_send_control_sequences() {
        assert_eq!(strip("\x1b[31mred\x1b[0m \x1b]0;title\x07ok\x1b]52;c;x\x1b\\!\r\x08"), "red ok!");
        assert_eq!(fit("\x1b[1mabcdef\x1b[22m", 3), "\x1b[1mabc\x1b[0m");
        assert_eq!(fit("abc", 3), "abc");
        assert_eq!(cut("abcdef", 4), "abc…");
        assert_eq!((since(9), since(65), since(3_720)), ("9s".into(), "1m 05s".into(), "1h 02m".into()));
    }

    #[test]
    fn shows_status_links_and_modes() {
        let (mut app, _messages, _dir) = app();
        assert!(app.frame(40, 100).contains("Stopped"));
        assert!(app.frame(40, 100).contains("Start in local mode"));
        app.now = running("tunnel");
        let frame = app.frame(40, 100);
        for text in ["██", "Running   tunnel  ·  up 1m 05s  ·  2 connections", "http://localhost:4999", "http://192.168.1.4:4999", "keep private", "[local]", "Switch to local mode"] {
            assert!(frame.contains(text), "{text} missing in {frame}");
        }
        app.mode = "tunnel".into();
        assert!(!app.frame(40, 100).contains("Switch to"));
    }

    #[test]
    fn every_size_fits_and_keeps_the_selection_in_view() {
        let (mut app, _messages, _dir) = app();
        app.now = running("tunnel");
        for rows in [1, 5, 12, 24, 40] {
            for cols in [2, 20, 80] {
                assert!(app.frame(rows, cols).lines().count() <= rows, "{rows}x{cols}");
            }
        }
        for _ in 0..app.menu().len() {
            assert!(app.frame(20, 80).contains('▸'));
            assert!(app.frame(20, 80).contains("q quit"));
            press(&mut app, KeyCode::Down);
        }
    }

    #[test]
    fn keys_move_switch_modes_and_quit() {
        let (mut app, _messages, _dir) = app();
        press(&mut app, KeyCode::Right);
        assert_eq!(app.mode, "share");
        press(&mut app, KeyCode::Char('3'));
        assert_eq!(app.mode, "tunnel");
        press(&mut app, KeyCode::Right);
        assert_eq!(app.mode, "local");
        press(&mut app, KeyCode::Up);
        assert_eq!(app.menu()[app.selected].action, Action::Quit);
        app.busy = Some(("Working", Instant::now()));
        press(&mut app, KeyCode::Enter);
        assert!(app.exit.is_none(), "keys wait while a command runs");
        app.handle(Message::Key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL)));
        assert!(matches!(app.exit, Some(Exit::Quit)));
    }

    #[test]
    fn settings_are_saved_beside_unknown_keys() {
        let (mut app, _messages, _dir) = app();
        let file = app.options.paths.config_file.clone();
        std::fs::write(&file, r#"{"mode":"share","custom":7}"#).expect("config");
        press(&mut app, KeyCode::Char(','));
        press(&mut app, KeyCode::Right);
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Down);
        press(&mut app, KeyCode::Enter);
        for digit in "5123x".chars() {
            press(&mut app, KeyCode::Char(digit));
        }
        press(&mut app, KeyCode::Enter);
        let saved = process::read_json(&file).expect("saved");
        assert_eq!(saved, json!({ "mode": "tunnel", "custom": 7, "open": false, "port": 5123 }));
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Char('0'));
        press(&mut app, KeyCode::Enter);
        assert_eq!(process::read_json(&file).expect("kept")["port"], 5123);
        assert!(app.frame(24, 100).contains("Ports go from 1 to 65535"));
    }

    #[test]
    fn an_older_status_check_cannot_undo_an_action() {
        let (mut app, _messages, _dir) = app();
        app.handle(Message::Done { job: Job::Start, ok: true, text: String::new(), snapshot: running("local") });
        app.handle(Message::Poll(0, Snapshot::default()));
        assert!(app.now.info.is_some());
        app.handle(Message::Done { job: Job::Restart, ok: false, text: "quanta: port in use".into(), snapshot: running("local") });
        assert!(app.frame(24, 80).contains("port in use"));
    }
}
