//! Tool definitions, input validation and pure board-edit planning shared by the
//! assistant and the MCP server. Nothing here touches the store, so it can be
//! tested on its own.
use super::cards::{self, SHAPES};
use crate::model::{Board, Entities};
use crate::now_ms;
use serde_json::{json, Map, Value};
use std::sync::Arc;

pub const OBJECT_TYPES: &[&str] = &["note", "text", "code", "math", "plot", "shape", "frame", "kanban", "table", "comment"];
pub const AI_TYPES: &[&str] = &["note", "text", "code", "math", "plot", "shape", "frame", "kanban", "table"];
pub const COLORS: &[&str] = &["yellow", "blue", "green", "pink", "purple", "plain"];
pub const LAYOUTS: &[&str] = &["grid", "row", "column", "tree"];

const DRAFT: &str = "http://json-schema.org/draft-07/schema#";

const CARD_TEXT: &str = "Types: note and text (Markdown with $LaTeX$ math), code (javascript or python; runs for real), math (one expression per line, evaluated and typeset; supports f(x) = ... definitions), plot (graphs `f(x) = ...` or `y = ...` lines, curves in x and y such as `x^2 + y^2 = 9`, and points such as `(2, 3)`; `a = 2` lines become sliders; `x: -5..5` sets the range), shape (a box of the given `shape` with text in it, for flowcharts), frame (a titled area; its text is the title), kanban (column names as `## To do`, cards under them as `- [ ] text` or `- [x] text`), table (a Markdown table).";

/// The tools that change cards, described once for the assistant and for MCP.
fn edit_tools() -> Vec<(&'static str, &'static str, String, Value, &'static [&'static str])> {
    let number = || json!({ "type": "number", "minimum": -1_000_000, "maximum": 1_000_000 });
    let size = || json!({ "type": "number", "minimum": 24, "maximum": 4000 });
    let text = || json!({ "type": "string", "maxLength": 20000 });
    let id = |about: &str| json!({ "type": "string", "description": about });
    let near = || id("Id of a card to place this next to, in free space.");
    let frame = || id("Id of a frame to place this inside, in free space.");
    let color = || json!({ "type": "string", "enum": COLORS });
    let version = || id("The card's version from read_board. When given, text that somebody changed since is not overwritten.");
    let change = || {
        json!({
            "objectId": { "type": "string" },
            "text": text(), "x": number(), "y": number(), "w": size(), "h": size(),
            "color": color(),
            "shape": { "type": "string", "enum": SHAPES },
            "version": version()
        })
    };
    vec![
        ("add_object", "Add board object", format!("Add an object to the board. {CARD_TEXT} Leave x, y and h out: the card then lands in free space, as tall as its text needs."), json!({
            "type": { "type": "string" },
            "text": text(), "x": number(), "y": number(), "w": size(), "h": size(),
            "lang": { "type": "string", "enum": ["javascript", "python"] },
            "color": color(),
            "shape": { "type": "string", "enum": SHAPES },
            "near": near(), "frame": frame()
        }), &["type"]),
        ("update_object", "Update board object", "Change the text, colour, position, or size of an existing object. The text replaces the old text as a whole; a kanban or table card takes the same form as when adding one. Text for a comment is added as a reply.".into(), change(), &["objectId"]),
        ("update_objects", "Update several objects", "Change several objects in one step, for example to move or recolour many cards at once.".into(), json!({
            "updates": { "type": "array", "minItems": 1, "maxItems": 100, "items": { "type": "object", "properties": change(), "required": ["objectId"], "additionalProperties": false } }
        }), &["updates"]),
        ("delete_object", "Delete board object", "Remove an object from a board.".into(), json!({ "objectId": { "type": "string" } }), &["objectId"]),
        ("connect_cards", "Connect cards", "Connect two cards with an arrow. The arrow stays attached and follows both cards when they move. Connecting the same two cards again changes the existing arrow.".into(), json!({
            "from": { "type": "string" }, "to": { "type": "string" }, "text": text(), "color": color()
        }), &["from", "to"]),
        ("set_color", "Set card colour", "Change the colour of an existing card or arrow by id.".into(), json!({ "objectId": { "type": "string" }, "color": color() }), &["objectId", "color"]),
        ("add_cards", "Add several cards", format!("Add several objects to a board in one call, laid out without overlapping, in free space. {CARD_TEXT} Layouts: row, column, grid, or tree (cards with a parent index appear below their parent)."), json!({
            "cards": { "type": "array", "minItems": 1, "maxItems": 60 },
            "layout": { "type": "string", "enum": LAYOUTS },
            "connect": { "type": "boolean", "description": "Draw arrows: from parent to child in a tree, otherwise from each card to the next." },
            "near": near(), "frame": frame()
        }), &["cards"]),
        ("arrange_cards", "Arrange cards", "Tidy existing cards: line them up without overlapping, starting where they are now. Layouts: row, column, grid, or tree (follows the arrows between them). Cards are laid out in the order given.".into(), json!({
            "objectIds": { "type": "array", "minItems": 2, "maxItems": 200, "items": { "type": "string" } },
            "layout": { "type": "string", "enum": LAYOUTS },
            "gap": { "type": "number", "minimum": 0, "maximum": 1000 }
        }), &["objectIds", "layout"]),
    ]
}

fn with_types(mut properties: Value, types: &[&str]) -> Value {
    if properties.get("type").is_some() {
        properties["type"] = json!({ "type": "string", "enum": types });
    }
    if properties.get("cards").is_some() {
        properties["cards"]["items"] = card_schema(types);
    }
    properties
}

pub fn ai_tools() -> Vec<Value> {
    let mut tools: Vec<Value> = edit_tools()
        .into_iter()
        .map(|(name, _, about, mut properties, required)| {
            // The server remembers by itself what this assistant has read.
            if let Some(fields) = properties.as_object_mut() {
                fields.remove("version");
            }
            if let Some(fields) = properties.pointer_mut("/updates/items/properties").and_then(Value::as_object_mut) {
                fields.remove("version");
            }
            let required = if name == "add_object" { &["type", "text"][..] } else { required };
            json!({ "name": name, "description": about, "input_schema": { "type": "object", "properties": with_types(properties, AI_TYPES), "required": required } })
        })
        .collect();
    tools.push(json!({
        "name": "read_board",
        "description": "Read the board again: after making changes, or with objectIds to read long cards in full.",
        "input_schema": { "type": "object", "properties": { "objectIds": { "type": "array", "maxItems": 100, "items": { "type": "string" } } } }
    }));
    tools
}

fn card_schema(types: &[&str]) -> Value {
    json!({
        "type": "object",
        "properties": {
            "type": { "type": "string", "enum": types },
            "text": { "type": "string", "maxLength": 20000 },
            "w": { "type": "number", "minimum": 24, "maximum": 4000 },
            "h": { "type": "number", "minimum": 24, "maximum": 4000 },
            "lang": { "type": "string", "enum": ["javascript", "python"] },
            "color": { "type": "string", "enum": COLORS },
            "shape": { "type": "string", "enum": SHAPES },
            "parent": { "type": "integer", "minimum": 0 }
        },
        "required": ["type"]
    })
}

fn schema(properties: Value, required: &[&str]) -> Value {
    let is_empty = properties.as_object().is_some_and(Map::is_empty);
    let mut map = Map::new();
    map.insert("type".into(), json!("object"));
    map.insert("properties".into(), properties);
    if !required.is_empty() {
        map.insert("required".into(), json!(required));
    }
    if !is_empty {
        map.insert("additionalProperties".into(), json!(false));
    }
    map.insert("$schema".into(), json!(DRAFT));
    Value::Object(map)
}

fn tool(name: &str, title: &str, description: &str, schema: Value, annotations: Value) -> Value {
    json!({
        "name": name,
        "title": title,
        "description": description,
        "inputSchema": schema,
        "annotations": annotations,
        "execution": { "taskSupport": "forbidden" }
    })
}

const WHICH: &str = "Id from list_boards. May be left out only when there is a single board.";

/// The MCP tool list.
pub fn mcp_tools() -> Vec<Value> {
    let read = json!({ "readOnlyHint": true, "openWorldHint": false });
    let write = json!({ "destructiveHint": false, "openWorldHint": false });
    let destructive = json!({ "destructiveHint": true, "openWorldHint": false });
    let mut tools = vec![
        tool("list_boards", "List boards", "List every board and folder in this Quanta workspace, newest first.", schema(json!({}), &[]), read.clone()),
        tool(
            "read_board",
            "Read board",
            "Read a board: every card with its id, type, position, size, colour, version and text, in reading order. Defaults to the most recently edited board. Large boards come in parts; the answer says how to go on.",
            schema(json!({
                "boardId": { "type": "string" },
                "objectIds": { "type": "array", "maxItems": 100, "items": { "type": "string" }, "description": "Read only these cards, with long text in full." },
                "frame": { "type": "string", "description": "Read only the cards inside this frame." },
                "skip": { "type": "integer", "minimum": 0, "description": "Leave out this many cards from the start, to read the next part." }
            }), &[]),
            read.clone(),
        ),
        tool("create_board", "Create board", "Create a new empty board in the workspace.", schema(json!({
            "name": { "type": "string", "minLength": 1, "maxLength": 120 },
            "folderId": { "type": "string" }
        }), &["name"]), write.clone()),
        tool("search_boards", "Search boards", "Full-text search across every board's objects in this workspace.", schema(json!({
            "query": { "type": "string", "minLength": 1, "maxLength": 200 }
        }), &["query"]), read.clone()),
        tool("undo_last_change", "Undo last change", "Take back your own last change to a board, deletions included. What somebody changed since stays. Call it again to go further back.", schema(json!({
            "boardId": { "type": "string", "description": WHICH }
        }), &[]), write.clone()),
    ];
    for (name, title, about, properties, required) in edit_tools() {
        let mut fields = Map::new();
        fields.insert("boardId".into(), json!({ "type": "string", "description": WHICH }));
        fields.extend(with_types(properties, OBJECT_TYPES).as_object().cloned().unwrap_or_default());
        let hint = if name == "delete_object" { &destructive } else { &write };
        tools.push(tool(name, title, &about, schema(Value::Object(fields), required), hint.clone()));
    }
    tools.push(tool(
        "get_selection",
        "Get selection",
        "What the person has selected on the board right now: the cards, with their text, and a picture of any handwriting so that you can read it. \"This\", \"here\" and \"my work\" mean this. Call it first when they point at something. It is empty unless they have the board open with something selected.",
        schema(json!({ "boardId": { "type": "string", "description": "Leave out to use the board they selected on most recently." } }), &[]),
        read,
    ));
    tools
}

#[derive(Debug, Clone, Default)]
struct ValidateOpts {
    reject_unknown: bool,
    ai_rules: bool,
    apply_defaults: bool,
}

fn enum_text(values: &[Value]) -> String {
    values.iter().map(enum_item).collect::<Vec<_>>().join(", ")
}

fn enum_item(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn is_wh(path: &str) -> bool {
    let tail = path.rsplit('.').next().unwrap_or(path);
    tail == "w" || tail == "h"
}

fn number_limit_error(path: &str, schema: &Value) -> String {
    if let (Some(min), Some(max)) = (schema.get("minimum").and_then(Value::as_f64), schema.get("maximum").and_then(Value::as_f64))
    {
        return format!("\"{path}\" must be between {min} and {max}");
    }
    format!("\"{path}\" is out of range")
}

fn validate_value(schema: &Value, value: &Value, path: &str, opts: &ValidateOpts) -> Result<Value, String> {
    let kind = schema.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "object" => {
            let Some(object) = value.as_object() else {
                if path.is_empty() {
                    return Err("Tool input was not an object".into());
                }
                return Err(format!("\"{path}\" must be an object"));
            };
            let properties = schema.get("properties").and_then(Value::as_object);
            if opts.reject_unknown {
                for key in object.keys() {
                    if !properties.is_some_and(|p| p.contains_key(key)) {
                        let known: Vec<&str> = properties.into_iter().flat_map(|p| p.keys().map(String::as_str)).collect();
                        return Err(if known.is_empty() { format!("Unknown field \"{key}\"") } else { format!("Unknown field \"{key}\". Known fields: {}", known.join(", ")) });
                    }
                }
            }
            if let Some(required) = schema.get("required").and_then(Value::as_array) {
                for key in required.iter().filter_map(Value::as_str) {
                    if !object.contains_key(key) {
                        if path.is_empty() {
                            return Err(format!("Missing required field \"{key}\""));
                        }
                        return Err(format!("Missing required field \"{path}.{key}\""));
                    }
                }
            }
            let mut out = Map::new();
            if let Some(props) = properties {
                for (key, prop_schema) in props {
                    let child_path = if path.is_empty() { key.clone() } else { format!("{path}.{key}") };
                    match object.get(key) {
                        Some(child) => {
                            let cleaned = validate_value(prop_schema, child, &child_path, opts)?;
                            out.insert(key.clone(), cleaned);
                        }
                        None => {
                            if opts.apply_defaults && let Some(default) = prop_schema.get("default") {
                                out.insert(key.clone(), default.clone());
                            }
                        }
                    }
                }
            }
            Ok(Value::Object(out))
        }
        "string" => {
            let Some(text) = value.as_str() else {
                return Err(format!("\"{path}\" must be a string"));
            };
            if let Some(values) = schema.get("enum").and_then(Value::as_array)
                && !values.iter().any(|v| v.as_str() == Some(text))
            {
                return Err(format!("\"{path}\" must be one of {}", enum_text(values)));
            }
            let length = text.chars().count();
            if let Some(max) = schema.get("maxLength").and_then(Value::as_u64)
                && length as u64 > max
            {
                return Err(format!("\"{path}\" is too long"));
            }
            if opts.ai_rules && length > 20000 {
                return Err(format!("\"{path}\" is too long"));
            }
            Ok(Value::String(text.to_string()))
        }
        "number" | "integer" => {
            let Some(number) = value.as_f64() else {
                return Err(format!("\"{path}\" must be a finite number"));
            };
            if kind == "integer" && number.fract() != 0.0 {
                return Err(format!("\"{path}\" must be an integer"));
            }
            if let Some(min) = schema.get("minimum").and_then(Value::as_f64)
                && number < min
            {
                return Err(number_limit_error(path, schema));
            }
            if let Some(max) = schema.get("maximum").and_then(Value::as_f64)
                && number > max
            {
                return Err(number_limit_error(path, schema));
            }
            if opts.ai_rules && (path == "w" || path == "h" || is_wh(path)) && !(24.0..=4000.0).contains(&number) {
                return Err(format!("\"{path}\" must be between 24 and 4000"));
            }
            Ok(value.clone())
        }
        "array" => {
            let Some(items) = value.as_array() else {
                return Err(format!("\"{path}\" must be an array"));
            };
            if let Some(min) = schema.get("minItems").and_then(Value::as_u64)
                && (items.len() as u64) < min
            {
                return Err(format!("\"{path}\" must have at least {min} items"));
            }
            if let Some(max) = schema.get("maxItems").and_then(Value::as_u64)
                && (items.len() as u64) > max
            {
                return Err(format!("\"{path}\" must have at most {max} items"));
            }
            let item_schema = schema.get("items").unwrap_or(&Value::Null);
            let mut out = Vec::with_capacity(items.len());
            for (index, item) in items.iter().enumerate() {
                let item_path = format!("{path}[{index}]");
                out.push(validate_value(item_schema, item, &item_path, opts)?);
            }
            Ok(Value::Array(out))
        }
        "boolean" => match value {
            Value::Bool(_) => Ok(value.clone()),
            _ => Err(format!("\"{path}\" must be a boolean")),
        },
        _ => {
            if value.is_object() {
                validate_value(&json!({ "type": "object", "properties": schema.get("properties").cloned().unwrap_or(json!({})) }), value, path, opts)
            } else {
                Ok(value.clone())
            }
        }
    }
}

/// Assistant tool input validation, with the exact error wording of 0.14.
/// Returns None when the input is valid.
pub fn validate(name: &str, input: &Value) -> Option<String> {
    if !input.is_object() {
        return Some("Tool input was not an object".into());
    }
    let Some(tool) = ai_tools().into_iter().find(|t| t.get("name").and_then(Value::as_str) == Some(name)) else {
        return Some(format!("Unknown tool {name}"));
    };
    let schema = tool.get("input_schema").cloned().unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
    let opts = ValidateOpts { reject_unknown: true, ai_rules: true, apply_defaults: false };
    validate_value(&schema, input, "", &opts).err()
}

/// Validate MCP tool arguments against the published schema. A misspelled name is an error:
/// dropping it would change something other than what was asked for, and call it a success.
pub fn validate_mcp_args(name: &str, arguments: &Value) -> Result<Value, String> {
    let Some(tool) = mcp_tools().into_iter().find(|t| t.get("name").and_then(Value::as_str) == Some(name)) else {
        return Err(format!("Tool {name} not found"));
    };
    let schema = tool.get("inputSchema").cloned().unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
    let opts = ValidateOpts { reject_unknown: true, ai_rules: false, apply_defaults: true };
    validate_value(&schema, arguments, "", &opts)
}

pub fn is_write_tool(name: &str) -> bool {
    !matches!(name, "list_boards" | "read_board" | "search_boards" | "get_selection")
}

fn base36(mut value: u64) -> String {
    if value == 0 {
        return "0".into();
    }
    let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    while value > 0 {
        out.push(digits[(value % 36) as usize]);
        value /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_else(|_| "0".into())
}

pub fn uid(prefix: &str) -> String {
    let mut random = u64::from_le_bytes(crate::random_bytes::<8>());
    let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut trailers = String::with_capacity(5);
    for _ in 0..5 {
        trailers.push(digits[(random % 36) as usize] as char);
        random /= 36;
    }
    format!("{prefix}_{}{trailers}", base36(now_ms().max(0) as u64))
}

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn json_number(value: f64) -> Value {
    let rounded = js_round(value);
    if !rounded.is_finite() {
        return Value::from(0);
    }
    if rounded.fract() == 0.0 && rounded.abs() <= 9_007_199_254_740_991.0 {
        Value::from(rounded as i64)
    } else {
        serde_json::Number::from_f64(rounded).map(Value::Number).unwrap_or(Value::from(0))
    }
}

fn default_size(kind: &str) -> (f64, f64) {
    match kind {
        "note" => (220.0, 170.0),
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

fn string_value(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        _ => String::new(),
    }
}

fn make_object(input: &Value) -> Value {
    let now = now_ms();
    let kind = input.get("type").and_then(Value::as_str).unwrap_or("note").to_string();
    let (default_w, default_h) = card_size(input);
    let id = input
        .get("id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| uid(&kind.chars().take(2).collect::<String>()));
    let x = input.get("x").and_then(Value::as_f64).unwrap_or(0.0);
    let y = input.get("y").and_then(Value::as_f64).unwrap_or(0.0);
    let w = input.get("w").and_then(Value::as_f64).unwrap_or(default_w);
    let h = input.get("h").and_then(Value::as_f64).unwrap_or(default_h);
    let z = input
        .get("z")
        .and_then(Value::as_f64)
        .map(json_number)
        .unwrap_or_else(|| {
            if kind == "frame" {
                Value::from(-1000)
            } else {
                Value::from(now.max(0) % 10_000_000)
            }
        });
    let text = string_value(input.get("text"));
    let props = input
        .get("props")
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let author = input.get("author").and_then(Value::as_str).unwrap_or("").to_string();
    let mut object = Map::new();
    object.insert("id".into(), Value::String(id));
    object.insert("type".into(), Value::String(kind));
    object.insert("x".into(), json_number(x));
    object.insert("y".into(), json_number(y));
    object.insert("w".into(), json_number(w));
    object.insert("h".into(), json_number(h));
    object.insert("z".into(), z);
    object.insert("text".into(), Value::String(text));
    object.insert("props".into(), props);
    object.insert("author".into(), Value::String(author));
    object.insert("createdAt".into(), Value::from(now));
    object.insert("updatedAt".into(), Value::from(now));
    Value::Object(object)
}

fn number_field(object: &Value, key: &str) -> f64 {
    object.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

/// Free space to the right of every non-frame object, like mcp.mjs/ai.mjs.
pub fn next_slot(objects: &Entities) -> (f64, f64) {
    let mut right = f64::NEG_INFINITY;
    let mut top = f64::INFINITY;
    let mut any = false;
    for object in objects.values() {
        if object.get("type").and_then(Value::as_str) == Some("frame") {
            continue;
        }
        any = true;
        let x = number_field(object, "x");
        let y = number_field(object, "y");
        let w = number_field(object, "w");
        right = right.max(x + w);
        top = top.min(y);
    }
    if !any {
        (120.0, 120.0)
    } else {
        (right + 60.0, top)
    }
}

fn rect(object: &Value) -> (f64, f64, f64, f64) {
    (number_field(object, "x"), number_field(object, "y"), number_field(object, "w"), number_field(object, "h"))
}

/// Bounding box and flip flags for an arrow between two endpoints, matching arrows.js.
pub fn arrow_box(a: (f64, f64), b: (f64, f64)) -> (i64, i64, i64, i64, bool, bool) {
    let x = js_round(a.0.min(b.0)) as i64;
    let y = js_round(a.1.min(b.1)) as i64;
    let w = js_round((b.0 - a.0).abs()).max(1.0) as i64;
    let h = js_round((b.1 - a.1).abs()).max(1.0) as i64;
    (x, y, w, h, a.0 > b.0, a.1 > b.1)
}

#[derive(Debug, Clone)]
pub struct EditPlan {
    pub ops: Value,
    pub objects: Vec<Value>,
    pub deleted: Vec<String>,
}

fn objects_ops(objects: Vec<Value>) -> Value {
    let mut map = Map::new();
    for object in &objects {
        if let Some(id) = object.get("id").and_then(Value::as_str) {
            map.insert(id.to_string(), object.clone());
        }
    }
    let mut ops = Map::new();
    ops.insert("objects".into(), Value::Object(map));
    Value::Object(ops)
}

fn props_with(input: &Value) -> Value {
    let mut props = Map::new();
    if let Some(lang) = input.get("lang").and_then(Value::as_str) {
        props.insert("lang".into(), Value::String(lang.to_string()));
    }
    if let Some(color) = input.get("color").and_then(Value::as_str) {
        props.insert("color".into(), Value::String(color.to_string()));
    }
    if let Some(shape) = input.get("shape").filter(|_| input["type"] == "shape") {
        props.insert("kind".into(), shape.clone());
    }
    Value::Object(props)
}

/// One message in a comment thread.
fn message(author: &str, text: &str) -> Value {
    json!({ "author": author, "text": text, "at": now_ms() })
}

/// Give a card its text, in the form its type keeps it.
fn write_text(object: &mut Value, text: &str, author: &str) {
    let kind = object["type"].as_str().unwrap_or_default().to_string();
    let props = object.get("props").cloned().unwrap_or_else(|| json!({}));
    if kind == "comment" {
        // Writing back what was read changes nothing, as with every other card.
        if text.trim() == super::context::thread_text(&props).trim() {
            return;
        }
        let mut thread = props.get("thread").and_then(Value::as_array).cloned().unwrap_or_default();
        thread.push(message(author, text));
        object["props"] = props;
        object["props"]["thread"] = Value::Array(thread);
        return;
    }
    object["text"] = text.into();
    if let Some((props, text)) = cards::props_for(&kind, text, &props) {
        object["props"] = props;
        object["text"] = text.into();
    }
}

/// A new card from what the model asked for, at a given place.
fn new_card(input: &Value, at: (f64, f64), author: &str) -> Value {
    let mut build = Map::new();
    for key in ["type", "text", "w", "h"] {
        if let Some(value) = input.get(key) {
            build.insert(key.into(), value.clone());
        }
    }
    build.insert("x".into(), json!(at.0));
    build.insert("y".into(), json!(at.1));
    build.insert("props".into(), props_with(input));
    build.insert("author".into(), Value::String(author.to_string()));
    let mut object = make_object(&Value::Object(build));
    let text = string_value(input.get("text"));
    if object["type"] == "comment" {
        object["text"] = "".into();
    }
    if !text.is_empty() || matches!(object["type"].as_str(), Some("kanban" | "table")) {
        write_text(&mut object, &text, author);
    }
    object
}

pub fn plan_add_object(doc: &Board, input: &Value, author: &str) -> Result<EditPlan, String> {
    let slot = next_slot(&doc.objects);
    let field = |key: &str| input.get(key).and_then(Value::as_f64);
    let object = new_card(input, (field("x").unwrap_or(slot.0), field("y").unwrap_or(slot.1)), author);
    let ops = objects_ops(vec![object.clone()]);
    Ok(EditPlan { ops, objects: vec![object], deleted: Vec::new() })
}

/// The time of an edit to an existing object. A browser whose clock runs ahead may have
/// stamped it in the future; an edit made after seeing it must still be the newer one.
fn after(existing: &Value, now: i64) -> i64 {
    let seen = existing.get("updatedAt").and_then(Value::as_f64).unwrap_or(0.0);
    if seen >= now as f64 && seen < 9e15 { seen as i64 + 1 } else { now }
}

fn updated(doc: &Board, input: &Value, author: &str, now: i64) -> Result<Value, String> {
    let object_id = input.get("objectId").and_then(Value::as_str).unwrap_or("");
    let existing = doc.objects.get(object_id).filter(|o| o.is_object()).ok_or_else(|| error_missing(object_id))?;
    let mut object = existing.as_ref().clone();
    if let Some(text) = input.get("text") {
        if let Some(version) = input.get("version").and_then(Value::as_str)
            && version != cards::version(existing)
        {
            let says = existing.get("text").and_then(Value::as_str).unwrap_or("");
            return Err(format!("Somebody changed {object_id} since you read it, so nothing was replaced. It is now version {} and says:\n{says}", cards::version(existing)));
        }
        write_text(&mut object, &string_value(Some(text)), author);
    }
    for key in ["x", "y", "w", "h"] {
        if let Some(value) = input.get(key).and_then(Value::as_f64) {
            object[key] = json_number(value);
        }
    }
    for (key, prop) in [("color", "color"), ("shape", "kind")] {
        let Some(value) = input.get(key) else { continue };
        if key == "shape" && object["type"] != "shape" {
            return Err(format!("{object_id} is a {}, not a shape", object["type"].as_str().unwrap_or("card")));
        }
        if !object["props"].is_object() {
            object["props"] = json!({});
        }
        object["props"][prop] = value.clone();
    }
    if &object == existing.as_ref() && ["text", "x", "y", "w", "h", "color", "shape"].iter().all(|key| input.get(key).is_none()) {
        return Err("Say what to change: text, x, y, w, h, color or shape".into());
    }
    object["updatedAt"] = Value::from(after(existing, now));
    Ok(object)
}

/// Save changed cards, and the arrows attached to those that moved.
fn plan_changed(doc: &Board, mut objects: Vec<Value>, now: i64) -> EditPlan {
    let moved: Vec<Value> = objects.iter().filter(|o| doc.objects.get(o["id"].as_str().unwrap_or("")).is_some_and(|old| rect(old) != rect(o))).cloned().collect();
    for mut arrow in cards::rerouted(doc, &moved) {
        if objects.iter().all(|o| o["id"] != arrow["id"]) {
            arrow["updatedAt"] = Value::from(after(&arrow, now));
            objects.push(arrow);
        }
    }
    EditPlan { ops: objects_ops(objects.clone()), objects, deleted: Vec::new() }
}

pub fn plan_update_object(doc: &Board, input: &Value, now: i64) -> Result<EditPlan, String> {
    Ok(plan_changed(doc, vec![updated(doc, input, "assistant", now)?], now))
}

pub fn plan_update_objects(doc: &Board, input: &Value, author: &str, now: i64) -> Result<EditPlan, String> {
    let updates = input.get("updates").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    let mut objects: Vec<Value> = Vec::new();
    for (index, update) in updates.iter().enumerate() {
        let object = updated(doc, update, author, now).map_err(|error| format!("updates[{index}]: {error}. Nothing was changed."))?;
        if objects.iter().any(|o| o["id"] == object["id"]) {
            return Err(format!("updates[{index}]: {} is listed twice. Nothing was changed.", object["id"]));
        }
        objects.push(object);
    }
    Ok(plan_changed(doc, objects, now))
}

pub fn plan_arrange(doc: &Board, input: &Value, now: i64) -> Result<EditPlan, String> {
    let mut ids: Vec<&str> = Vec::new();
    for id in input.get("objectIds").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        let card = doc.objects.get(id).ok_or_else(|| error_missing(id))?;
        // Arrows follow their cards; a frame is the paper under them.
        if !ids.contains(&id) && !matches!(card["type"].as_str(), Some("arrow" | "frame")) {
            ids.push(id);
        }
    }
    if ids.is_empty() {
        return Err("Name at least two cards. Frames and arrows cannot be arranged.".into());
    }
    let layout = input.get("layout").and_then(Value::as_str).unwrap_or("grid");
    let gap = input.get("gap").and_then(Value::as_f64).unwrap_or(40.0);
    let mut parents: Vec<Option<usize>> = vec![None; ids.len()];
    if layout == "tree" {
        (ids, parents) = follow_arrows(doc, &ids);
    }
    let card = |id: &str| doc.objects[id].as_ref();
    let cards: Vec<Value> = ids.iter().zip(&parents).map(|(id, parent)| json!({ "type": "note", "w": number_field(card(id), "w"), "h": number_field(card(id), "h"), "parent": parent })).collect();
    let left = ids.iter().map(|id| number_field(card(id), "x")).fold(f64::INFINITY, f64::min);
    let top = ids.iter().map(|id| number_field(card(id), "y")).fold(f64::INFINITY, f64::min);
    let places = if layout == "tree" { layout_forest(&cards, (left, top), gap)? } else { layout_positions(&cards, layout, (left, top), gap)? };
    let objects = ids
        .iter()
        .zip(places)
        .map(|(id, (x, y))| {
            let mut object = card(id).clone();
            object["x"] = json_number(x);
            object["y"] = json_number(y);
            object["updatedAt"] = Value::from(after(card(id), now));
            object
        })
        .collect();
    Ok(plan_changed(doc, objects, now))
}

/// Cards in an order where each comes after the one an arrow leads from, with that one's index.
fn follow_arrows<'a>(doc: &'a Board, ids: &[&'a str]) -> (Vec<&'a str>, Vec<Option<usize>>) {
    let arrows: Vec<(&str, &str)> = doc
        .objects
        .values()
        .filter(|o| o["type"] == "arrow")
        .filter_map(|o| Some((o["props"]["from"].as_str()?, o["props"]["to"].as_str()?)))
        .filter(|(from, to)| from != to && ids.contains(from) && ids.contains(to))
        .collect();
    let (mut order, mut parents): (Vec<&str>, Vec<Option<usize>>) = (Vec::new(), Vec::new());
    // First those nothing leads to, then whatever is left when arrows run in a circle.
    let starts = ids.iter().filter(|id| !arrows.iter().any(|(_, to)| to == *id)).chain(ids);
    for start in starts {
        if order.contains(start) {
            continue;
        }
        let mut next = order.len();
        order.push(start);
        parents.push(None);
        while next < order.len() {
            let here = order[next];
            for (_, to) in arrows.iter().filter(|(from, _)| *from == here) {
                if let Some(to) = ids.iter().find(|id| *id == to).filter(|id| !order.contains(id)) {
                    order.push(to);
                    parents.push(Some(next));
                }
            }
            next += 1;
        }
    }
    (order, parents)
}

pub fn plan_delete_object(doc: &Board, input: &Value, now: i64) -> Result<EditPlan, String> {
    let object_id = input.get("objectId").and_then(Value::as_str).unwrap_or("");
    let Some(existing) = doc.objects.get(object_id) else {
        return Err(format!("No object {object_id}"));
    };
    let mut deleted = Map::new();
    deleted.insert(object_id.to_string(), Value::from(after(existing, now)));
    let mut ops = Map::new();
    ops.insert("deleted".into(), Value::Object(deleted));
    Ok(EditPlan { ops: Value::Object(ops), objects: Vec::new(), deleted: vec![object_id.to_string()] })
}

fn error_missing(id: &str) -> String {
    format!("No object {id}")
}

pub fn plan_connect_cards(doc: &Board, input: &Value, author: &str) -> Result<EditPlan, String> {
    let from_id = input.get("from").and_then(Value::as_str).unwrap_or("");
    let to_id = input.get("to").and_then(Value::as_str).unwrap_or("");
    let from = doc.objects.get(from_id).map(Arc::as_ref).ok_or_else(|| error_missing(from_id))?;
    let to = doc.objects.get(to_id).map(Arc::as_ref).ok_or_else(|| error_missing(to_id))?;
    if from_id == to_id {
        return Err("Choose two different cards".into());
    }
    // Asking twice, or again because the answer got lost, must not draw a second arrow.
    let same = |o: &&Arc<Value>| o["type"] == "arrow" && o["props"]["from"] == from_id && o["props"]["to"] == to_id;
    if let Some(existing) = doc.objects.values().find(same) {
        let mut object = existing.as_ref().clone();
        if let Some(text) = input.get("text") {
            object["text"] = text.clone();
        }
        if let Some(color) = input.get("color") {
            object["props"]["color"] = color.clone();
        }
        object["updatedAt"] = Value::from(after(existing, now_ms()));
        return Ok(EditPlan { ops: objects_ops(vec![object.clone()]), objects: vec![object], deleted: Vec::new() });
    }
    let mut props = Map::new();
    props.insert("from".into(), Value::String(from_id.to_string()));
    props.insert("to".into(), Value::String(to_id.to_string()));
    if let Some(color) = input.get("color").and_then(Value::as_str) {
        props.insert("color".into(), Value::String(color.to_string()));
    }
    let build = json!({
        "type": "arrow",
        "text": string_value(input.get("text")),
        "props": Value::Object(props),
        "author": author
    });
    let mut object = make_object(&build);
    cards::route(&mut object, from, to);
    let ops = objects_ops(vec![object.clone()]);
    Ok(EditPlan { ops, objects: vec![object], deleted: Vec::new() })
}

pub fn plan_set_color(doc: &Board, input: &Value, now: i64) -> Result<EditPlan, String> {
    let object_id = input.get("objectId").and_then(Value::as_str).unwrap_or("");
    let color = input.get("color").and_then(Value::as_str).unwrap_or("");
    let Some(existing) = doc.objects.get(object_id) else {
        return Err(format!("No object {object_id}"));
    };
    let mut object = existing.as_ref().clone();
    let Some(map) = object.as_object_mut() else {
        return Err(format!("No object {object_id}"));
    };
    let props = map.entry("props").or_insert_with(|| json!({}));
    if !props.is_object() {
        *props = json!({});
    }
    if let Some(props_map) = props.as_object_mut() {
        props_map.insert("color".into(), Value::String(color.to_string()));
    }
    map.insert("updatedAt".into(), Value::from(after(existing, now)));
    let updated = Value::Object(map.clone());
    let ops = objects_ops(vec![updated.clone()]);
    Ok(EditPlan { ops, objects: vec![updated], deleted: Vec::new() })
}

fn card_size(card: &Value) -> (f64, f64) {
    let kind = card.get("type").and_then(Value::as_str).unwrap_or("note");
    let text = card.get("text").and_then(Value::as_str).unwrap_or("");
    let (default_w, default_h) = cards::natural_size(kind, text).unwrap_or_else(|| default_size(kind));
    let letters = text.chars().count();
    let w = card.get("w").and_then(Value::as_f64).unwrap_or(match kind {
        "note" if letters > 500 => 420.0,
        "note" if letters > 160 => 320.0,
        "text" if letters > 300 => 460.0,
        _ => default_w,
    });
    let h = card.get("h").and_then(Value::as_f64).unwrap_or_else(|| text_height(kind, text, w).max(default_h).min(1200.0).ceil());
    (w, h)
}

/// About how tall a card of this width must be to show its text without scrolling.
fn text_height(kind: &str, text: &str, w: f64) -> f64 {
    let lines = |letter: f64, inset: f64| -> f64 { text.lines().map(|line| (line.chars().count() as f64 * letter / (w - inset).max(40.0)).ceil().max(1.0)).sum() };
    match kind {
        "note" | "text" => {
            // Headings and display formulas are taller than a line of text.
            let tall = text.lines().filter(|line| line.starts_with('#')).count() + text.matches("$$").count() / 2 + text.matches("\\frac").count();
            lines(7.4, 32.0) * 22.0 + tall as f64 * 16.0 + 52.0
        }
        "math" => text.lines().count() as f64 * 44.0 + 48.0,
        "code" => text.lines().count() as f64 * 20.0 + 130.0,
        _ => 0.0,
    }
}

/// Lay out cards without overlap. `anchor` is the top-left origin of the block.
pub fn layout_positions(cards: &[Value], layout: &str, anchor: (f64, f64), gap: f64) -> Result<Vec<(f64, f64)>, String> {
    let sizes: Vec<(f64, f64)> = cards.iter().map(card_size).collect();
    match layout {
        "row" => {
            let mut x = anchor.0;
            let mut out = Vec::with_capacity(cards.len());
            for (w, _) in &sizes {
                out.push((js_round(x), js_round(anchor.1)));
                x += w + gap;
            }
            Ok(out)
        }
        "column" => {
            let mut y = anchor.1;
            let mut out = Vec::with_capacity(cards.len());
            for (_, h) in &sizes {
                out.push((js_round(anchor.0), js_round(y)));
                y += h + gap;
            }
            Ok(out)
        }
        "grid" => {
            let count = cards.len().max(1);
            let cols = (count as f64).sqrt().ceil().max(1.0) as usize;
            let cell_w = sizes.iter().map(|(w, _)| *w).fold(0.0_f64, f64::max) + gap;
            let cell_h = sizes.iter().map(|(_, h)| *h).fold(0.0_f64, f64::max) + gap;
            let mut out = Vec::with_capacity(cards.len());
            for index in 0..cards.len() {
                let col = index % cols;
                let row = index / cols;
                out.push((js_round(anchor.0 + col as f64 * cell_w), js_round(anchor.1 + row as f64 * cell_h)));
            }
            Ok(out)
        }
        "tree" => layout_tree(cards, &sizes, anchor, gap),
        other => Err(format!("Unknown layout {other}")),
    }
}

fn layout_tree(cards: &[Value], sizes: &[(f64, f64)], anchor: (f64, f64), gap: f64) -> Result<Vec<(f64, f64)>, String> {
    tree_places(cards, sizes, anchor, gap, true)
}

/// Like the tree layout, but cards without a parent stay roots of their own.
fn layout_forest(cards: &[Value], anchor: (f64, f64), gap: f64) -> Result<Vec<(f64, f64)>, String> {
    let sizes: Vec<(f64, f64)> = cards.iter().map(card_size).collect();
    tree_places(cards, &sizes, anchor, gap, false)
}

fn tree_places(cards: &[Value], sizes: &[(f64, f64)], anchor: (f64, f64), gap: f64, join: bool) -> Result<Vec<(f64, f64)>, String> {
    let n = cards.len();
    if n == 0 {
        return Ok(Vec::new());
    }
    let mut parents: Vec<Option<usize>> = vec![None; n];
    for (index, card) in cards.iter().enumerate() {
        let explicit = card.get("parent").and_then(Value::as_i64);
        if let Some(parent) = explicit {
            if parent < 0 || parent as usize >= index {
                return Err(format!("cards[{index}].parent must refer to an earlier card"));
            }
            parents[index] = Some(parent as usize);
        } else if join && index > 0 {
            parents[index] = Some((index - 1) / 2);
        }
    }
    let mut children: Vec<Vec<usize>> = vec![Vec::new(); n];
    for (index, parent) in parents.iter().enumerate() {
        if let Some(parent) = parent {
            children[*parent].push(index);
        }
    }
    let mut depth = vec![0usize; n];
    for index in 1..n {
        if let Some(parent) = parents[index] {
            depth[index] = depth[parent] + 1;
        }
    }
    let mut slot = vec![0.0f64; n];
    let mut next_leaf = 0usize;
    fn place(node: usize, children: &[Vec<usize>], slot: &mut [f64], next_leaf: &mut usize) -> (f64, f64) {
        if children[node].is_empty() {
            let leaf = *next_leaf as f64;
            *next_leaf += 1;
            slot[node] = leaf;
            return (leaf, leaf);
        }
        let mut first = f64::INFINITY;
        let mut last = f64::NEG_INFINITY;
        for child in &children[node] {
            let (lo, hi) = place(*child, children, slot, next_leaf);
            first = first.min(lo);
            last = last.max(hi);
        }
        slot[node] = (first + last) / 2.0;
        (first, last)
    }
    let mut roots: Vec<usize> = (0..n).filter(|index| parents[*index].is_none()).collect();
    if roots.is_empty() {
        roots.push(0);
    }
    for root in roots {
        place(root, &children, &mut slot, &mut next_leaf);
    }
    let max_w = sizes.iter().map(|(w, _)| *w).fold(0.0_f64, f64::max) + gap;
    let max_h = sizes.iter().map(|(_, h)| *h).fold(0.0_f64, f64::max) + gap;
    Ok((0..n)
        .map(|index| {
            (
                js_round(anchor.0 + slot[index] * max_w),
                js_round(anchor.1 + depth[index] as f64 * max_h),
            )
        })
        .collect())
}

pub fn plan_add_cards(doc: &Board, input: &Value, author: &str) -> Result<EditPlan, String> {
    let cards = input.get("cards").and_then(Value::as_array).ok_or_else(|| "\"cards\" must be an array".to_string())?;
    if cards.is_empty() {
        return Err("\"cards\" must have at least 1 items".into());
    }
    let layout = input.get("layout").and_then(Value::as_str).unwrap_or("row");
    let anchor = next_slot(&doc.objects);
    let positions = layout_positions(cards, layout, anchor, 60.0)?;
    let mut objects: Vec<Value> = cards.iter().zip(positions).map(|(card, at)| new_card(card, at, author)).collect();
    if input["connect"] == true {
        for index in 1..cards.len() {
            let parent = match (layout, cards[index].get("parent").and_then(Value::as_u64)) {
                ("tree", Some(parent)) => parent as usize,
                ("tree", None) => (index - 1) / 2,
                _ => index - 1,
            };
            let mut arrow = make_object(&json!({ "type": "arrow", "author": author, "props": { "from": objects[parent]["id"], "to": objects[index]["id"] } }));
            cards::route(&mut arrow, &objects[parent], &objects[index]);
            objects.push(arrow);
        }
    }
    let ops = objects_ops(objects.clone());
    Ok(EditPlan { ops, objects, deleted: Vec::new() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_ai_validation_messages_match() {
        assert_eq!(validate("add_object", &json!("x")), Some("Tool input was not an object".into()));
        assert_eq!(validate("nope", &json!({})), Some("Unknown tool nope".into()));
        assert_eq!(
            validate("add_object", &json!({"type":"note","text":"x","props":{"injected":true}})),
            Some("Unknown field \"props\". Known fields: type, text, x, y, w, h, lang, color, shape, near, frame".into())
        );
        assert_eq!(
            validate("add_object", &json!({"type":"note","text":"x","w":-1})),
            Some("\"w\" must be between 24 and 4000".into())
        );
        assert_eq!(
            validate("add_object", &json!({"type":"bogus","text":"x"})),
            Some("\"type\" must be one of note, text, code, math, plot, shape, frame, kanban, table".into())
        );
        assert_eq!(validate("read_board", &json!({})), None);
    }

    #[test]
    fn slot_and_layout_do_not_overlap() {
        let cards = vec![
            json!({"type":"note","w":200,"h":100}),
            json!({"type":"code","w":400,"h":200}),
            json!({"type":"note","w":220,"h":170}),
            json!({"type":"text","w":300,"h":90}),
            json!({"type":"plot","w":460,"h":340}),
        ];
        for layout in LAYOUTS {
            let points = layout_positions(&cards, layout, (0.0, 0.0), 60.0).unwrap();
            for i in 0..cards.len() {
                let (wi, hi) = card_size(&cards[i]);
                for j in (i + 1)..cards.len() {
                    let (wj, hj) = card_size(&cards[j]);
                    let overlap = points[i].0 < points[j].0 + wj
                        && points[j].0 < points[i].0 + wi
                        && points[i].1 < points[j].1 + hj
                        && points[j].1 < points[i].1 + hi;
                    assert!(!overlap, "layout {layout} overlaps cards {i} and {j}");
                }
            }
        }
    }

    #[test]
    fn arrow_geometry_attaches_ends() {
        let board = Board {
            id: "b".into(), name: "Board".into(), folder_id: None, rev: 1, created_at: 0.0, updated_at: 0.0,
            settings: Map::new(),
            objects: [
                ("a".to_string(), Arc::new(json!({"id":"a","type":"note","x":0,"y":0,"w":200,"h":100}))),
                ("b".to_string(), Arc::new(json!({"id":"b","type":"note","x":500,"y":40,"w":200,"h":100}))),
            ].into_iter().collect(),
            strokes: Default::default(), deleted: Default::default(), extra: Map::new(),
        };
        let plan = plan_connect_cards(&board, &json!({"from":"a","to":"b","color":"blue"}), "assistant").unwrap();
        let arrow = &plan.objects[0];
        assert_eq!(arrow["type"], "arrow");
        assert_eq!(arrow["props"]["from"], "a");
        assert_eq!(arrow["props"]["to"], "b");
        assert_eq!(arrow["props"]["color"], "blue");
        assert_eq!(arrow["props"]["flip"]["x"], false);
        assert!(arrow["w"].as_i64().unwrap() > 0);
        assert!(plan_connect_cards(&board, &json!({"from":"a","to":"missing"}), "assistant").is_err());
    }
}
