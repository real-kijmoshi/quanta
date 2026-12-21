//! Boards as JSON files under the data folder. Port of server/store.mjs,
//! persistence.mjs and workspace-lock.mjs, with the same files and merge rules.
//!
//! How writes work. Boards live in memory as `Arc<Board>` whose entities are `Arc`s,
//! so a changed copy shares everything it did not touch. Every change to a board is a
//! small job pushed on that board's queue. One writer task per board takes everything
//! queued, applies it in order to a copy, writes that copy once (serialized and fsynced
//! off the async threads) and only then publishes it and answers the callers it
//! covered. While a write is in flight new jobs wait for the next one, so live editing
//! costs one disk write per round trip rather than one per message. A failed write
//! fails exactly the callers it covered and the published board stays where it was.
mod export;
mod lock;
mod ops;
pub mod persist;

pub use export::{OBJECT_TYPES, board_to_markdown, make_object, number, token_hash, uid};
pub use lock::pid_alive;

use crate::{error::{Error, Result}, model::*, now_ms, validation};
use lock::WorkspaceLock;
use persist::{blocking, read_json, write_json};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock, atomic::{AtomicBool, AtomicU64, Ordering}},
    time::Duration,
};
use tokio::sync::{Mutex as AsyncMutex, broadcast, oneshot};

#[derive(Debug, Default, Clone)]
pub struct NewBoard {
    pub name: Option<String>,
    pub folder_id: Option<String>,
    /// {objects, strokes, settings}. Fields it does not name are left at their defaults.
    pub doc: Option<Value>,
}

#[derive(Debug, Default, Clone)]
pub struct NewInvitation {
    pub name: String,
    pub email: Option<String>,
    pub expires_at: Option<f64>,
    /// "edit" (the default) or "view".
    pub role: Option<String>,
}

const MAX_INVITATIONS: usize = 100;
const INDEX_FLUSH_DELAY: Duration = Duration::from_millis(1500);

// ---------------------------------------------------------------- jobs

/// What a finished job tells the world, once its board is safely on disk.
struct Done {
    value: Value,
    events: Vec<StoreEvent>,
    /// The name or folder changed: the sidebar must hear about it now.
    meta_changed: bool,
}
type Run = Box<dyn FnOnce(&mut Board) -> Result<Done> + Send>;
struct Job {
    run: Run,
    reply: oneshot::Sender<Result<Option<Value>>>,
}

#[derive(Default)]
struct SlotState {
    board: Option<Arc<Board>>,
    queue: Vec<Job>,
    writing: bool,
}
#[derive(Default)]
struct Slot {
    /// Held by whoever is changing this board's files: the writer, delete, restore.
    gate: AsyncMutex<()>,
    state: Mutex<SlotState>,
}

struct Inner {
    boards_dir: PathBuf,
    trash_dir: PathBuf,
    assets_dir: PathBuf,
    index_file: PathBuf,
    lock: Mutex<Option<WorkspaceLock>>,
    index: RwLock<Arc<Index>>,
    index_gate: AsyncMutex<()>,
    index_dirty: AtomicBool,
    flush_scheduled: AtomicBool,
    closed: AtomicBool,
    writes: AtomicU64,
    slots: Mutex<HashMap<String, Arc<Slot>>>,
    events: broadcast::Sender<StoreEvent>,
}

#[derive(Clone)]
pub struct Store {
    inner: Arc<Inner>,
}

// ------------------------------------------------------------ small helpers

fn lock_state<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn valid_board_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn check_board_id(id: &str) -> Result<()> {
    if valid_board_id(id) { Ok(()) } else { Err(Error::bad("Invalid board id")) }
}

pub fn summary(board: &Board) -> Summary {
    Summary {
        id: board.id.clone(),
        name: board.name.clone(),
        folder_id: board.folder_id.clone(),
        rev: board.rev,
        updated_at: board.updated_at,
        objects: board.objects.len(),
        strokes: board.strokes.len(),
        extra: Map::new(),
    }
}

fn sort_boards(index: &mut Index) {
    index.boards.sort_by(|a, b| b.updated_at.partial_cmp(&a.updated_at).unwrap_or(std::cmp::Ordering::Equal));
}

/// Is `id` the folder `root` or somewhere inside it? Cycles in the data cannot loop.
pub fn folder_within(index: &Index, id: Option<&str>, root: &str) -> bool {
    let mut seen = HashSet::new();
    let mut at = id;
    while let Some(current) = at {
        if current == root {
            return true;
        }
        if !seen.insert(current) {
            return false;
        }
        at = index.folders.iter().find(|f| f.id == current).and_then(|f| f.parent_id.as_deref());
    }
    false
}

fn require_folder(index: &Index, id: Option<&str>) -> Result<()> {
    match id {
        Some(id) if !index.folders.iter().any(|f| f.id == id) => Err(Error::bad("Folder not found")),
        _ => Ok(()),
    }
}

fn clip(text: &str, max: usize) -> String {
    text.trim().chars().take(max).collect()
}

/// An invitation as the owner may see it: everything but the hash.
pub fn public_invitation(invitation: &Invitation) -> Value {
    let mut out = Map::new();
    out.insert("id".into(), invitation.id.clone().into());
    out.insert("name".into(), invitation.name.clone().into());
    out.insert("createdAt".into(), number(invitation.created_at));
    if let Some(email) = &invitation.email {
        out.insert("email".into(), email.clone().into());
    }
    if let Some(at) = invitation.expires_at {
        out.insert("expiresAt".into(), number(at));
    }
    out.insert("role".into(), invitation.role.clone().unwrap_or_else(|| "edit".into()).into());
    if let Some(board) = &invitation.board_id {
        out.insert("boardId".into(), board.clone().into());
    }
    Value::Object(out)
}
pub fn folder_invitations(folder: &Folder) -> Vec<Value> {
    folder.invitations.iter().map(public_invitation).collect()
}
pub fn board_invitations(index: &Index, board: &str) -> Vec<Value> {
    index.invitations.iter().filter(|i| i.board_id.as_deref() == Some(board)).map(public_invitation).collect()
}

fn check_role(role: &Option<String>) -> Result<String> {
    match role.as_deref() {
        None | Some("") | Some("edit") => Ok("edit".into()),
        Some("view") => Ok("view".into()),
        Some(_) => Err(Error::bad("Choose edit or view access")),
    }
}

fn board_metadata(board: &Board) -> Value {
    let mut out = Map::new();
    out.insert("id".into(), board.id.clone().into());
    out.insert("name".into(), board.name.clone().into());
    out.insert("folderId".into(), board.folder_id.clone().map_or(Value::Null, Value::from));
    out.insert("rev".into(), board.rev.into());
    out.insert("createdAt".into(), number(board.created_at));
    out.insert("updatedAt".into(), number(board.updated_at));
    out.insert("settings".into(), Value::Object(board.settings.clone()));
    for (key, value) in &board.extra {
        out.insert(key.clone(), value.clone());
    }
    Value::Object(out)
}

fn board_files(directory: &Path) -> Result<Vec<String>> {
    let mut names = std::collections::BTreeSet::new();
    for entry in std::fs::read_dir(directory)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        let stem = name.strip_suffix(".bak").unwrap_or(&name);
        if let Some(id) = stem.strip_suffix(".json")
            && valid_board_id(id) {
                names.insert(stem.to_string());
            }
    }
    Ok(names.into_iter().collect())
}

// ------------------------------------------------------------------ Store

impl Store {
    /// Locks the folder, recovers from .bak files, seeds a first board when empty.
    pub async fn open(data: &Path) -> Result<Self> {
        let data = data.to_path_buf();
        let boards_dir = data.join("boards");
        let trash_dir = data.join("trash");
        let assets_dir = data.join("assets");
        let index_file = data.join("index.json");
        let (lock, index) = {
            let (boards_dir, trash_dir, assets_dir, index_file) = (boards_dir.clone(), trash_dir.clone(), assets_dir.clone(), index_file.clone());
            blocking(move || {
                for directory in [&boards_dir, &assets_dir, &trash_dir] {
                    std::fs::create_dir_all(directory)?;
                }
                let lock = WorkspaceLock::acquire(&data)?;
                let index = load_index(&index_file, &boards_dir)?;
                Ok((lock, index))
            })
            .await?
        };
        let (events, _) = broadcast::channel(1024);
        Ok(Self {
            inner: Arc::new(Inner {
                boards_dir,
                trash_dir,
                assets_dir,
                index_file,
                lock: Mutex::new(Some(lock)),
                index: RwLock::new(Arc::new(index)),
                index_gate: AsyncMutex::new(()),
                index_dirty: AtomicBool::new(false),
                flush_scheduled: AtomicBool::new(false),
                closed: AtomicBool::new(false),
                writes: AtomicU64::new(0),
                slots: Mutex::new(HashMap::new()),
                events,
            }),
        })
    }

    /// Waits for every board write, saves the sidebar index and gives the folder back.
    pub async fn close(&self) -> Result<()> {
        self.inner.closed.store(true, Ordering::SeqCst);
        loop {
            let busy = lock_state(&self.inner.slots).values().any(|slot| {
                let state = lock_state(&slot.state);
                state.writing || !state.queue.is_empty()
            });
            if !busy {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let result = self.inner.flush_index(true).await;
        if let Some(lock) = lock_state(&self.inner.lock).take() {
            lock.release();
        }
        result
    }

    pub fn subscribe(&self) -> broadcast::Receiver<StoreEvent> {
        self.inner.events.subscribe()
    }

    /// Cheap snapshot, boards newest first.
    pub fn index(&self) -> Arc<Index> {
        self.inner.snapshot()
    }

    /// How many times a board file was written since opening. Concurrent edits share
    /// writes, so this stays well below the number of edits under load.
    pub fn board_writes(&self) -> u64 {
        self.inner.writes.load(Ordering::SeqCst)
    }

    pub fn first_board_id(&self) -> Option<String> {
        self.index().boards.first().map(|row| row.id.clone())
    }

    pub fn assets_dir(&self) -> &Path {
        &self.inner.assets_dir
    }

    // ------------------------------------------------------------- boards

    pub async fn board(&self, id: &str) -> Result<Option<Arc<Board>>> {
        check_board_id(id)?;
        let slot = self.inner.slot(id);
        if let Some(board) = lock_state(&slot.state).board.clone() {
            return Ok(Some(board));
        }
        let gate = slot.gate.lock().await;
        let loaded = self.inner.load(id, &slot).await;
        drop(gate);
        if matches!(loaded, Ok(None)) {
            self.inner.forget_if_empty(id, &slot);
        }
        loaded
    }

    pub async fn create_board(&self, new: NewBoard) -> Result<Arc<Board>> {
        require_folder(&self.index(), new.folder_id.as_deref())?;
        let mut fields = Map::new();
        if let Some(doc) = &new.doc {
            validation::validate_ops_with(doc, validation::MAX_ENTITIES_TRUSTED)?;
            if let Some(map) = doc.as_object() {
                fields = map.clone();
            }
        }
        // `kind` belongs to 0.14 notebooks; boards no longer carry it.
        fields.remove("kind");
        let mut board: Board = {
            let base = serde_json::to_value(export::empty_board(new.name.as_deref().unwrap_or("Untitled board"), new.folder_id.clone()))?;
            let mut merged = base.as_object().cloned().unwrap_or_default();
            merged.extend(fields);
            serde_json::from_value(Value::Object(merged)).map_err(|_| Error::bad("Invalid board document"))?
        };
        let now = now_ms() as f64;
        board.id = uid("b");
        board.rev = 1;
        board.created_at = now;
        board.updated_at = now;
        if let Some(name) = new.name.as_deref().filter(|name| !name.is_empty()) {
            board.name = name.to_string();
        }
        board.name = board.name.chars().take(120).collect();
        board.folder_id = new.folder_id.clone();
        let board = Arc::new(board);
        let slot = self.inner.slot(&board.id);
        let _gate = slot.gate.lock().await;
        let (file, saved) = (self.inner.board_file(&board.id)?, board.clone());
        blocking(move || write_json(&file, &*saved, true)).await?;
        lock_state(&slot.state).board = Some(board.clone());
        let row = summary(&board);
        self.inner.update_index(|index| { index.boards.push(row); Ok(()) }).await?;
        Ok(board)
    }

    /// Returns {rev, rejected}. Acknowledged only once it is safely on disk.
    pub async fn apply_ops(&self, id: &str, ops: Value, origin: Option<String>) -> Result<Option<Value>> {
        validation::validate_ops(&ops)?;
        let board_id = id.to_string();
        self.inner
            .submit(id, Box::new(move |board| {
                let (out, rejected) = ops::apply_delta(board, &ops, now_ms() as f64);
                let rev = board.rev;
                Ok(Done {
                    value: json!({ "rev": rev, "rejected": rejected }),
                    events: vec![StoreEvent::Ops { board_id, ops: out, rev, origin }],
                    meta_changed: false,
                })
            }))
            .await
    }

    /// Merge a whole document into the stored one.
    pub async fn save_board(&self, id: &str, doc: Value, origin: Option<String>) -> Result<Option<Arc<Board>>> {
        validation::validate_ops(&doc)?;
        let board_id = id.to_string();
        let done = self
            .inner
            .submit(id, Box::new(move |board| {
                let (out, _) = ops::apply_delta(board, &doc, now_ms() as f64);
                let rev = board.rev;
                let mut events = vec![StoreEvent::Ops { board_id: board_id.clone(), ops: out, rev, origin }];
                let mut meta_changed = false;
                if let Some(name) = doc.get("name").and_then(Value::as_str).map(|n| clip(n, 120)).filter(|n| !n.is_empty()) {
                    board.name = name;
                    meta_changed = true;
                    events.push(meta_event(board));
                }
                Ok(Done { value: Value::Null, events, meta_changed })
            }))
            .await?;
        match done {
            Some(_) => self.board(id).await,
            None => Ok(None),
        }
    }

    /// {name?, folderId?, settings?}. Returns the board without its contents.
    pub async fn patch_board(&self, id: &str, patch: Value) -> Result<Option<Value>> {
        validation::validate_json(&patch)?;
        let inner = self.inner.clone();
        self.inner
            .submit(id, Box::new(move |board| {
                let name = patch.get("name").and_then(Value::as_str).map(|n| clip(n, 120)).filter(|n| !n.is_empty());
                let folder = match patch.get("folderId") {
                    None => None,
                    Some(Value::Null) => Some(None),
                    Some(Value::String(folder)) => Some(Some(folder.clone())),
                    Some(_) => return Err(Error::bad("Folder not found")),
                };
                if let Some(folder) = &folder {
                    require_folder(&inner.snapshot(), folder.as_deref())?;
                }
                if let Some(name) = name { board.name = name; }
                if let Some(folder) = folder { board.folder_id = folder; }
                if let Some(settings) = patch.get("settings").and_then(Value::as_object) {
                    for (key, value) in settings {
                        board.settings.insert(key.clone(), value.clone());
                    }
                }
                Ok(Done { value: board_metadata(board), events: vec![meta_event(board)], meta_changed: true })
            }))
            .await
    }

    /// A change made by the server itself (MCP, the assistant). Everyone on the board
    /// receives the whole new board. `mutate` runs on a private copy that is discarded
    /// when it fails or leaves the board invalid.
    pub async fn edit_board<R: Send + 'static>(
        &self,
        id: &str,
        origin: Option<String>,
        mutate: impl FnOnce(&mut Board) -> Result<R> + Send + 'static,
    ) -> Result<Option<R>> {
        let result = Arc::new(Mutex::new(None));
        let handoff = result.clone();
        let done = self
            .inner
            .submit(id, Box::new(move |board| {
                let mut scratch = board.clone();
                let value = mutate(&mut scratch)?;
                validation::validate_board(&scratch, validation::MAX_ENTITIES_TRUSTED)?;
                scratch.id = board.id.clone();
                scratch.rev = board.rev;
                scratch.updated_at = board.updated_at;
                let meta_changed = scratch.name != board.name || scratch.folder_id != board.folder_id;
                *board = scratch;
                *lock_state(&handoff) = Some(value);
                let event = StoreEvent::Board { board: Arc::new(board.clone()), origin };
                Ok(Done { value: Value::Null, events: vec![event], meta_changed })
            }))
            .await?;
        Ok(done.and_then(|_| lock_state(&result).take()))
    }

    pub async fn delete_board(&self, id: &str) -> Result<()> {
        check_board_id(id)?;
        let slot = self.inner.slot(id);
        let _gate = slot.gate.lock().await;
        let Some(board) = self.inner.load(id, &slot).await? else { return Ok(()) };
        let (file, trash) = (self.inner.board_file(id)?, self.inner.trash_dir.join(format!("{id}.json")));
        blocking(move || {
            write_json(&trash, &*board, true)?;
            let backup = backup_path(&file);
            for path in [&file, &backup] {
                match std::fs::remove_file(path) {
                    Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
                    _ => {}
                }
            }
            Ok(())
        })
        .await?;
        lock_state(&slot.state).board = None;
        let gone = id.to_string();
        self.inner
            .update_index(move |index| {
                index.boards.retain(|b| b.id != gone);
                index.links.retain(|pair| !pair.contains(&gone));
                index.invitations.retain(|invite| invite.board_id.as_deref() != Some(gone.as_str()));
                Ok(())
            })
            .await?;
        let _ = self.inner.events.send(StoreEvent::BoardDeleted { id: id.to_string() });
        Ok(())
    }

    pub async fn restore_board(&self, id: &str) -> Result<Option<Arc<Board>>> {
        check_board_id(id)?;
        let slot = self.inner.slot(id);
        let _gate = slot.gate.lock().await;
        if self.inner.load(id, &slot).await?.is_some() {
            return Err(Error::new(409, "Board already exists"));
        }
        let trash = self.inner.trash_dir.join(format!("{id}.json"));
        let Some(mut board) = blocking(move || read_json::<Board>(&trash)).await? else { return Ok(None) };
        if let Some(folder) = &board.folder_id
            && !self.index().folders.iter().any(|f| &f.id == folder) {
                board.folder_id = None;
            }
        board.rev += 1;
        board.updated_at = now_ms() as f64;
        let board = Arc::new(board);
        let (file, saved) = (self.inner.board_file(id)?, board.clone());
        blocking(move || write_json(&file, &*saved, true)).await?;
        lock_state(&slot.state).board = Some(board.clone());
        let row = summary(&board);
        self.inner
            .update_index(move |index| {
                index.boards.retain(|b| b.id != row.id);
                index.boards.push(row);
                Ok(())
            })
            .await?;
        Ok(Some(board))
    }

    pub async fn deleted_boards(&self) -> Result<Vec<Value>> {
        let active: HashSet<String> = self.index().boards.iter().map(|b| b.id.clone()).collect();
        let directory = self.inner.trash_dir.clone();
        let mut found = blocking(move || {
            let mut found = Vec::new();
            for entry in std::fs::read_dir(&directory)? {
                let entry = entry?;
                let name = entry.file_name().to_string_lossy().into_owned();
                let Some(id) = name.strip_suffix(".json").filter(|id| valid_board_id(id)) else { continue };
                if active.contains(id) { continue; }
                // One damaged file in the trash must not hide the rest.
                let Ok(Some(board)) = read_json::<Board>(&entry.path()) else { continue };
                let deleted_at = entry.metadata().and_then(|m| m.modified()).ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map_or(0.0, |d| d.as_millis() as f64);
                found.push((deleted_at, board));
            }
            Ok(found)
        })
        .await?;
        found.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        Ok(found
            .into_iter()
            .map(|(deleted_at, board)| {
                let mut row = serde_json::to_value(summary(&board)).unwrap_or(Value::Null);
                if let Some(map) = row.as_object_mut() {
                    map.insert("deletedAt".into(), number(deleted_at));
                }
                row
            })
            .collect())
    }

    pub async fn search(&self, query: &str, limit: usize, allowed: Option<&[String]>) -> Result<Vec<Value>> {
        let query = query.trim().to_lowercase();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let needle: Vec<char> = query.chars().collect();
        let mut hits = Vec::new();
        for row in self.index().boards.iter() {
            if allowed.is_some_and(|ids| !ids.contains(&row.id)) { continue; }
            let Some(board) = self.board(&row.id).await? else { continue };
            if board.name.to_lowercase().contains(&query) {
                hits.push(json!({ "boardId": board.id, "boardName": board.name, "kind": "board", "text": board.name }));
            }
            for object in board.objects.values() {
                let text = export::searchable_text(object);
                let chars: Vec<char> = text.chars().collect();
                let lower: Vec<char> = text.to_lowercase().chars().collect();
                if let Some(at) = find(&lower, &needle) {
                    let start = at.saturating_sub(40);
                    let snippet: String = chars.iter().skip(start).take(160).collect();
                    let mut hit = json!({ "boardId": board.id, "boardName": board.name, "kind": object.get("type").cloned().unwrap_or(Value::Null) });
                    if let Some(map) = hit.as_object_mut() {
                        map.insert("objectId".into(), object.get("id").cloned().unwrap_or(Value::Null));
                        map.insert("text".into(), snippet.into());
                    }
                    hits.push(hit);
                }
                if hits.len() >= limit {
                    return Ok(hits);
                }
            }
        }
        Ok(hits)
    }

    // ------------------------------------------------------------- folders

    pub async fn create_folder(&self, name: &str, parent: Option<&str>) -> Result<Value> {
        let name = Some(clip(name, 80)).filter(|n| !n.is_empty()).unwrap_or_else(|| "New folder".into());
        let folder = Folder { id: uid("f"), name, parent_id: parent.map(String::from), created_at: now_ms() as f64, ..Folder::default() };
        let made = folder.clone();
        let parent = parent.map(String::from);
        self.inner
            .update_index(move |index| {
                require_folder(index, parent.as_deref())?;
                index.folders.push(made);
                Ok(())
            })
            .await?;
        Ok(public_folder(&folder))
    }

    pub async fn patch_folder(&self, id: &str, patch: Value) -> Result<Option<Value>> {
        validation::validate_json(&patch)?;
        let id = id.to_string();
        self.inner
            .update_index(move |index| {
                let parent = match patch.get("parentId") {
                    None => None,
                    Some(Value::Null) => Some(None),
                    Some(Value::String(parent)) => Some(Some(parent.clone())),
                    Some(_) => return Err(Error::bad("Folder not found")),
                };
                let Some(at) = index.folders.iter().position(|f| f.id == id) else { return Ok(None) };
                if let Some(parent) = &parent {
                    require_folder(index, parent.as_deref())?;
                    if folder_within(index, parent.as_deref(), &id) {
                        return Err(Error::bad("A folder cannot be moved inside itself"));
                    }
                }
                let folder = &mut index.folders[at];
                if let Some(name) = patch.get("name").and_then(Value::as_str) {
                    let name = clip(name, 80);
                    if !name.is_empty() { folder.name = name; }
                }
                if let Some(parent) = parent { folder.parent_id = parent; }
                Ok(Some(public_folder(folder)))
            })
            .await
    }

    /// Boards and subfolders move up to the deleted folder's parent; nothing is lost.
    pub async fn delete_folder(&self, id: &str) -> Result<()> {
        let index = self.index();
        let parent = index.folders.iter().find(|f| f.id == id).and_then(|f| f.parent_id.clone());
        // Board files are authoritative on restart, so they move first.
        for row in index.boards.iter().filter(|row| row.folder_id.as_deref() == Some(id)) {
            self.patch_board(&row.id, json!({ "folderId": parent })).await?;
        }
        let id = id.to_string();
        self.inner
            .update_index(move |index| {
                index.folders.retain(|f| f.id != id);
                for folder in index.folders.iter_mut().filter(|f| f.parent_id.as_deref() == Some(id.as_str())) {
                    folder.parent_id = parent.clone();
                }
                Ok(())
            })
            .await
    }

    pub async fn set_link(&self, from: &str, to: &str, linked: bool) -> Result<()> {
        if from == to {
            return Err(Error::bad("Choose a different board"));
        }
        let mut pair = [from.to_string(), to.to_string()];
        pair.sort();
        self.inner
            .update_index(move |index| {
                if !pair.iter().all(|id| index.boards.iter().any(|b| &b.id == id)) {
                    return Err(Error::not_found("Board not found"));
                }
                index.links.retain(|link| link != &pair);
                if linked { index.links.push(pair); }
                Ok(())
            })
            .await
    }

    // --------------------------------------------------------- invitations

    /// Returns the invitation without its hash, plus the one-time `token`.
    pub async fn create_invitation(&self, folder: &str, invite: NewInvitation) -> Result<Value> {
        if invite.name.trim().is_empty() {
            return Err(Error::bad("Enter a person's name"));
        }
        let (invitation, token) = new_invitation(&invite, clip(&invite.name, 80), None)?;
        let folder = folder.to_string();
        let stored = invitation.clone();
        self.inner
            .update_index(move |index| {
                let Some(found) = index.folders.iter_mut().find(|f| f.id == folder) else { return Err(Error::not_found("Folder not found")) };
                if found.invitations.len() >= MAX_INVITATIONS {
                    return Err(Error::bad("A folder can have up to 100 invitations"));
                }
                found.invitations.push(stored);
                Ok(())
            })
            .await?;
        Ok(with_token(&invitation, token))
    }

    pub async fn revoke_invitation(&self, folder: &str, id: &str) -> Result<()> {
        let (folder, id) = (folder.to_string(), id.to_string());
        self.inner
            .update_index(move |index| {
                let Some(found) = index.folders.iter_mut().find(|f| f.id == folder) else { return Err(Error::not_found("Folder not found")) };
                found.invitations.retain(|invite| invite.id != id);
                Ok(())
            })
            .await
    }

    /// A link to one board. Same return value as create_invitation, plus boardId.
    pub async fn create_board_invitation(&self, board: &str, invite: NewInvitation) -> Result<Value> {
        let name = Some(clip(&invite.name, 80)).filter(|n| !n.is_empty()).unwrap_or_else(|| "Guest".into());
        let (invitation, token) = new_invitation(&invite, name, Some(board.to_string()))?;
        let (board, stored) = (board.to_string(), invitation.clone());
        self.inner
            .update_index(move |index| {
                if !index.boards.iter().any(|b| b.id == board) {
                    return Err(Error::not_found("Board not found"));
                }
                if index.invitations.iter().filter(|i| i.board_id.as_deref() == Some(board.as_str())).count() >= MAX_INVITATIONS {
                    return Err(Error::bad("A board can have up to 100 links"));
                }
                index.invitations.push(stored);
                Ok(())
            })
            .await?;
        Ok(with_token(&invitation, token))
    }

    pub async fn revoke_board_invitation(&self, board: &str, id: &str) -> Result<()> {
        let (board, id) = (board.to_string(), id.to_string());
        self.inner
            .update_index(move |index| {
                index.invitations.retain(|i| !(i.id == id && i.board_id.as_deref() == Some(board.as_str())));
                Ok(())
            })
            .await
    }

    // -------------------------------------------------------------- assets

    /// {url: "/assets/<hash>.<ext>", bytes}. 415 for an unsupported type.
    pub async fn save_asset(&self, bytes: &[u8], content_type: &str) -> Result<Value> {
        let essence = content_type.split(';').next().unwrap_or("").trim().to_lowercase();
        let ext = match essence.as_str() {
            "image/png" => "png",
            "image/jpeg" => "jpg",
            "image/gif" => "gif",
            "image/webp" => "webp",
            "image/svg+xml" => "svg",
            "application/pdf" => "pdf",
            "audio/webm" => "webm",
            "audio/mp4" => "m4a",
            "audio/ogg" => "ogg",
            "audio/wav" => "wav",
            "audio/mpeg" => "mp3",
            _ => return Err(Error::new(415, format!("Unsupported file type {content_type}"))),
        };
        let name = format!("{}.{ext}", &hex::encode(Sha256::digest(bytes))[..32]);
        let file = self.inner.assets_dir.join(&name);
        let data = bytes.to_vec();
        let length = data.len();
        blocking(move || {
            if !file.exists() {
                persist::write_bytes(&file, &data, false)?;
            }
            Ok(())
        })
        .await?;
        Ok(json!({ "url": format!("/assets/{name}"), "bytes": length }))
    }

    /// None unless the name is a valid stored-asset name.
    pub fn asset_path(&self, name: &str) -> Option<PathBuf> {
        let (stem, ext) = name.split_once('.')?;
        let stem_ok = stem.len() == 32 && stem.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        let ext_ok = matches!(ext, "png" | "jpg" | "gif" | "webp" | "svg" | "pdf" | "webm" | "m4a" | "ogg" | "wav" | "mp3");
        (stem_ok && ext_ok).then(|| self.inner.assets_dir.join(name))
    }
}

fn find(haystack: &[char], needle: &[char]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|window| window == needle)
}

fn backup_path(file: &Path) -> PathBuf {
    let mut name = file.as_os_str().to_os_string();
    name.push(".bak");
    PathBuf::from(name)
}

fn meta_event(board: &Board) -> StoreEvent {
    StoreEvent::Meta {
        board_id: board.id.clone(),
        meta: json!({
            "boardId": board.id,
            "name": board.name,
            "folderId": board.folder_id,
            "rev": board.rev,
            "settings": board.settings,
        }),
    }
}

/// A folder as browsers see it: no invitations, only how many there are.
pub fn public_folder(folder: &Folder) -> Value {
    let mut value = serde_json::to_value(folder).unwrap_or(Value::Null);
    if let Some(map) = value.as_object_mut() {
        map.remove("invitations");
        map.insert("parentId".into(), folder.parent_id.clone().map_or(Value::Null, Value::from));
        map.insert("sharedWith".into(), folder.invitations.len().into());
    }
    value
}

fn new_invitation(invite: &NewInvitation, name: String, board_id: Option<String>) -> Result<(Invitation, String)> {
    let role = check_role(&invite.role)?;
    let token = base64_url(&crate::random_bytes::<32>());
    let email = invite.email.clone().filter(|email| !email.is_empty());
    let invitation = Invitation {
        id: uid("invite"),
        name,
        hash: token_hash(&token),
        created_at: now_ms() as f64,
        expires_at: if email.is_some() { invite.expires_at } else { None },
        email,
        role: Some(role),
        board_id,
    };
    Ok((invitation, token))
}
fn with_token(invitation: &Invitation, token: String) -> Value {
    let mut value = public_invitation(invitation);
    if let Some(map) = value.as_object_mut() {
        map.insert("token".into(), token.into());
    }
    value
}
fn base64_url(bytes: &[u8]) -> String {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Read index.json and make it agree with the board files, which are authoritative:
/// a crash between a board commit and its index update loses nothing.
fn load_index(index_file: &Path, boards_dir: &Path) -> Result<Index> {
    let existing = read_json::<Index>(index_file)?;
    let files = board_files(boards_dir)?;
    let Some(mut index) = existing else {
        if files.is_empty() {
            let seeded = export::seed_board();
            write_json(&boards_dir.join(format!("{}.json", seeded.id)), &seeded, true)?;
            let index = Index {
                folders: vec![Folder { id: "f_welcome".into(), name: "My boards".into(), created_at: now_ms() as f64, ..Folder::default() }],
                boards: vec![summary(&seeded)],
                ..Index::default()
            };
            write_json(index_file, &index, true)?;
            return Ok(index);
        }
        return reconcile(Index::default(), &files, index_file, boards_dir);
    };
    if files.is_empty() && index.boards.is_empty() {
        sort_boards(&mut index);
        return Ok(index);
    }
    reconcile(index, &files, index_file, boards_dir)
}

fn reconcile(mut index: Index, files: &[String], index_file: &Path, boards_dir: &Path) -> Result<Index> {
    let mut rows = Vec::with_capacity(files.len());
    for file in files {
        let board = read_json::<Board>(&boards_dir.join(file))?;
        match board {
            Some(board) if file.strip_suffix(".json") == Some(board.id.as_str()) => rows.push(summary(&board)),
            _ => return Err(Error::internal(format!("Invalid board data: {file}"))),
        }
    }
    index.boards = rows;
    sort_boards(&mut index);
    write_json(index_file, &index, true)?;
    Ok(index)
}

// ------------------------------------------------------------ Inner

impl Inner {
    fn snapshot(&self) -> Arc<Index> {
        self.index.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    fn board_file(&self, id: &str) -> Result<PathBuf> {
        check_board_id(id)?;
        Ok(self.boards_dir.join(format!("{id}.json")))
    }

    fn slot(&self, id: &str) -> Arc<Slot> {
        lock_state(&self.slots).entry(id.to_string()).or_default().clone()
    }

    /// A board nobody has ever had should not keep a slot forever.
    fn forget_if_empty(&self, id: &str, slot: &Arc<Slot>) {
        let mut slots = lock_state(&self.slots);
        let unused = {
            let state = lock_state(&slot.state);
            state.board.is_none() && state.queue.is_empty() && !state.writing
        };
        if unused && slots.get(id).is_some_and(|held| Arc::ptr_eq(held, slot)) && Arc::strong_count(slot) <= 2 {
            slots.remove(id);
        }
    }

    /// The published board, reading it from disk the first time. Hold the slot's gate.
    async fn load(&self, id: &str, slot: &Slot) -> Result<Option<Arc<Board>>> {
        if let Some(board) = lock_state(&slot.state).board.clone() {
            return Ok(Some(board));
        }
        let file = self.board_file(id)?;
        let loaded = blocking(move || read_json::<Board>(&file)).await?.map(Arc::new);
        if let Some(board) = &loaded {
            lock_state(&slot.state).board = Some(board.clone());
        }
        Ok(loaded)
    }

    /// Queue a change and wait until a write that contains it is on disk.
    async fn submit(self: &Arc<Self>, id: &str, run: Run) -> Result<Option<Value>> {
        check_board_id(id)?;
        if self.closed.load(Ordering::SeqCst) {
            return Err(Error::internal("The store is closed"));
        }
        let slot = self.slot(id);
        let (reply, answer) = oneshot::channel();
        let start = {
            let mut state = lock_state(&slot.state);
            state.queue.push(Job { run, reply });
            !std::mem::replace(&mut state.writing, true)
        };
        if start {
            tokio::spawn(self.clone().drain(id.to_string(), slot));
        }
        answer.await.map_err(|_| Error::internal("The change was not saved because the server is stopping"))?
    }

    /// The board's writer: batch after batch until nothing is waiting.
    async fn drain(self: Arc<Self>, id: String, slot: Arc<Slot>) {
        // If this task ever dies unexpectedly, the next change must still find a writer.
        struct Restart(Arc<Slot>, bool);
        impl Drop for Restart {
            fn drop(&mut self) {
                if self.1 {
                    lock_state(&self.0.state).writing = false;
                }
            }
        }
        let mut restart = Restart(slot.clone(), true);
        loop {
            let gate = slot.gate.lock().await;
            let jobs = {
                let mut state = lock_state(&slot.state);
                if state.queue.is_empty() {
                    state.writing = false;
                    restart.1 = false;
                    return;
                }
                std::mem::take(&mut state.queue)
            };
            self.write_batch(&id, &slot, jobs).await;
            drop(gate);
        }
    }

    async fn write_batch(self: &Arc<Self>, id: &str, slot: &Slot, jobs: Vec<Job>) {
        let fail_all = |jobs: Vec<Job>, error: Error| {
            for job in jobs {
                let _ = job.reply.send(Err(error.clone()));
            }
        };
        let base = match self.load(id, slot).await {
            Ok(Some(board)) => board,
            Ok(None) => {
                for job in jobs {
                    let _ = job.reply.send(Ok(None));
                }
                return;
            }
            Err(error) => return fail_all(jobs, error),
        };
        let file = match self.board_file(id) {
            Ok(file) => file,
            Err(error) => return fail_all(jobs, error),
        };
        let mut working = (*base).clone();
        let now = now_ms() as f64;
        let mut covered = Vec::with_capacity(jobs.len());
        for job in jobs {
            let (rev, updated_at) = (working.rev, working.updated_at);
            working.rev += 1;
            working.updated_at = now;
            let attempt = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (job.run)(&mut working)));
            match attempt {
                Ok(Ok(done)) => covered.push((job.reply, done)),
                other => {
                    working.rev = rev;
                    working.updated_at = updated_at;
                    let error = match other {
                        Ok(Err(error)) => error,
                        _ => Error::internal("The change could not be applied"),
                    };
                    let _ = job.reply.send(Err(error));
                }
            }
        }
        if covered.is_empty() {
            return;
        }
        let next = Arc::new(working);
        let written = {
            let next = next.clone();
            blocking(move || write_json(&file, &*next, true)).await
        };
        self.writes.fetch_add(1, Ordering::SeqCst);
        match written {
            Ok(()) => {
                lock_state(&slot.state).board = Some(next.clone());
                let wants_workspace = covered.iter().any(|(_, done)| done.meta_changed);
                let row = summary(&next);
                if wants_workspace {
                    let result = self.update_index(move |index| { replace_row(index, row); Ok(()) }).await;
                    if let Err(error) = result {
                        eprintln!("Could not persist workspace metadata: {error}");
                    }
                } else {
                    self.touch_index(row).await;
                }
                for (reply, done) in covered {
                    for event in done.events {
                        let _ = self.events.send(event);
                    }
                    let _ = reply.send(Ok(Some(done.value)));
                }
            }
            Err(error) => {
                eprintln!("Could not save board {id}: {error}");
                for (reply, _) in covered {
                    let _ = reply.send(Err(error.clone()));
                }
            }
        }
    }

    /// Change the index, save it, then publish it. Nothing changes if saving fails.
    async fn update_index<R: Send>(&self, mutate: impl FnOnce(&mut Index) -> Result<R> + Send) -> Result<R> {
        let _gate = self.index_gate.lock().await;
        let mut next = (*self.snapshot()).clone();
        let result = mutate(&mut next)?;
        sort_boards(&mut next);
        let (file, saved) = (self.index_file.clone(), next.clone());
        blocking(move || write_json(&file, &saved, true)).await?;
        let next = Arc::new(next);
        *self.index.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = next.clone();
        self.index_dirty.store(false, Ordering::SeqCst);
        let _ = self.events.send(StoreEvent::Workspace { index: next });
        Ok(result)
    }

    /// Keep a board's sidebar row current without telling every client after each
    /// stroke; the file follows shortly, and board files stay authoritative anyway.
    async fn touch_index(self: &Arc<Self>, row: Summary) {
        let _gate = self.index_gate.lock().await;
        let mut next = (*self.snapshot()).clone();
        replace_row(&mut next, row);
        sort_boards(&mut next);
        *self.index.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = Arc::new(next);
        self.index_dirty.store(true, Ordering::SeqCst);
        if !self.flush_scheduled.swap(true, Ordering::SeqCst) {
            let inner = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(INDEX_FLUSH_DELAY).await;
                inner.flush_scheduled.store(false, Ordering::SeqCst);
                if !inner.closed.load(Ordering::SeqCst)
                    && let Err(error) = inner.flush_index(false).await {
                        eprintln!("Could not persist workspace metadata: {error}");
                    }
            });
        }
    }

    async fn flush_index(&self, always: bool) -> Result<()> {
        let _gate = self.index_gate.lock().await;
        if !always && !self.index_dirty.load(Ordering::SeqCst) {
            return Ok(());
        }
        let (file, index) = (self.index_file.clone(), self.snapshot());
        blocking(move || write_json(&file, &*index, true)).await?;
        self.index_dirty.store(false, Ordering::SeqCst);
        Ok(())
    }
}

fn replace_row(index: &mut Index, row: Summary) {
    match index.boards.iter().position(|b| b.id == row.id) {
        Some(at) => index.boards[at] = row,
        None => index.boards.push(row),
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        if let Some(lock) = lock_state(&self.lock).take() {
            lock.release();
        }
    }
}
