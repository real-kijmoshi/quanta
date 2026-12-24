//! What the person has selected on a board right now, for assistants that work beside them
//! over MCP. The browser sends it whenever the selection changes. It is kept in memory for a
//! few minutes, never saved, and only the person who selected it can read it back.
use crate::model::Access;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const KEEP: Duration = Duration::from_secs(15 * 60);
const MAX_KEPT: usize = 64;
const MAX_PICTURE: usize = 3 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct Selection {
    pub board_id: String,
    pub object_ids: Vec<String>,
    pub strokes: usize,
    /// A picture of the selected handwriting: (media type, base64).
    pub picture: Option<(&'static str, String)>,
    /// What the board's own calculator made of it, which may be wrong.
    pub reading: Option<String>,
    pub at: Instant,
}

static CURRENT: Mutex<Option<HashMap<String, Selection>>> = Mutex::new(None);

/// Whose selection: the account, the owner of a computer without accounts, or an invited guest.
/// A guest is never taken for the owner, whose assistant would then act on what the guest selected.
pub fn key(access: &Access, board_id: &str) -> String {
    format!("{}/{board_id}", access.identity())
}

fn lock() -> std::sync::MutexGuard<'static, Option<HashMap<String, Selection>>> {
    CURRENT.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Remember a selection, or forget it when nothing is selected any more.
pub fn set(key: String, selection: Selection) {
    let mut current = lock();
    let map = current.get_or_insert_default();
    map.retain(|_, kept| kept.at.elapsed() < KEEP);
    if selection.object_ids.is_empty() && selection.strokes == 0 {
        map.remove(&key);
        return;
    }
    if map.len() >= MAX_KEPT
        && !map.contains_key(&key)
        && let Some(oldest) = map.iter().min_by_key(|(_, kept)| kept.at).map(|(name, _)| name.clone())
    {
        map.remove(&oldest);
    }
    map.insert(key, selection);
}

pub fn get(key: &str) -> Option<Selection> {
    lock().as_ref()?.get(key).filter(|kept| kept.at.elapsed() < KEEP).cloned()
}

/// The newest selection of this person on any board, when they did not say which.
pub fn newest(access: &Access) -> Option<Selection> {
    let prefix = format!("{}/", access.identity());
    lock().as_ref()?.iter().filter(|(name, kept)| name.starts_with(&prefix) && kept.at.elapsed() < KEEP).max_by_key(|(_, kept)| kept.at).map(|(_, kept)| kept.clone())
}

fn picture(text: &str) -> Option<(&'static str, String)> {
    if text.len() > MAX_PICTURE {
        return None;
    }
    let (media, data) = [("data:image/png;base64,", "image/png"), ("data:image/jpeg;base64,", "image/jpeg")]
        .iter()
        .find_map(|(prefix, kind)| text.strip_prefix(prefix).map(|data| (*kind, data)))?;
    let clean = !data.is_empty() && data.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='));
    clean.then(|| (media, data.to_string()))
}

/// The browser's report: `{ boardId, objectIds, strokes, picture?, reading? }`.
pub fn parse(body: &Value) -> Selection {
    let text = |key: &str| body.get(key).and_then(Value::as_str);
    Selection {
        board_id: text("boardId").unwrap_or_default().to_string(),
        object_ids: body
            .get("objectIds")
            .and_then(Value::as_array)
            .map(|ids| ids.iter().take(200).filter_map(Value::as_str).filter(|id| id.len() <= 100).map(str::to_string).collect())
            .unwrap_or_default(),
        strokes: body.get("strokes").and_then(Value::as_u64).unwrap_or(0).min(100_000) as usize,
        picture: text("picture").and_then(picture),
        reading: text("reading").map(|reading| reading.chars().take(2000).collect()).filter(|reading: &String| !reading.trim().is_empty()),
        at: Instant::now(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn user(id: &str) -> Access {
        Access { user_id: Some(id.into()), ..Access::default() }
    }

    #[test]
    fn keeps_the_latest_and_forgets_an_empty_selection() {
        let key = key(&user("selection-test-user"), "board-a");
        set(key.clone(), parse(&json!({ "boardId": "board-a", "objectIds": ["one", "two"], "strokes": 3 })));
        let kept = get(&key).unwrap();
        assert_eq!(kept.object_ids, ["one", "two"]);
        assert_eq!(kept.strokes, 3);
        assert_eq!(newest(&user("selection-test-user")).unwrap().board_id, "board-a");
        set(key.clone(), parse(&json!({ "boardId": "board-a", "objectIds": [], "strokes": 0 })));
        assert!(get(&key).is_none());
    }

    #[test]
    fn only_real_pictures_are_kept() {
        let with = |picture: &str| parse(&json!({ "boardId": "b", "picture": picture })).picture;
        assert_eq!(with("data:image/png;base64,aGk=").unwrap().0, "image/png");
        assert!(with("data:image/svg+xml;base64,aGk=").is_none());
        assert!(with("data:image/png;base64,not base64!").is_none());
        assert!(with("javascript:alert(1)").is_none());
    }

    #[test]
    fn people_do_not_see_each_others_selections() {
        set(key(&user("selection-test-a"), "board-b"), parse(&json!({ "boardId": "board-b", "objectIds": ["x"] })));
        assert!(newest(&user("selection-test-b")).is_none());

        let guest = Access { invitation_id: Some("selection-test-guest".into()), ..Access::default() };
        set(key(&guest, "board-c"), parse(&json!({ "boardId": "board-c", "objectIds": ["x"] })));
        assert!(newest(&guest).is_some());
        assert!(get(&key(&Access::owner(), "board-c")).is_none(), "a guest does not select for the owner");
        assert!(newest(&Access::owner()).is_none_or(|kept| kept.board_id != "board-c"));
    }
}
