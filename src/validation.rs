//! Input limits. Port of server/validation.mjs.
use crate::{error::{Error, Result}, model::Board};
use serde_json::{Map, Value};

const FORBIDDEN: [&str; 3] = ["__proto__", "prototype", "constructor"];
/// What a normal request may carry. Server-side edits and imports allow far more.
pub const DEFAULT_MAX_ENTITIES: usize = 10_000;
pub const MAX_ENTITIES_TRUSTED: usize = 1_000_000;

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn validate_json(value: &Value) -> Result<()> {
    json_at(value, 0)
}

fn json_at(value: &Value, depth: usize) -> Result<()> {
    if depth > 32 {
        return Err(Error::bad("JSON nesting exceeds 32 levels"));
    }
    match value {
        Value::Number(number) if !number.as_f64().is_some_and(f64::is_finite) => Err(Error::bad("Numbers must be finite")),
        Value::Array(items) => items.iter().try_for_each(|item| json_at(item, depth + 1)),
        Value::Object(map) => {
            for (key, child) in map {
                if FORBIDDEN.contains(&key.as_str()) {
                    return Err(Error::bad("Unsafe JSON property"));
                }
                json_at(child, depth + 1)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

pub fn validate_ops(ops: &Value) -> Result<()> {
    validate_ops_with(ops, DEFAULT_MAX_ENTITIES)
}

pub fn validate_ops_with(ops: &Value, max_entities: usize) -> Result<()> {
    let Some(map) = ops.as_object() else {
        return Err(Error::bad("ops must be an object"));
    };
    validate_json(ops)?;
    for kind in ["objects", "strokes", "deleted"] {
        let Some(entries) = map.get(kind).filter(|value| !value.is_null()) else { continue };
        let Some(entries) = entries.as_object() else {
            return Err(Error::bad(format!("{kind} must be an object")));
        };
        if entries.len() > max_entities {
            return Err(Error::bad("Too many changes in one request"));
        }
        for (id, entity) in entries {
            check_id(id)?;
            match kind {
                "deleted" => check_deleted(entity)?,
                "objects" => check_object(id, entity)?,
                _ => check_stroke(id, entity)?,
            }
        }
    }
    check_settings(map.get("settings"))
}

fn check_id(id: &str) -> Result<()> {
    if !valid_id(id) || FORBIDDEN.contains(&id) {
        return Err(Error::bad("Invalid entity id"));
    }
    Ok(())
}
fn check_deleted(value: &Value) -> Result<()> {
    match value.as_f64() {
        Some(at) if at >= 0.0 => Ok(()),
        _ => Err(Error::bad("Deletion timestamp must be a non-negative number")),
    }
}
fn check_entity(id: &str, entity: &Value) -> Result<()> {
    let Some(map) = entity.as_object().filter(|map| map.get("id").and_then(Value::as_str) == Some(id)) else {
        return Err(Error::bad("Entity id must match its map key"));
    };
    match map.get("updatedAt").and_then(Value::as_f64) {
        Some(at) if at >= 0.0 => Ok(()),
        _ => Err(Error::bad("Entity updatedAt must be a non-negative number")),
    }
}
fn check_object(id: &str, entity: &Value) -> Result<()> {
    check_entity(id, entity)?;
    for key in ["x", "y", "w", "h"] {
        if !entity.get(key).is_some_and(Value::is_number) {
            return Err(Error::bad(format!("Object {key} must be a number")));
        }
    }
    let negative = |key: &str| entity.get(key).and_then(Value::as_f64).is_some_and(|n| n < 0.0);
    if negative("w") || negative("h") {
        return Err(Error::bad("Object dimensions cannot be negative"));
    }
    Ok(())
}
fn check_stroke(id: &str, entity: &Value) -> Result<()> {
    check_entity(id, entity)?;
    let points = entity.get("points").and_then(Value::as_array).filter(|points| points.len() <= 100_000);
    let Some(points) = points else { return Err(Error::bad("Invalid stroke points")) };
    for point in points {
        let ok = point.as_array().is_some_and(|point| (2..=3).contains(&point.len()) && point.iter().all(Value::is_number));
        if !ok {
            return Err(Error::bad("Stroke points must contain 2 or 3 numbers"));
        }
    }
    if !entity.get("size").and_then(Value::as_f64).is_some_and(|size| size > 0.0) {
        return Err(Error::bad("Stroke size must be positive"));
    }
    Ok(())
}
fn check_settings(settings: Option<&Value>) -> Result<()> {
    match settings {
        None | Some(Value::Null) | Some(Value::Object(_)) => Ok(()),
        Some(_) => Err(Error::bad("settings must be an object")),
    }
}

/// The same limits for a whole board after a server-side edit (MCP, assistant).
pub fn validate_board(board: &Board, max_entities: usize) -> Result<()> {
    if board.objects.len() > max_entities || board.strokes.len() > max_entities || board.deleted.len() > max_entities {
        return Err(Error::bad("Too many changes in one request"));
    }
    for (id, entity) in &board.objects {
        check_id(id)?;
        json_at(entity, 0)?;
        check_object(id, entity)?;
    }
    for (id, entity) in &board.strokes {
        check_id(id)?;
        json_at(entity, 0)?;
        check_stroke(id, entity)?;
    }
    for (id, at) in &board.deleted {
        check_id(id)?;
        if *at < 0.0 {
            return Err(Error::bad("Deletion timestamp must be a non-negative number"));
        }
    }
    let settings: &Map<String, Value> = &board.settings;
    settings.values().try_for_each(|value| json_at(value, 1))?;
    if settings.keys().any(|key| FORBIDDEN.contains(&key.as_str())) {
        return Err(Error::bad("Unsafe JSON property"));
    }
    Ok(())
}
