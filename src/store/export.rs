//! Ids, starter content, plain-text search and the markdown export.
use crate::{model::Board, now_ms, random_bytes};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

pub const OBJECT_TYPES: &[&str] = &["note", "text", "code", "math", "plot", "shape", "frame", "image", "arrow", "comment"];

fn default_size(kind: &str) -> (f64, f64) {
    match kind {
        "text" => (300.0, 90.0),
        "code" => (480.0, 260.0),
        "math" => (400.0, 180.0),
        "plot" => (460.0, 340.0),
        "shape" => (220.0, 150.0),
        "frame" => (900.0, 600.0),
        "image" => (320.0, 240.0),
        "arrow" => (180.0, 2.0),
        "comment" => (30.0, 30.0),
        _ => (220.0, 170.0),
    }
}

fn base36(mut value: u64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if value == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while value > 0 {
        out.push(DIGITS[(value % 36) as usize]);
        value /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

/// `<prefix>_<base36 time><five random base36 characters>`
pub fn uid(prefix: &str) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let random: String = random_bytes::<5>().iter().map(|b| DIGITS[(*b as usize) % 36] as char).collect();
    format!("{prefix}_{}{random}", base36(now_ms().max(0) as u64))
}

/// SHA-256 hex.
pub fn token_hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

/// A JSON number with no ".0" when it is whole, like JavaScript prints it.
pub fn number(value: f64) -> Value {
    if value.is_finite() && value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
        Value::from(value as i64)
    } else {
        serde_json::Number::from_f64(value).map(Value::Number).unwrap_or(Value::Null)
    }
}

/// JavaScript's Number(value) for the cases a request can produce; anything else is 0.
fn to_number(value: Option<&Value>, fallback: f64) -> f64 {
    match value {
        None | Some(Value::Null) => fallback,
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(0.0),
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(_) => 0.0,
    }
}
fn round(value: f64) -> f64 {
    (value + 0.5).floor()
}

pub fn js_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 1e21 => format!("{f:.0}"),
            _ => n.to_string(),
        },
        Value::Array(items) => items.iter().map(|item| if item.is_null() { String::new() } else { js_string(item) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// Fill an object in from {type, text, x?, y?, w?, h?, props?, author?}.
pub fn make_object(input: &Value) -> Value {
    let now = now_ms();
    let kind = input.get("type").filter(|v| !v.is_null()).map(js_string).unwrap_or_else(|| "note".into());
    let (width, height) = default_size(&kind);
    let id = input.get("id").filter(|v| !v.is_null()).map(js_string).unwrap_or_else(|| uid(&kind.chars().take(2).collect::<String>()));
    let z = to_number(input.get("z"), if kind == "frame" { -1000.0 } else { (now % 10_000_000) as f64 });
    let props = match input.get("props") {
        Some(props @ (Value::Object(_) | Value::Array(_))) => props.clone(),
        _ => Value::Object(Map::new()),
    };
    json!({
        "id": id,
        "type": kind,
        "x": number(round(to_number(input.get("x"), 0.0))),
        "y": number(round(to_number(input.get("y"), 0.0))),
        "w": number(round(to_number(input.get("w"), width))),
        "h": number(round(to_number(input.get("h"), height))),
        "z": number(z),
        "text": input.get("text").filter(|v| !v.is_null()).map(js_string).unwrap_or_default(),
        "props": props,
        "author": input.get("author").filter(|v| !v.is_null()).cloned().unwrap_or_else(|| Value::from("")),
        "createdAt": now,
        "updatedAt": now,
    })
}

pub fn empty_board(name: &str, folder_id: Option<String>) -> Board {
    let now = now_ms() as f64;
    let mut settings = Map::new();
    settings.insert("background".into(), Value::from("dots"));
    Board {
        id: uid("b"),
        name: name.to_string(),
        folder_id,
        rev: 1,
        created_at: now,
        updated_at: now,
        settings,
        objects: Default::default(),
        strokes: Default::default(),
        deleted: Default::default(),
        extra: Map::new(),
    }
}

/// The board a brand-new data folder starts with.
pub fn seed_board() -> Board {
    let mut board = empty_board("Welcome board", Some("f_welcome".into()));
    let mut add = |input: Value| {
        let object = make_object(&input);
        if let Some(id) = object.get("id").and_then(Value::as_str) {
            board.objects.insert(id.to_string(), std::sync::Arc::new(object));
        }
    };
    add(json!({ "type": "frame", "x": 60, "y": 40, "w": 1720, "h": 900, "text": "Start here" }));
    add(json!({ "type": "text", "x": 110, "y": 90, "w": 1100, "h": 110,
        "text": "# Welcome to Quanta\nSketch a solution, check the math, then run the code." }));
    let tips = [
        ("yellow", "**Add a note**\n\nDouble-click any empty space. Drag a note to move it, drag a corner to resize it."),
        ("pink", "**Draw and write**\n\n`P` pen, `M` marker, `E` eraser. Draw a shape and *hold* to snap it neat."),
        ("blue", "**Share it**\n\nClick **Share**, then **Copy link** and send it. Friends join in their browser."),
        ("green", "**Connect ideas**\n\nSelect a note and click a **+** beside it to add a connected card."),
        ("purple", "**Find anything**\n\n`Ctrl K` runs any command. Press `?` to see every shortcut."),
    ];
    for (index, (color, text)) in tips.iter().enumerate() {
        add(json!({ "type": "note", "x": 110 + index as i64 * 330, "y": 230, "w": 300, "h": 220, "props": { "color": color }, "text": text }));
    }
    add(json!({ "type": "text", "x": 110, "y": 490, "w": 1100, "h": 50, "text": "## Run, calculate and plot" }));
    add(json!({ "type": "code", "x": 110, "y": 560, "w": 520, "h": 330, "props": { "lang": "javascript" },
        "text": "// Ctrl+Enter runs this for real.\nconst squares = [1, 2, 3, 4, 5].map((n) => n ** 2);\nconsole.log('squares', squares);\nsquares.reduce((a, b) => a + b, 0);" }));
    add(json!({ "type": "math", "x": 660, "y": 560, "w": 520, "h": 330,
        "text": "# Sum of the first n squares\nn = 5\ntotal = n * (n + 1) * (2 * n + 1) / 6" }));
    add(json!({ "type": "plot", "x": 1210, "y": 560, "w": 520, "h": 330,
        "text": "a = 1\nf(x) = a x^2\nx: -6..6\ny: -2..30" }));
    board
}

/// Everything about a card that search should look through.
pub fn searchable_text(object: &Value) -> String {
    fn push<'a>(parts: &mut Vec<&'a str>, value: Option<&'a Value>) {
        if let Some(text) = value.and_then(Value::as_str).filter(|text| !text.is_empty()) {
            parts.push(text);
        }
    }
    let props = object.get("props");
    let mut parts: Vec<&str> = Vec::new();
    push(&mut parts, object.get("text"));
    push(&mut parts, props.and_then(|p| p.get("pdfText")));
    push(&mut parts, props.and_then(|p| p.get("recognizedText")));
    if let Some(clips) = props.and_then(|p| p.get("audioClips")).and_then(Value::as_array) {
        for clip in clips {
            push(&mut parts, clip.get("transcript"));
        }
    }
    parts.join("\n")
}

fn field<'a>(object: &'a Value, key: &str) -> Option<&'a str> {
    object.get(key).and_then(Value::as_str)
}
fn num(object: &Value, key: &str) -> f64 {
    object.get(key).and_then(Value::as_f64).unwrap_or(f64::NAN)
}

/// Plain-text rendering of a board, for agents and for "copy as markdown".
pub fn board_to_markdown(board: &Board) -> String {
    let mut objects: Vec<&Value> = board.objects.values().map(|value| value.as_ref()).collect();
    objects.sort_by(|a, b| {
        // Missing positions (a damaged file) count as 0: sorting needs one consistent order.
        let at = |o: &Value, key: &str| o.get(key).and_then(Value::as_f64).unwrap_or(0.0) + 0.0;
        at(a, "y").total_cmp(&at(b, "y")).then_with(|| at(a, "x").total_cmp(&at(b, "x")))
    });
    let kind = |o: &Value| field(o, "type").unwrap_or("").to_string();
    let frames: Vec<&Value> = objects.iter().copied().filter(|o| kind(o) == "frame").collect();
    let in_frame = |o: &Value, f: &Value| {
        num(o, "x") >= num(f, "x") && num(o, "y") >= num(f, "y") && num(o, "x") <= num(f, "x") + num(f, "w") && num(o, "y") <= num(f, "y") + num(f, "h")
    };
    let fence = "```";
    let describe = |o: &Value| -> String {
        let id = o.get("id").map(js_string).unwrap_or_default();
        let kind = kind(o);
        let text = o.get("text").map(js_string).unwrap_or_default();
        let props = o.get("props");
        let prop = |key: &str| props.and_then(|p| p.get(key)).filter(|v| !v.is_null());
        match kind.as_str() {
            "code" => {
                let lang = prop("lang").map(js_string).unwrap_or_else(|| "javascript".into());
                let output = props.and_then(|p| p.get("output")).and_then(|o| o.get("text")).map(js_string).filter(|t| !t.is_empty());
                let output = output.map(|t| format!("\nOutput:\n{fence}\n{t}\n{fence}\n")).unwrap_or_default();
                format!("- **code ({lang})** `{id}`\n\n{fence}{lang}\n{text}\n{fence}\n{output}")
            }
            "math" | "plot" => format!("- **{kind}** `{id}`\n\n{fence}\n{text}\n{fence}\n"),
            "arrow" => {
                let from = prop("from").map(|v| format!("from {}", js_string(v))).unwrap_or_default();
                let to = prop("to").map(|v| format!("to {}", js_string(v))).unwrap_or_default();
                format!("- **arrow** `{id}` {from} {to}")
            }
            "comment" => {
                let thread = prop("thread").and_then(Value::as_array).map(|messages| {
                    messages.iter().map(|m| format!("{}: {}", m.get("author").map(js_string).unwrap_or_default(), m.get("text").map(js_string).unwrap_or_default())).collect::<Vec<_>>().join(" / ")
                });
                format!("- **comment** `{id}`: {}", thread.unwrap_or_default())
            }
            _ if text.is_empty() => format!("- **{kind}** `{id}` (empty)"),
            _ => format!("- **{kind}** `{id}`: {}", text.replace('\n', " ")),
        }
    };
    let mut lines = vec![format!("# {}", board.name), String::new()];
    for frame in &frames {
        let title = field(frame, "text").filter(|t| !t.is_empty()).unwrap_or("Frame");
        lines.push(format!("## {title} `{}`", frame.get("id").map(js_string).unwrap_or_default()));
        lines.push(String::new());
        for o in &objects {
            if !std::ptr::eq(*o, *frame) && kind(o) != "frame" && in_frame(o, frame) {
                lines.push(describe(o));
            }
        }
        lines.push(String::new());
    }
    let loose: Vec<&Value> = objects.iter().copied().filter(|o| kind(o) != "frame" && !frames.iter().any(|f| in_frame(o, f))).collect();
    if !loose.is_empty() {
        if !frames.is_empty() {
            lines.push("## Outside frames".into());
            lines.push(String::new());
        }
        lines.extend(loose.iter().map(|o| describe(o)));
    }
    let ink = board.strokes.len();
    if ink > 0 {
        lines.push(String::new());
        lines.push(format!("_{ink} handwritten stroke{} not shown._", if ink == 1 { "" } else { "s" }));
    }
    lines.join("\n")
}
