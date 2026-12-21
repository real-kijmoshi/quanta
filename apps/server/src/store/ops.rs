//! The merge rule. Port of mergeInto and applyOps from server/store.mjs.
//!
//! Every object and stroke carries `updatedAt`; the newest write per id wins and a tie
//! goes to the newcomer. A delete leaves a tombstone (id -> time) that beats anything
//! older, and tombstones are forgotten after 24 hours.
use crate::model::{Board, Entities};
use indexmap::IndexSet;
use serde_json::{Map, Value};
use std::{collections::HashMap, sync::Arc};

pub const TOMBSTONE_TTL_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
    Objects,
    Strokes,
}
impl Kind {
    pub const ALL: [Kind; 2] = [Kind::Objects, Kind::Strokes];
    pub fn key(self) -> &'static str {
        match self {
            Kind::Objects => "objects",
            Kind::Strokes => "strokes",
        }
    }
    fn of(self, board: &Board) -> &Entities {
        match self {
            Kind::Objects => &board.objects,
            Kind::Strokes => &board.strokes,
        }
    }
    fn of_mut(self, board: &mut Board) -> &mut Entities {
        match self {
            Kind::Objects => &mut board.objects,
            Kind::Strokes => &mut board.strokes,
        }
    }
}

/// What a merge did: ids whose stored value changed, and the exact values taken from
/// the incoming ops (so "was my value kept?" is a pointer comparison, not a deep one).
#[derive(Default)]
pub struct Changed {
    pub ids: [IndexSet<String>; 2],
    pub stored: [HashMap<String, Arc<Value>>; 2],
}
impl Changed {
    fn slot(kind: Kind) -> usize {
        kind as usize
    }
    pub fn ids(&self, kind: Kind) -> &IndexSet<String> {
        &self.ids[Self::slot(kind)]
    }
}

fn updated_at(value: &Value) -> f64 {
    value.get("updatedAt").and_then(Value::as_f64).unwrap_or(0.0)
}

/// Fold `incoming` (a whole board or just a few ids) into `base`, in place.
pub fn merge_into(base: &mut Board, incoming: &Value, now: f64) -> Changed {
    let mut changed = Changed::default();
    for kind in Kind::ALL {
        let Some(entries) = incoming.get(kind.key()).and_then(Value::as_object) else { continue };
        for (id, value) in entries {
            if !value.is_object() {
                continue;
            }
            let at = updated_at(value);
            if base.deleted.get(id).copied().unwrap_or(0.0) >= at {
                continue;
            }
            let newer = kind.of(base).get(id).is_none_or(|current| at >= updated_at(current));
            if newer {
                let stored = Arc::new(value.clone());
                kind.of_mut(base).insert(id.clone(), stored.clone());
                changed.ids[Changed::slot(kind)].insert(id.clone());
                changed.stored[Changed::slot(kind)].insert(id.clone(), stored);
            }
        }
    }
    if let Some(deleted) = incoming.get("deleted").and_then(Value::as_object) {
        for (id, raw) in deleted {
            let at = raw.as_f64().filter(|n| !n.is_nan()).unwrap_or(0.0);
            let newest = at.max(base.deleted.get(id).copied().unwrap_or(0.0));
            base.deleted.insert(id.clone(), newest);
            for kind in Kind::ALL {
                if kind.of(base).get(id).is_some_and(|current| updated_at(current) <= at) {
                    kind.of_mut(base).shift_remove(id);
                    changed.ids[Changed::slot(kind)].insert(id.clone());
                    changed.stored[Changed::slot(kind)].remove(id);
                }
            }
        }
    }
    let cutoff = now - TOMBSTONE_TTL_MS;
    base.deleted.retain(|_, at| *at >= cutoff);
    changed
}

/// Cards in `ops` whose stored version is newer than the one the sender started from.
fn unseen_cards(board: &Board, ops: &Value) -> IndexSet<String> {
    let Some(seen) = ops.get("seen").and_then(Value::as_object) else { return IndexSet::new() };
    let newer = |id: &str, seen: f64| board.objects.get(id).is_some_and(|current| {
        let sent = ops.get("objects").and_then(|objects| objects.get(id));
        // Half a microsecond of slack for numbers that went through JSON. The same version
        // again is a retry whose answer got lost.
        updated_at(current) > seen + 0.0005 && sent.map(updated_at) != Some(updated_at(current))
    });
    seen.iter().filter(|(id, at)| at.as_f64().is_some_and(|at| newer(id, at))).map(|(id, _)| id.clone()).collect()
}

fn put(map: &mut Map<String, Value>, group: &str, id: &str, value: Value) {
    if let Some(Value::Object(inner)) = map.get_mut(group) {
        inner.insert(id.to_string(), value);
    }
}

/// Apply a client's delta and work out what to tell everyone. Returns
/// (`out`, `rejected`): `out` holds the resulting value of every id the sender touched
/// (for the other people on the board); `rejected` holds only where somebody else's
/// newer write beat the sender's.
///
/// `ops.seen` (id -> time) says which version of a card the sender's was based on. A card
/// that has changed since is not replaced or deleted, however new the sender's change is: it
/// is rejected, and the sender merges the two. Senders that leave it out get plain newest-wins.
pub fn apply_delta(board: &mut Board, ops: &Value, now: f64) -> (Value, Value) {
    let unseen = unseen_cards(board, ops);
    let trimmed = (!unseen.is_empty()).then(|| {
        let mut trimmed = ops.clone();
        for group in ["objects", "deleted"] {
            if let Some(entries) = trimmed.get_mut(group).and_then(Value::as_object_mut) {
                entries.retain(|id, _| !unseen.contains(id));
            }
        }
        trimmed
    });
    let accepted = trimmed.as_ref().unwrap_or(ops);
    let changed = merge_into(board, accepted, now);
    if let Some(settings) = ops.get("settings").and_then(Value::as_object) {
        for (key, value) in settings {
            board.settings.insert(key.clone(), value.clone());
        }
    }
    let empty = || {
        let mut map = Map::new();
        for key in ["objects", "strokes", "deleted"] {
            map.insert(key.into(), Value::Object(Map::new()));
        }
        map
    };
    let (mut out, mut rejected) = (empty(), empty());
    for kind in Kind::ALL {
        let sent_map = ops.get(kind.key()).and_then(Value::as_object);
        let mut touched: IndexSet<&str> = changed.ids(kind).iter().map(String::as_str).collect();
        if let Some(sent) = sent_map {
            touched.extend(sent.keys().map(String::as_str));
        }
        for key in touched {
            let current = kind.of(board).get(key);
            let (value, group) = match (current, board.deleted.get(key)) {
                (Some(value), _) => (value.as_ref().clone(), kind.key()),
                (None, Some(at)) => (crate::store::number(*at), "deleted"),
                (None, None) => continue,
            };
            put(&mut out, group, key, value.clone());
            let sent = sent_map.and_then(|sent| sent.get(key)).is_some_and(|sent| !sent.is_null());
            let kept = match (current, changed.stored[Changed::slot(kind)].get(key)) {
                (Some(current), Some(stored)) => Arc::ptr_eq(current, stored),
                _ => false,
            };
            if sent && !kept {
                put(&mut rejected, group, key, value);
            }
        }
    }
    for id in &unseen {
        if let Some(current) = board.objects.get(id) {
            put(&mut rejected, "objects", id, current.as_ref().clone());
        }
    }
    if let Some(deleted) = accepted.get("deleted").and_then(Value::as_object) {
        for (key, at) in deleted {
            let at = board.deleted.get(key).map(|at| crate::store::number(*at)).unwrap_or_else(|| at.clone());
            put(&mut out, "deleted", key, at);
            for kind in Kind::ALL {
                if let Some(current) = kind.of(board).get(key) {
                    put(&mut rejected, kind.key(), key, current.as_ref().clone());
                }
            }
        }
    }
    if ops.get("settings").is_some_and(|s| !s.is_null()) {
        out.insert("settings".into(), Value::Object(board.settings.clone()));
    }
    (Value::Object(out), Value::Object(rejected))
}
