//! Storage core: merge rules, durability, recovery, locking, trash, search, folders.
//! Port of tests/storage-test.mjs and the store half of folders-test.mjs.
use quanta::{
    error::Error,
    model::{Board, StoreEvent},
    store::{NewBoard, NewInvitation, Store},
};
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
};

fn now() -> f64 {
    quanta::now_ms() as f64
}
fn note(id: &str, at: f64) -> Value {
    json!({ "id": id, "type": "note", "x": 1, "y": 2, "w": 100, "h": 80, "text": id, "updatedAt": at })
}
fn objects(entries: &[(&str, f64)]) -> Value {
    let map: serde_json::Map<String, Value> = entries.iter().map(|(id, at)| (id.to_string(), note(id, *at))).collect();
    json!({ "objects": map })
}
fn read_file(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).expect("file exists")).expect("valid json")
}
fn board_path(dir: &Path, id: &str) -> PathBuf {
    dir.join("boards").join(format!("{id}.json"))
}
fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}
fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/core-0.14")
}
async fn open(dir: &Path) -> Store {
    Store::open(dir).await.expect("store opens")
}
/// A store with one empty board filed nowhere.
async fn with_board() -> (tempfile::TempDir, Store, Arc<Board>) {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let board = store.create_board(NewBoard { name: Some("Test".into()), ..NewBoard::default() }).await.unwrap();
    (dir, store, board)
}
fn rejected(result: &Value) -> &Value {
    &result["rejected"]
}

// ------------------------------------------------------------- merge rules

#[tokio::test]
async fn newest_write_wins_and_ties_go_to_the_newcomer() {
    let (_dir, store, board) = with_board().await;
    let t = now();
    store.apply_ops(&board.id, objects(&[("a", t)]), None).await.unwrap();
    // Older: rejected, the sender is told the stored value.
    let mut older = objects(&[("a", t - 5.0)]);
    older["objects"]["a"]["text"] = "older".into();
    let result = store.apply_ops(&board.id, older, None).await.unwrap().unwrap();
    assert_eq!(rejected(&result)["objects"]["a"]["text"], "a");
    assert_eq!(store.board(&board.id).await.unwrap().unwrap().objects["a"]["text"], "a");
    // Same time: >= means the newcomer wins.
    let mut tie = objects(&[("a", t)]);
    tie["objects"]["a"]["text"] = "tie".into();
    let result = store.apply_ops(&board.id, tie, None).await.unwrap().unwrap();
    assert_eq!(rejected(&result)["objects"].as_object().unwrap().len(), 0, "{result}");
    assert_eq!(store.board(&board.id).await.unwrap().unwrap().objects["a"]["text"], "tie");
    // Newer wins.
    let mut newer = objects(&[("a", t + 5.0)]);
    newer["objects"]["a"]["text"] = "newer".into();
    store.apply_ops(&board.id, newer, None).await.unwrap();
    assert_eq!(store.board(&board.id).await.unwrap().unwrap().objects["a"]["text"], "newer");
}

#[tokio::test]
async fn a_card_changed_since_the_sender_saw_it_is_refused_even_when_theirs_is_newer() {
    let (_dir, store, board) = with_board().await;
    let t = now();
    let send = |at: f64, seen: f64| {
        let mut ops = objects(&[("a", at)]);
        ops["seen"] = json!({ "a": seen });
        store.apply_ops(&board.id, ops, None)
    };
    let refused = |result: Option<Value>| rejected(&result.unwrap())["objects"].get("a").map(|card| card["updatedAt"].as_f64().unwrap());
    assert_eq!(refused(send(t, 0.0).await.unwrap()), None);
    assert_eq!(refused(send(t + 50.25, 0.0).await.unwrap()), Some(t), "based on no card at all");
    assert_eq!(refused(send(t + 50.25, t).await.unwrap()), None);
    assert_eq!(refused(send(t + 50.25, t).await.unwrap()), None, "a retry whose answer got lost");
    assert_eq!(refused(send(t + 90.0, t).await.unwrap()), Some(t + 50.25));
    assert_eq!(refused(send(t + 90.0, t + 50.25).await.unwrap()), None);

    let delete = |seen: f64| store.apply_ops(&board.id, json!({ "deleted": { "a": t + 200.0 }, "seen": { "a": seen } }), None);
    assert_eq!(refused(delete(t + 50.25).await.unwrap()), Some(t + 90.0), "the same for a delete");
    assert!(store.board(&board.id).await.unwrap().unwrap().deleted.is_empty());
    assert_eq!(refused(delete(t + 90.0).await.unwrap()), None);
    assert!(store.board(&board.id).await.unwrap().unwrap().objects.is_empty());
}

#[tokio::test]
async fn tombstones_beat_older_writes_and_expire_after_a_day() {
    let (_dir, store, board) = with_board().await;
    let t = now();
    store.apply_ops(&board.id, objects(&[("a", t), ("b", t)]), None).await.unwrap();
    // A delete older than the object does not remove it...
    store.apply_ops(&board.id, json!({ "deleted": { "a": t - 10.0 } }), None).await.unwrap();
    assert!(store.board(&board.id).await.unwrap().unwrap().objects.contains_key("a"));
    // ...a delete at or after it does, and the tombstone blocks older re-adds.
    let result = store.apply_ops(&board.id, json!({ "deleted": { "b": t } }), None).await.unwrap().unwrap();
    assert!(rejected(&result)["objects"].as_object().unwrap().is_empty());
    let after = store.board(&board.id).await.unwrap().unwrap();
    assert!(!after.objects.contains_key("b"));
    assert_eq!(after.deleted["b"], t);
    let result = store.apply_ops(&board.id, objects(&[("b", t - 1.0)]), None).await.unwrap().unwrap();
    assert_eq!(rejected(&result)["deleted"]["b"], t, "the sender hears the tombstone: {result}");
    assert!(!store.board(&board.id).await.unwrap().unwrap().objects.contains_key("b"));
    // A newer write beats the tombstone.
    store.apply_ops(&board.id, objects(&[("b", t + 1.0)]), None).await.unwrap();
    assert!(store.board(&board.id).await.unwrap().unwrap().objects.contains_key("b"));
    // Tombstones older than 24 hours are forgotten at the next merge.
    let old = t - 25.0 * 3600.0 * 1000.0;
    store.apply_ops(&board.id, json!({ "deleted": { "ancient": old, "recent": t } }), None).await.unwrap();
    let after = store.board(&board.id).await.unwrap().unwrap();
    assert!(!after.deleted.contains_key("ancient"));
    assert!(after.deleted.contains_key("recent"));
}

#[tokio::test]
async fn strokes_and_settings_merge_and_the_event_carries_resulting_values() {
    let (_dir, store, board) = with_board().await;
    let mut events = store.subscribe();
    let t = now();
    let stroke = json!({ "id": "s1", "points": [[0, 0], [1, 1.5, 0.5]], "size": 2, "updatedAt": t });
    let ops = json!({ "strokes": { "s1": stroke }, "objects": { "o1": note("o1", t) }, "settings": { "background": "grid" } });
    let result = store.apply_ops(&board.id, ops, Some("client-1".into())).await.unwrap().unwrap();
    assert_eq!(result["rev"], 2);
    let ev = loop {
        if let StoreEvent::Ops { board_id, ops, rev, origin } = events.recv().await.unwrap() {
            break (board_id, ops, rev, origin);
        }
    };
    assert_eq!(ev.0, board.id);
    assert_eq!(ev.2, 2);
    assert_eq!(ev.3.as_deref(), Some("client-1"));
    assert_eq!(ev.1["strokes"]["s1"]["size"], 2);
    assert_eq!(ev.1["objects"]["o1"]["text"], "o1");
    assert_eq!(ev.1["settings"]["background"], "grid");
    let stored = store.board(&board.id).await.unwrap().unwrap();
    assert_eq!(stored.settings["background"], "grid");
    assert_eq!(stored.strokes.len(), 1);
}

#[tokio::test]
async fn invalid_ops_are_refused_with_400() {
    let (_dir, store, board) = with_board().await;
    let bad: Vec<(Value, &str)> = vec![
        (serde_json::from_str(r#"{"objects":{"__proto__":{}}}"#).unwrap(), "Unsafe"),
        (json!({ "objects": { "wrong": note("right", 1.0) } }), "map key"),
        (json!({ "objects": { "x": { "id": "x", "updatedAt": -1, "x": 0, "y": 0, "w": 1, "h": 1 } } }), "non-negative"),
        (json!({ "objects": { "x": { "id": "x", "updatedAt": 1, "x": 0, "y": 0, "w": -1, "h": 1 } } }), "negative"),
        (json!({ "strokes": { "s": { "id": "s", "updatedAt": 1, "size": 0, "points": [] } } }), "size"),
        (json!({ "strokes": { "s": { "id": "s", "updatedAt": 1, "size": 1, "points": [[1]] } } }), "2 or 3"),
        (json!({ "deleted": { "d": -1 } }), "Deletion"),
        (json!({ "settings": 5 }), "settings"),
        (json!([]), "ops must be an object"),
        (json!({ "objects": { "o": { "id": "o", "updatedAt": 1, "x": 0, "y": 0, "w": 1, "h": 1, "props": { "constructor": 1 } } } }), "Unsafe"),
    ];
    for (ops, needle) in bad {
        let error = store.apply_ops(&board.id, ops.clone(), None).await.expect_err(&ops.to_string());
        assert_eq!(error.status, 400, "{ops}");
        assert!(error.message.contains(needle), "{} should mention {needle}", error.message);
    }
    assert_eq!(store.board(&board.id).await.unwrap().unwrap().rev, 1, "nothing was applied");
    assert_eq!(store.board("../etc").await.unwrap_err().status, 400, "board ids are validated");
}

#[tokio::test]
async fn unknown_boards_answer_none() {
    let (_dir, store, _) = with_board().await;
    assert!(store.board("nope").await.unwrap().is_none());
    assert!(store.apply_ops("nope", json!({}), None).await.unwrap().is_none());
    assert!(store.patch_board("nope", json!({ "name": "x" })).await.unwrap().is_none());
    assert!(store.save_board("nope", json!({}), None).await.unwrap().is_none());
    assert!(store.restore_board("nope").await.unwrap().is_none());
    store.delete_board("nope").await.unwrap();
}

// -------------------------------------------------------- concurrency, disk

#[tokio::test]
async fn thirty_concurrent_ops_are_all_on_disk_before_they_are_acknowledged() {
    let (dir, store, board) = with_board().await;
    let t = now();
    let tasks: Vec<_> = (0..30)
        .map(|i| {
            let (store, id) = (store.clone(), board.id.clone());
            tokio::spawn(async move {
                let result = store.apply_ops(&id, objects(&[(&format!("n_{i}"), t + f64::from(i))]), None).await.unwrap().unwrap();
                // Acknowledged: the file must already contain this caller's change.
                let on_disk = read_file(&board_path_of(&store, &id));
                assert!(on_disk["objects"].get(format!("n_{i}")).is_some(), "ack before durable for {i}");
                result["rev"].as_u64().unwrap()
            })
        })
        .collect();
    let mut revs = Vec::new();
    for task in tasks {
        revs.push(task.await.unwrap());
    }
    revs.sort_unstable();
    assert_eq!(revs, (2..=31).collect::<Vec<u64>>(), "every op got its own revision");
    let disk = read_file(&board_path(dir.path(), &board.id));
    assert_eq!(disk["objects"].as_object().unwrap().len(), 30);
    assert_eq!(disk["rev"], 31);
    assert_eq!(store.board(&board.id).await.unwrap().unwrap().objects.len(), 30);
}

fn board_path_of(store: &Store, id: &str) -> PathBuf {
    // The store keeps boards beside its assets folder.
    store.assets_dir().parent().unwrap().join("boards").join(format!("{id}.json"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn writes_are_coalesced_under_load() {
    let (_dir, store, board) = with_board().await;
    let before = store.board_writes();
    let t = now();
    let tasks: Vec<_> = (0..400)
        .map(|i| {
            let (store, id) = (store.clone(), board.id.clone());
            tokio::spawn(async move { store.apply_ops(&id, objects(&[(&format!("n_{i}"), t + f64::from(i))]), None).await.unwrap().unwrap()["rev"].as_u64().unwrap() })
        })
        .collect();
    for task in tasks {
        task.await.unwrap();
    }
    let writes = store.board_writes() - before;
    let stored = store.board(&board.id).await.unwrap().unwrap();
    assert_eq!(stored.objects.len(), 400);
    assert_eq!(stored.rev, 401);
    assert!(writes < 400, "400 concurrent edits took {writes} disk writes");
}

#[tokio::test]
async fn a_failed_write_fails_its_callers_and_publishes_nothing() {
    let (dir, store, board) = with_board().await;
    let t = now();
    store.apply_ops(&board.id, objects(&[("kept", t)]), None).await.unwrap();
    // Backup rotation cannot replace a directory, so every write now fails.
    let backup = dir.path().join("boards").join(format!("{}.json.bak", board.id));
    let _ = fs::remove_file(&backup);
    fs::create_dir(&backup).unwrap();
    let calls: Vec<_> = (0..5)
        .map(|i| {
            let (store, id) = (store.clone(), board.id.clone());
            tokio::spawn(async move { store.apply_ops(&id, objects(&[(&format!("lost_{i}"), t + 1.0)]), None).await })
        })
        .collect();
    for call in calls {
        let error = call.await.unwrap().expect_err("covered callers must hear about the failure");
        assert_eq!(error.status, 500);
    }
    let seen = store.board(&board.id).await.unwrap().unwrap();
    assert!(seen.objects.contains_key("kept"));
    assert!(!seen.objects.keys().any(|key| key.starts_with("lost_")), "in-memory board must not run ahead of what was acknowledged");
    assert_eq!(seen.rev, 2);
    let mut events = store.subscribe();
    fs::remove_dir(&backup).unwrap();
    // After the fault clears, the next edit works and starts from the acknowledged state.
    let result = store.apply_ops(&board.id, objects(&[("after", t + 2.0)]), None).await.unwrap().unwrap();
    assert_eq!(result["rev"], 3);
    let on_disk = read_file(&board_path(dir.path(), &board.id));
    assert!(on_disk["objects"].get("after").is_some() && on_disk["objects"].get("lost_0").is_none());
    // Only the successful change was announced.
    match events.recv().await.unwrap() {
        StoreEvent::Ops { ops, .. } => assert!(ops["objects"].get("after").is_some() && ops["objects"].get("lost_0").is_none()),
        other => panic!("unexpected {other:?}"),
    }
}

#[tokio::test]
async fn one_bad_job_in_a_batch_does_not_spoil_the_others() {
    let (_dir, store, board) = with_board().await;
    let t = now();
    let good = store.apply_ops(&board.id, objects(&[("ok", t)]), None);
    let bad = store.patch_board(&board.id, json!({ "folderId": "no-such-folder" }));
    let also_good = store.patch_board(&board.id, json!({ "name": "Renamed" }));
    let (good, bad, also_good) = tokio::join!(good, bad, also_good);
    assert!(good.unwrap().is_some());
    assert_eq!(bad.unwrap_err().message, "Folder not found");
    assert!(also_good.unwrap().is_some());
    let stored = store.board(&board.id).await.unwrap().unwrap();
    assert_eq!(stored.name, "Renamed");
    assert!(stored.objects.contains_key("ok"));
    assert_eq!(stored.rev, 3, "the refused job used no revision");
}

// ---------------------------------------------------------------- recovery

#[tokio::test]
async fn a_damaged_board_file_recovers_from_its_backup() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let board = store.create_board(NewBoard { name: Some("Crash".into()), ..NewBoard::default() }).await.unwrap();
    let t = now();
    store.apply_ops(&board.id, objects(&[("first", t)]), None).await.unwrap();
    store.apply_ops(&board.id, objects(&[("second", t + 1.0)]), None).await.unwrap();
    store.close().await.unwrap();
    let file = board_path(dir.path(), &board.id);
    assert!(PathBuf::from(format!("{}.bak", file.display())).exists());
    // A torn write: the main file is garbage, the backup holds the previous revision.
    fs::write(&file, b"{\"id\": \"truncat").unwrap();
    let store = open(dir.path()).await;
    let recovered = store.board(&board.id).await.unwrap().unwrap();
    assert!(recovered.objects.contains_key("first"));
    assert!(!recovered.objects.contains_key("second"), "the backup is one revision behind");
    let names: Vec<String> = fs::read_dir(dir.path().join("boards")).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert!(names.iter().any(|n| n.contains(".json.corrupt-")), "damaged bytes are kept for inspection: {names:?}");
    assert!(read_file(&file)["objects"].get("first").is_some(), "the recovered copy was put back");
    store.close().await.unwrap();
}

#[tokio::test]
async fn a_missing_main_file_recovers_from_its_backup() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let board = store.create_board(NewBoard::default()).await.unwrap();
    store.apply_ops(&board.id, objects(&[("a", now())]), None).await.unwrap();
    store.close().await.unwrap();
    fs::remove_file(board_path(dir.path(), &board.id)).unwrap();
    let store = open(dir.path()).await;
    let recovered = store.board(&board.id).await.unwrap().expect("recovered from the backup");
    assert!(recovered.objects.is_empty(), "the backup is the revision before the edit");
    assert!(store.index().boards.iter().any(|b| b.id == board.id));
    store.close().await.unwrap();
}

#[tokio::test]
async fn unrecoverable_data_is_never_silently_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let board = store.create_board(NewBoard::default()).await.unwrap();
    store.close().await.unwrap();
    let file = board_path(dir.path(), &board.id);
    fs::write(&file, "{bad").unwrap();
    let _ = fs::remove_file(format!("{}.bak", file.display()));
    let error = Store::open(dir.path()).await.err().expect("must refuse to start");
    assert!(error.message.contains("Unable to load data file"), "{}", error.message);
    assert_eq!(fs::read_to_string(&file).unwrap(), "{bad", "the damaged file is untouched");
    // The failed start must not leave the folder locked.
    fs::write(&file, serde_json::to_vec(&*board).unwrap()).unwrap();
    open(dir.path()).await.close().await.unwrap();
}

#[tokio::test]
async fn a_file_named_for_another_board_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let board = store.create_board(NewBoard::default()).await.unwrap();
    store.close().await.unwrap();
    fs::copy(board_path(dir.path(), &board.id), board_path(dir.path(), "other_name")).unwrap();
    let error = Store::open(dir.path()).await.err().unwrap();
    assert!(error.message.contains("Invalid board data: other_name.json"), "{}", error.message);
}

#[tokio::test]
async fn the_index_is_rebuilt_from_board_files() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let folder = store.create_folder("Keep me", None).await.unwrap();
    let a = store.create_board(NewBoard { name: Some("A".into()), ..NewBoard::default() }).await.unwrap();
    store.apply_ops(&a.id, objects(&[("x", now())]), None).await.unwrap();
    store.close().await.unwrap();
    // A crash left the index empty (or out of date): board files are authoritative.
    fs::write(dir.path().join("index.json"), r#"{"folders":[],"boards":[]}"#).unwrap();
    let store = open(dir.path()).await;
    let row = store.index().boards.iter().find(|b| b.id == a.id).cloned().expect("recovered row");
    assert_eq!(row.objects, 1);
    assert_eq!(row.rev, 2);
    assert!(store.index().folders.is_empty(), "folders live only in the index: {folder}");
    store.close().await.unwrap();
    // A damaged index falls back to its own backup, folders included.
    let store = open(dir.path()).await;
    let folder = store.create_folder("Second", None).await.unwrap();
    store.close().await.unwrap();
    fs::write(dir.path().join("index.json"), "{oops").unwrap();
    let store = open(dir.path()).await;
    assert!(store.index().folders.iter().any(|f| f.id == folder["id"].as_str().unwrap()));
    store.close().await.unwrap();
}

#[tokio::test]
async fn sidebar_rows_follow_edits_and_survive_a_clean_close() {
    let (dir, store, board) = with_board().await;
    store.apply_ops(&board.id, objects(&[("a", now()), ("b", now())]), None).await.unwrap();
    let row = store.index().boards.iter().find(|b| b.id == board.id).cloned().unwrap();
    assert_eq!((row.objects, row.rev), (2, 2));
    store.close().await.unwrap();
    let on_disk = read_file(&dir.path().join("index.json"));
    let stored = on_disk["boards"].as_array().unwrap().iter().find(|b| b["id"] == board.id.as_str()).unwrap().clone();
    assert_eq!(stored["objects"], 2);
    assert!(stored.get("kind").is_none() && stored.get("pages").is_none(), "summaries omit kind and pages: {stored}");
    assert!(!dir.path().join(".quanta.lock").exists(), "close gives the folder back");
}

// ------------------------------------------------------------ the 0.14 format

#[tokio::test]
async fn new_boards_do_not_write_kind_and_numbers_stay_integers() {
    let (dir, store, board) = with_board().await;
    store.apply_ops(&board.id, objects(&[("a", 1_700_000_000_123.0)]), None).await.unwrap();
    store.close().await.unwrap();
    let text = fs::read_to_string(board_path(dir.path(), &board.id)).unwrap();
    let value: Value = serde_json::from_str(&text).unwrap();
    assert!(value.get("kind").is_none(), "new boards carry no kind");
    for key in ["createdAt", "updatedAt"] {
        let needle = format!("\"{key}\":");
        let at = text.find(&needle).unwrap() + needle.len();
        let digits: String = text[at..].chars().take_while(|c| c.is_ascii_digit()).collect();
        let after = text[at + digits.len()..].chars().next().unwrap();
        assert!(digits.len() >= 13 && matches!(after, ',' | '}'), "{key} must be a plain integer, got {digits}{after}");
    }
    assert!(text.contains("\"updatedAt\":1700000000123"), "entity timestamps round-trip: {text}");
    let index = fs::read_to_string(dir.path().join("index.json")).unwrap();
    // Random board IDs can contain "e1". Examine numbers only.
    fn check_numbers(value: &Value) {
        match value {
            Value::Number(n) => assert!(n.is_i64() || n.is_u64(), "expected an integer, got {n}"),
            Value::Array(items) => items.iter().for_each(check_numbers),
            Value::Object(fields) => fields.values().for_each(check_numbers),
            _ => {}
        }
    }
    check_numbers(&serde_json::from_str(&index).unwrap());
}

#[tokio::test]
async fn a_014_data_folder_opens_unchanged_and_round_trips() {
    let dir = tempfile::tempdir().unwrap();
    copy_dir(&fixture().join("workspace"), dir.path());
    let expected: Value = read_file(&fixture().join("expected.json"));
    let store = open(dir.path()).await;
    let index = store.index();
    assert_eq!(index.boards.len(), 5);
    assert_eq!(index.folders.len(), 3);
    assert_eq!(index.links.len(), 1);
    let mut ids: Vec<String> = fs::read_dir(dir.path().join("boards")).unwrap().filter_map(|e| e.unwrap().file_name().to_str().and_then(|n| n.strip_suffix(".json")).map(String::from)).collect();
    ids.sort();
    assert_eq!(ids.len(), 5);
    for id in &ids {
        let original = read_file(&board_path(dir.path(), id));
        let board = store.board(id).await.unwrap().unwrap();
        // Same content, every field (kind, flags and unknown fields included).
        assert_eq!(serde_json::to_value(&*board).unwrap(), original, "board {id} changed on load");
        // And the same bytes, except where JavaScript and Rust print an exotic float differently.
        let bytes = serde_json::to_string(&*board).unwrap();
        if !bytes.contains("e21") {
            assert_eq!(bytes, fs::read_to_string(board_path(dir.path(), id)).unwrap(), "board {id} bytes");
        }
    }
    let notebook = store.board(expected["boards"]["notebook"].as_str().unwrap()).await.unwrap().unwrap();
    assert_eq!(notebook.extra["kind"], "notebook", "an old notebook keeps its kind on disk");
    assert_eq!(notebook.settings["notesNotebook"], true);
    assert_eq!(notebook.objects["page_1"]["props"]["page"], true);
    let loose = store.board(expected["boards"]["loose"].as_str().unwrap()).await.unwrap().unwrap();
    assert_eq!(loose.extra["futureField"]["b"][2], "x", "unknown fields are kept");
    assert_eq!(loose.settings["flashcards"][0]["q"], "q");
    // Rewriting a board (any edit) keeps every untouched field byte for byte in content.
    let before = serde_json::to_value(&*notebook).unwrap();
    store.patch_board(&notebook.id, json!({})).await.unwrap();
    store.close().await.unwrap();
    let mut after = read_file(&board_path(dir.path(), &notebook.id));
    let mut expected_after = before.clone();
    for value in [&mut after, &mut expected_after] {
        value.as_object_mut().unwrap().remove("rev");
        value.as_object_mut().unwrap().remove("updatedAt");
    }
    assert_eq!(after, expected_after);
    // The tombstone-bearing board still has its old tombstone: it is pruned only by merges.
    let plan = read_file(&board_path(dir.path(), expected["boards"]["plan"].as_str().unwrap()));
    assert!(plan["deleted"].get("n_gone").is_some());
    assert_eq!(plan["audioNote"], "kept");
    // The trash holds the deleted board and it can come back.
    let store = open(dir.path()).await;
    let trash = store.deleted_boards().await.unwrap();
    assert_eq!(trash.len(), 1);
    assert_eq!(trash[0]["id"], expected["boards"]["deleted"]);
    assert!(trash[0].get("kind").is_none());
    let restored = store.restore_board(expected["boards"]["deleted"].as_str().unwrap()).await.unwrap().unwrap();
    assert_eq!(restored.objects["k_one"]["text"], "in the trash");
    store.close().await.unwrap();
}

#[tokio::test]
async fn a_014_invitations_still_work_and_never_show_their_hash() {
    let dir = tempfile::tempdir().unwrap();
    copy_dir(&fixture().join("workspace"), dir.path());
    let expected: Value = read_file(&fixture().join("expected.json"));
    let store = open(dir.path()).await;
    let access = quanta::access::invitation_access(&store.index(), expected["aliceToken"].as_str().unwrap()).unwrap();
    assert_eq!(access.folder_id.as_deref(), expected["folders"]["research"].as_str());
    assert!(!access.read_only, "an invitation without a role can edit");
    let view = quanta::access::visible_workspace(&store.index(), &access);
    assert_eq!(view["boards"].as_array().unwrap().len(), 2);
    assert!(!view.to_string().contains("hash"));
    store.close().await.unwrap();
}

// ---------------------------------------------------------- trash and restore

#[tokio::test]
async fn deleted_boards_go_to_the_trash_and_can_be_restored() {
    let (dir, store, board) = with_board().await;
    let t = now();
    store.apply_ops(&board.id, objects(&[("a", t), ("b", t)]), None).await.unwrap();
    let other = store.create_board(NewBoard { name: Some("Other".into()), ..NewBoard::default() }).await.unwrap();
    store.set_link(&board.id, &other.id, true).await.unwrap();
    let link = store.create_board_invitation(&board.id, NewInvitation { name: "G".into(), ..NewInvitation::default() }).await.unwrap();
    let mut events = store.subscribe();
    store.delete_board(&board.id).await.unwrap();
    assert!(store.board(&board.id).await.unwrap().is_none(), "a deleted board cannot resurrect from its backup");
    assert!(!board_path(dir.path(), &board.id).exists());
    assert!(!PathBuf::from(format!("{}.bak", board_path(dir.path(), &board.id).display())).exists());
    assert!(store.deleted_boards().await.unwrap().iter().any(|b| b["id"] == board.id.as_str()));
    let index = store.index();
    assert!(!index.boards.iter().any(|b| b.id == board.id));
    assert!(index.links.is_empty(), "links to the board go with it");
    assert!(index.invitations.is_empty(), "its single-board links go too");
    let mut saw_deleted = false;
    while let Ok(event) = events.try_recv() {
        saw_deleted |= matches!(event, StoreEvent::BoardDeleted { ref id } if *id == board.id);
    }
    assert!(saw_deleted);
    assert!(quanta::access::invitation_access(&index, link["token"].as_str().unwrap()).is_err(), "the link no longer opens anything");
    let restored = store.restore_board(&board.id).await.unwrap().unwrap();
    assert_eq!(restored.objects.len(), 2);
    assert!(store.deleted_boards().await.unwrap().is_empty());
    assert_eq!(store.restore_board(&board.id).await.unwrap_err().status, 409);
    assert!(store.index().boards.iter().any(|b| b.id == board.id));
    store.close().await.unwrap();
}

// ---------------------------------------------------------------- search

#[tokio::test]
async fn search_finds_names_and_text_and_respects_limits_and_scope() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let a = store.create_board(NewBoard { name: Some("Quantum plan".into()), ..NewBoard::default() }).await.unwrap();
    let b = store.create_board(NewBoard { name: Some("Other".into()), ..NewBoard::default() }).await.unwrap();
    let mut long = note("long", now());
    long["text"] = format!("{}needle{}", "x".repeat(100), "y".repeat(300)).into();
    long["props"] = json!({ "pdfText": "hidden pdf words" });
    store.apply_ops(&a.id, json!({ "objects": { "long": long, "n1": note("n1", now()) } }), None).await.unwrap();
    store.apply_ops(&b.id, json!({ "objects": { "m1": { "id": "m1", "type": "note", "x": 0, "y": 0, "w": 1, "h": 1, "text": "Needle again", "updatedAt": 5 } } }), None).await.unwrap();
    assert!(store.search("   ", 40, None).await.unwrap().is_empty());
    let hits = store.search("NEEDLE", 40, None).await.unwrap();
    assert_eq!(hits.len(), 2, "{hits:?}");
    let first = hits.iter().find(|h| h["boardId"] == a.id.as_str()).unwrap();
    assert_eq!(first["objectId"], "long");
    assert_eq!(first["kind"], "note");
    let text = first["text"].as_str().unwrap();
    assert!(text.contains("needle") && text.chars().count() == 160, "snippet is a 160 character window: {}", text.chars().count());
    assert!(text.starts_with(&"x".repeat(40)), "the window starts 40 characters before the match");
    let by_name = store.search("quantum", 40, None).await.unwrap();
    assert_eq!(by_name[0]["kind"], "board");
    assert_eq!(by_name[0]["text"], "Quantum plan");
    assert_eq!(store.search("pdf words", 40, None).await.unwrap().len(), 1);
    let only_b = vec![b.id.clone()];
    let scoped = store.search("needle", 40, Some(&only_b)).await.unwrap();
    assert_eq!(scoped.len(), 1);
    assert_eq!(scoped[0]["boardId"], b.id.as_str());
    assert_eq!(store.search("needle", 1, None).await.unwrap().len(), 1);
    store.close().await.unwrap();
}

// ---------------------------------------------------- folders, links, rules

#[tokio::test]
async fn folders_nest_without_cycles_and_deleting_keeps_the_contents() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let root = store.create_folder("Research", None).await.unwrap();
    let root_id = root["id"].as_str().unwrap().to_string();
    let nested = store.create_folder("  Experiments  ", Some(&root_id)).await.unwrap();
    let nested_id = nested["id"].as_str().unwrap().to_string();
    assert_eq!(nested["name"], "Experiments");
    assert_eq!(store.create_folder("   ", None).await.unwrap()["name"], "New folder");
    assert_eq!(store.create_folder("Invalid", Some("missing")).await.unwrap_err().message, "Folder not found");
    assert_eq!(store.create_board(NewBoard { folder_id: Some("missing".into()), ..NewBoard::default() }).await.unwrap_err().message, "Folder not found");
    let error = store.patch_folder(&root_id, json!({ "parentId": nested_id })).await.unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (400, "A folder cannot be moved inside itself"));
    assert!(store.patch_folder(&root_id, json!({ "parentId": root_id })).await.is_err(), "not into itself either");
    assert_eq!(store.patch_folder(&nested_id, json!({ "parentId": "missing" })).await.unwrap_err().message, "Folder not found");
    assert!(store.patch_folder("unknown", json!({ "name": "x" })).await.unwrap().is_none());
    let renamed = store.patch_folder(&nested_id, json!({ "name": "Lab", "parentId": null })).await.unwrap().unwrap();
    assert_eq!(renamed["name"], "Lab");
    assert!(renamed.get("invitations").is_none());
    store.patch_folder(&nested_id, json!({ "parentId": root_id })).await.unwrap();
    let board = store.create_board(NewBoard { name: Some("In root".into()), folder_id: Some(root_id.clone()), ..NewBoard::default() }).await.unwrap();
    let deep = store.create_board(NewBoard { name: Some("Deep".into()), folder_id: Some(nested_id.clone()), ..NewBoard::default() }).await.unwrap();
    let invite = store.create_invitation(&root_id, NewInvitation { name: "Alice".into(), ..NewInvitation::default() }).await.unwrap();
    store.delete_folder(&root_id).await.unwrap();
    let index = store.index();
    assert_eq!(index.boards.iter().find(|b| b.id == board.id).unwrap().folder_id, None, "boards move to the parent");
    assert_eq!(index.folders.iter().find(|f| f.id == nested_id).unwrap().parent_id, None, "subfolders move up");
    assert_eq!(index.boards.iter().find(|b| b.id == deep.id).unwrap().folder_id.as_deref(), Some(nested_id.as_str()));
    assert!(quanta::access::invitation_access(&index, invite["token"].as_str().unwrap()).is_err(), "a deleted folder's invitations stop working");
    store.close().await.unwrap();
    // The move survives a restart because board files record it.
    let store = open(dir.path()).await;
    assert_eq!(store.index().boards.iter().find(|b| b.id == board.id).unwrap().folder_id, None);
    assert!(store.board(&board.id).await.unwrap().unwrap().folder_id.is_none());
    store.close().await.unwrap();
}

#[tokio::test]
async fn links_are_undirected_deduplicated_and_validated() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let a = store.create_board(NewBoard::default()).await.unwrap();
    let b = store.create_board(NewBoard::default()).await.unwrap();
    let c = store.create_board(NewBoard::default()).await.unwrap();
    store.set_link(&a.id, &b.id, true).await.unwrap();
    store.set_link(&b.id, &a.id, true).await.unwrap();
    store.set_link(&a.id, &c.id, true).await.unwrap();
    assert_eq!(store.index().links.len(), 2);
    store.set_link(&c.id, &a.id, false).await.unwrap();
    assert_eq!(store.index().links.len(), 1);
    assert_eq!(store.set_link(&a.id, &a.id, true).await.unwrap_err().message, "Choose a different board");
    assert_eq!(store.set_link(&a.id, "ghost", true).await.unwrap_err().status, 404);
    store.close().await.unwrap();
    let store = open(dir.path()).await;
    assert_eq!(store.index().links.len(), 1, "links survive a restart");
    store.close().await.unwrap();
}

#[tokio::test]
async fn creating_boards_from_a_document_and_renaming() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let t = now();
    let doc = json!({ "kind": "notebook", "name": "From doc", "objects": { "o": note("o", t) }, "settings": { "background": "grid" }, "id": "evil", "rev": 99 });
    let board = store.create_board(NewBoard { doc: Some(doc), ..NewBoard::default() }).await.unwrap();
    assert_ne!(board.id, "evil");
    assert_eq!(board.rev, 1);
    assert_eq!(board.name, "From doc", "a document's own name is used when none is given");
    assert!(board.extra.get("kind").is_none());
    assert_eq!(board.settings["background"], "grid");
    let named = store.create_board(NewBoard { name: Some("Given".into()), doc: Some(json!({ "name": "ignored" })), ..NewBoard::default() }).await.unwrap();
    assert_eq!(named.name, "Given");
    assert_eq!(store.create_board(NewBoard { doc: Some(json!({ "objects": { "bad": 1 } })), ..NewBoard::default() }).await.unwrap_err().status, 400);
    let patched = store.patch_board(&board.id, json!({ "name": "  Renamed  ", "settings": { "pen": "ink" } })).await.unwrap().unwrap();
    assert_eq!(patched["name"], "Renamed");
    assert!(patched.get("objects").is_none(), "a patch answers with the board's details, not its contents");
    let saved = store.save_board(&board.id, json!({ "name": "Saved name", "objects": { "p": note("p", t) } }), None).await.unwrap().unwrap();
    assert_eq!(saved.name, "Saved name");
    assert_eq!(saved.objects.len(), 2);
    assert_eq!(store.index().boards.iter().find(|b| b.id == board.id).unwrap().name, "Saved name");
    assert_eq!(store.patch_board(&board.id, json!({ "name": "x".repeat(300) })).await.unwrap().unwrap()["name"].as_str().unwrap().len(), 120);
    store.close().await.unwrap();
}

#[tokio::test]
async fn a_first_start_is_seeded_once() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let index = store.index();
    assert_eq!(index.boards.len(), 1);
    assert_eq!(index.folders[0].name, "My boards");
    let board = store.board(&index.boards[0].id).await.unwrap().unwrap();
    assert_eq!(board.name, "Welcome board");
    assert_eq!(board.folder_id.as_deref(), Some("f_welcome"));
    assert_eq!(board.objects.len(), 11);
    assert!(board.extra.get("kind").is_none());
    let markdown = quanta::store::board_to_markdown(&board);
    assert!(markdown.starts_with("# Welcome board\n\n## Start here `"), "{markdown}");
    assert!(markdown.contains("- **code (javascript)**") && markdown.contains("- **plot**"));
    store.close().await.unwrap();
    let store = open(dir.path()).await;
    assert_eq!(store.index().boards.len(), 1, "a second start does not seed again");
    store.close().await.unwrap();
}

#[test]
fn markdown_export_orders_describes_and_groups_objects() {
    let mut board: Board = serde_json::from_value(json!({ "id": "b", "name": "Export", "folderId": null, "rev": 1, "createdAt": 1, "updatedAt": 1 })).unwrap();
    let mut add = |value: Value| { board.objects.insert(value["id"].as_str().unwrap().to_string(), Arc::new(value)); };
    add(json!({ "id": "f1", "type": "frame", "x": 0, "y": 0, "w": 500, "h": 300, "text": "Intro" }));
    add(json!({ "id": "n2", "type": "note", "x": 50, "y": 100, "w": 10, "h": 10, "text": "line one\nline two" }));
    add(json!({ "id": "n1", "type": "note", "x": 50, "y": 10, "w": 10, "h": 10, "text": "" }));
    add(json!({ "id": "c1", "type": "code", "x": 60, "y": 150, "w": 10, "h": 10, "text": "1+1", "props": { "lang": "python", "output": { "text": "2" } } }));
    add(json!({ "id": "a1", "type": "arrow", "x": 70, "y": 160, "w": 10, "h": 2, "props": { "from": "n1", "to": "n2" } }));
    add(json!({ "id": "m1", "type": "comment", "x": 80, "y": 170, "w": 10, "h": 10, "props": { "thread": [{ "author": "A", "text": "hi" }, { "author": "B", "text": "yo" }] } }));
    add(json!({ "id": "far", "type": "text", "x": 900, "y": 900, "w": 10, "h": 10, "text": "outside" }));
    board.strokes.insert("s".into(), Arc::new(json!({ "id": "s" })));
    let markdown = quanta::store::board_to_markdown(&board);
    let expected = [
        "# Export",
        "",
        "## Intro `f1`",
        "",
        "- **note** `n1` (empty)",
        "- **note** `n2`: line one line two",
        "- **code (python)** `c1`",
        "",
        "```python",
        "1+1",
        "```",
        "",
        "Output:",
        "```",
        "2",
        "```",
        "",
        "- **arrow** `a1` from n1 to n2",
        "- **comment** `m1`: A: hi / B: yo",
        "",
        "## Outside frames",
        "",
        "- **text** `far`: outside",
        "",
        "_1 handwritten stroke not shown._",
    ]
    .join("\n");
    assert_eq!(markdown, expected);
}

// ------------------------------------------------------------ invitations

#[tokio::test]
async fn invitations_carry_roles_and_never_return_a_hash() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let folder = store.create_folder("Team", None).await.unwrap();
    let folder_id = folder["id"].as_str().unwrap();
    let edit = store.create_invitation(folder_id, NewInvitation { name: "Alice".into(), ..NewInvitation::default() }).await.unwrap();
    let view = store.create_invitation(folder_id, NewInvitation { name: "Bob".into(), role: Some("view".into()), ..NewInvitation::default() }).await.unwrap();
    assert_eq!(edit["role"], "edit");
    assert_eq!(view["role"], "view");
    assert_eq!(edit["token"].as_str().unwrap().len(), 43);
    for value in [&edit, &view] {
        assert!(value.get("hash").is_none());
    }
    assert!(store.create_invitation(folder_id, NewInvitation { name: "  ".into(), ..NewInvitation::default() }).await.unwrap_err().message.contains("Enter a person's name"));
    assert_eq!(store.create_invitation(folder_id, NewInvitation { name: "X".into(), role: Some("admin".into()), ..NewInvitation::default() }).await.unwrap_err().status, 400);
    assert_eq!(store.create_invitation("ghost", NewInvitation { name: "X".into(), ..NewInvitation::default() }).await.unwrap_err().status, 404);
    let hosted = store.create_invitation(folder_id, NewInvitation { name: "H".into(), email: Some("h@example.com".into()), expires_at: Some(4_102_444_800_000.0), ..NewInvitation::default() }).await.unwrap();
    assert_eq!(hosted["email"], "h@example.com");
    assert_eq!(hosted["expiresAt"], 4_102_444_800_000_i64);
    let disk = fs::read_to_string(dir.path().join("index.json")).unwrap();
    assert!(disk.contains(edit["id"].as_str().unwrap()) && !disk.contains(edit["token"].as_str().unwrap()), "only hashes are stored");
    assert!(disk.contains("\"expiresAt\":4102444800000"));
    // Folder listings for the owner hide hashes as well.
    let listing = quanta::store::folder_invitations(&store.index().folders[0].clone());
    assert!(!serde_json::to_string(&listing).unwrap().contains("hash"));
    store.revoke_invitation(folder_id, edit["id"].as_str().unwrap()).await.unwrap();
    assert!(quanta::access::invitation_access(&store.index(), edit["token"].as_str().unwrap()).is_err());
    assert!(quanta::access::invitation_access(&store.index(), view["token"].as_str().unwrap()).unwrap().read_only);
    assert_eq!(store.revoke_invitation("ghost", "x").await.unwrap_err().status, 404);
    let mut many = 0;
    while store.create_invitation(folder_id, NewInvitation { name: "n".into(), ..NewInvitation::default() }).await.is_ok() {
        many += 1;
    }
    assert_eq!(many, 100 - 2, "a folder holds up to 100 invitations");
    store.close().await.unwrap();
}

// ----------------------------------------------------------------- editing

#[tokio::test]
async fn edit_board_runs_on_a_copy_and_announces_the_whole_board() {
    let (_dir, store, board) = with_board().await;
    let mut events = store.subscribe();
    let t = now();
    let count = store
        .edit_board(&board.id, Some("server".into()), move |doc| {
            doc.objects.insert("e1".into(), Arc::new(note("e1", t)));
            Ok(doc.objects.len())
        })
        .await
        .unwrap();
    assert_eq!(count, Some(1));
    match events.recv().await.unwrap() {
        StoreEvent::Board { board: sent, origin } => {
            assert_eq!(origin.as_deref(), Some("server"));
            assert!(sent.objects.contains_key("e1"));
            assert_eq!(sent.rev, 2);
        }
        other => panic!("unexpected {other:?}"),
    }
    // A failing edit changes nothing, even if it already touched its copy.
    let refused: Result<Option<()>, Error> = store.edit_board(&board.id, None, |doc| { doc.objects.clear(); Err(Error::bad("no")) }).await;
    assert_eq!(refused.unwrap_err().message, "no");
    // An edit that leaves the board invalid is refused too.
    let invalid: Result<Option<()>, Error> = store.edit_board(&board.id, None, |doc| { doc.objects.insert("bad id!".into(), Arc::new(json!({ "id": "bad id!" }))); Ok(()) }).await;
    assert_eq!(invalid.unwrap_err().status, 400);
    let stored = store.board(&board.id).await.unwrap().unwrap();
    assert_eq!(stored.objects.len(), 1);
    assert_eq!(stored.rev, 2);
    assert!(store.edit_board("ghost", None, |_| Ok(())).await.unwrap().is_none());
}

// ---------------------------------------------------------------- assets

#[tokio::test]
async fn assets_are_stored_by_content_hash() {
    let (dir, store, _) = with_board().await;
    let first = store.save_asset(b"private image", "image/png").await.unwrap();
    let again = store.save_asset(b"private image", "IMAGE/PNG; charset=binary").await.unwrap();
    assert_eq!(first, again, "identical uploads share one file");
    assert_eq!(first["bytes"], 13);
    let url = first["url"].as_str().unwrap();
    assert!(url.starts_with("/assets/") && url.ends_with(".png") && url.len() == "/assets/".len() + 32 + 4);
    let name = url.trim_start_matches("/assets/");
    assert_eq!(fs::read(store.asset_path(name).unwrap()).unwrap(), b"private image");
    assert!(dir.path().join("assets").join(name).exists());
    assert_eq!(store.save_asset(b"x", "text/html").await.unwrap_err().status, 415);
    for bad in ["../x.png", "abc.png", &format!("{}.exe", "a".repeat(32)), &format!("{}.png", "G".repeat(32)), ""] {
        assert!(store.asset_path(bad).is_none(), "{bad}");
    }
    assert!(store.asset_path(&format!("{}.pdf", "0".repeat(32))).is_some());
}

// ----------------------------------------------------------------- locking

fn dead_pid() -> u32 {
    let mut child = Command::new(std::env::current_exe().unwrap()).arg("--list").stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();
    let pid = child.id();
    child.wait().unwrap();
    pid
}

#[tokio::test]
async fn a_second_open_in_the_same_process_names_the_pid() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(dir.path()).await;
    let error = Store::open(dir.path()).await.err().expect("locked");
    assert_eq!(error.message, format!("This workspace is already open in Quanta process {}. Use the existing server.", std::process::id()));
    assert!(error.message.contains("already open"));
    // The lock file has the format 0.14 writes.
    let lease: Value = serde_json::from_str(&fs::read_to_string(dir.path().join(".quanta.lock")).unwrap()).unwrap();
    assert_eq!(lease["pid"], std::process::id());
    assert!(lease["token"].as_str().is_some_and(|t| t.len() == 36));
    store.close().await.unwrap();
    assert!(!dir.path().join(".quanta.lock").exists());
    open(dir.path()).await.close().await.unwrap();
}

#[tokio::test]
async fn a_stale_lock_from_a_dead_process_is_taken_over() {
    let dir = tempfile::tempdir().unwrap();
    let pid = dead_pid();
    assert!(!quanta::store::pid_alive(pid) && quanta::store::pid_alive(std::process::id()));
    // Exactly what 0.14 leaves behind after a crash.
    fs::write(dir.path().join(".quanta.lock"), format!(r#"{{"pid":{pid},"token":"6f1c3b6e-0000-4000-8000-000000000000"}}"#)).unwrap();
    let store = open(dir.path()).await;
    let lease: Value = serde_json::from_str(&fs::read_to_string(dir.path().join(".quanta.lock")).unwrap()).unwrap();
    assert_eq!(lease["pid"], std::process::id(), "the stale lease was replaced");
    store.close().await.unwrap();
}

#[tokio::test]
async fn a_lock_of_a_live_foreign_format_or_garbage_blocks_startup() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path()).unwrap();
    fs::write(dir.path().join(".quanta.lock"), r#"{"pid":1,"token":"x"}"#).unwrap();
    // pid 1 is alive on Unix; on Windows it is not a process we can open, so only check the shape there.
    if cfg!(unix) {
        let error = Store::open(dir.path()).await.err().unwrap();
        assert!(error.message.contains("already open in Quanta process 1"), "{}", error.message);
    }
    fs::write(dir.path().join(".quanta.lock"), "nonportable test lease").unwrap();
    let error = Store::open(dir.path()).await.err().unwrap();
    assert!(error.message.contains("Workspace lock is incomplete"), "{}", error.message);
    assert!(dir.path().join(".quanta.lock").exists(), "an unreadable lock is never deleted");
}

/// Not a test by itself: the second process of `two_processes_cannot_share_a_folder`.
#[test]
fn lock_holder_helper() {
    let Ok(dir) = std::env::var("QUANTA_TEST_HOLD_DIR") else { return };
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    runtime.block_on(async {
        let store = Store::open(Path::new(&dir)).await.expect("helper opens the folder");
        println!("HOLDER-READY");
        std::io::stdout().flush().unwrap();
        let mut line = String::new();
        let _ = std::io::stdin().read_line(&mut line);
        store.close().await.unwrap();
    });
}

fn start_holder(dir: &Path) -> (std::process::Child, BufReader<std::process::ChildStdout>) {
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "lock_holder_helper", "--nocapture", "--test-threads=1"])
        .env("QUANTA_TEST_HOLD_DIR", dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    let mut out = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    loop {
        line.clear();
        assert!(out.read_line(&mut line).unwrap() > 0, "helper exited before it was ready");
        if line.contains("HOLDER-READY") {
            break;
        }
    }
    (child, out)
}

#[tokio::test]
async fn two_processes_cannot_share_a_folder() {
    let dir = tempfile::tempdir().unwrap();
    // Seed the folder first so the helper only has to open it.
    open(dir.path()).await.close().await.unwrap();
    let (mut holder, _out) = start_holder(dir.path());
    let error = Store::open(dir.path()).await.err().expect("the other process holds the folder");
    assert!(error.message.contains(&format!("already open in Quanta process {}", holder.id())), "{}", error.message);
    // A clean shutdown of the holder frees the folder.
    holder.stdin.take().unwrap().write_all(b"stop\n").unwrap();
    assert!(holder.wait().unwrap().success());
    let store = open(dir.path()).await;
    store.close().await.unwrap();
    // A killed holder (no cleanup, like a crash) leaves a stale lock that is recognised as such.
    let (mut holder, _out) = start_holder(dir.path());
    assert!(dir.path().join(".quanta.lock").exists());
    holder.kill().unwrap();
    holder.wait().unwrap();
    assert!(dir.path().join(".quanta.lock").exists(), "a killed process cannot clean up");
    let store = open(dir.path()).await;
    store.close().await.unwrap();
}
