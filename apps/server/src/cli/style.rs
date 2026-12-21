//! Colour, symbols and progress steps shared by the CLI commands.
use std::future::Future;
use std::io::{self, IsTerminal, Write};
use std::time::{Duration, Instant};

pub fn no_color() -> bool {
    matches!(std::env::var("NO_COLOR"), Ok(value) if !value.is_empty())
        || std::env::var("TERM").ok().as_deref() == Some("dumb")
}

pub fn use_color() -> bool {
    io::stdout().is_terminal() && !no_color()
}

#[derive(Clone, Copy)]
pub struct Glyphs {
    pub brand: &'static str,
    pub ok: &'static str,
    pub fail: &'static str,
    pub arrow: &'static str,
}

pub fn glyphs() -> Glyphs {
    if io::stdout().is_terminal() {
        Glyphs { brand: "◆", ok: "✓", fail: "✗", arrow: "→" }
    } else {
        Glyphs { brand: "*", ok: "[ok]", fail: "[x]", arrow: "->" }
    }
}

pub fn paint(enabled: bool, code: &str, text: &str) -> String {
    if enabled {
        format!("\x1b[{code}m{text}\x1b[0m")
    } else {
        text.to_string()
    }
}

pub struct MaintenanceUi {
    tty: bool,
    color: bool,
    glyphs: Glyphs,
}

impl MaintenanceUi {
    pub fn new(title: &str) -> Self {
        let ui = Self {
            tty: io::stdout().is_terminal(),
            color: use_color(),
            glyphs: glyphs(),
        };
        let mark = paint(ui.color, "1;93", &format!("{} quanta", ui.glyphs.brand));
        print!("\n  {mark}  {title}\n\n");
        let _ = io::stdout().flush();
        ui
    }

    pub fn note(&self, text: &str) {
        println!("  {text}");
        let _ = io::stdout().flush();
    }

    pub async fn step<T, F>(&self, label: &str, action: F) -> Result<T, String>
    where
        F: Future<Output = Result<T, String>>,
    {
        let start = Instant::now();
        let elapsed = || format!("{:.1}s", start.elapsed().as_secs_f64());
        if !self.tty {
            let result = action.await;
            match &result {
                Ok(_) => {
                    println!(
                        "  {} {label} {}",
                        paint(self.color, "32", self.glyphs.ok),
                        paint(self.color, "90", &format!("({})", elapsed()))
                    );
                }
                Err(_) => {
                    println!("  {} {label}", paint(self.color, "31", self.glyphs.fail));
                }
            }
            let _ = io::stdout().flush();
            return result;
        }

        let frames = ["|", "/", "-", "\\"];
        let mut frame = 0usize;
        let draw = |frame: usize, elapsed: &str| {
            let symbol = paint(self.color, "93", frames[frame % frames.len()]);
            print!(
                "\r\x1b[2K  {symbol} {label} {}",
                paint(self.color, "90", &format!("({elapsed})"))
            );
            let _ = io::stdout().flush();
        };
        draw(frame, &elapsed());
        let mut interval = tokio::time::interval(Duration::from_millis(100));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await;
        let mut action = Box::pin(action);
        loop {
            tokio::select! {
                result = &mut action => {
                    match &result {
                        Ok(_) => print!(
                            "\r\x1b[2K  {} {label} {}\n",
                            paint(self.color, "32", self.glyphs.ok),
                            paint(self.color, "90", &format!("({})", elapsed()))
                        ),
                        Err(_) => print!(
                            "\r\x1b[2K  {} {label}\n",
                            paint(self.color, "31", self.glyphs.fail)
                        ),
                    }
                    let _ = io::stdout().flush();
                    return result;
                }
                _ = interval.tick() => {
                    frame += 1;
                    draw(frame, &elapsed());
                }
            }
        }
    }
}
