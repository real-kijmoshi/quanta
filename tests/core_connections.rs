//! Provider keys, assistant tokens and backups, checked against what 0.14 wrote
//! (and against the 0.14 JavaScript where the two must agree on a file format).
use base64::{Engine, engine::general_purpose::STANDARD};
use quanta::{backup, config::Config, connections::{BYO_PROVIDERS, Connections}};
use serde_json::{Value, json};
use std::{fs, path::{Path, PathBuf}, process::Command};

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/core-0.14")
}
fn expected() -> Value {
    serde_json::from_slice(&fs::read(fixture().join("expected.json")).unwrap()).unwrap()
}
fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() { copy_dir(&entry.path(), &target) } else { fs::copy(entry.path(), target).unwrap(); }
    }
}
fn config(dir: &Path) -> Config {
    Config {
        port: 4173, host: "127.0.0.1".into(), host_fixed: false, data: dir.to_path_buf(), home: dir.to_path_buf(), hosted: true,
        public_url: "https://quanta.test".into(), owner_token: None, allowed_hosts: vec![], tunnel_url: None,
        remote_run: false, run_file: None, can_remember: false, start_tunnel: false,
    }
}
fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}
fn node(script: &str, args: &[&Path]) -> Option<String> {
    let output = Command::new("node").arg("--input-type=module").arg("-e").arg(script).args(args).current_dir(env!("CARGO_MANIFEST_DIR")).output().ok()?;
    assert!(output.status.success(), "node failed: {}", String::from_utf8_lossy(&output.stderr));
    Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

// ---------------------------------------------------------- connections

#[tokio::test]
async fn keys_and_tokens_written_by_0_14_still_work() {
    let dir = tempfile::tempdir().unwrap();
    copy_dir(&fixture().join("workspace"), dir.path());
    let want = expected();
    let connections = Connections::open(&config(dir.path())).await.unwrap();
    let owner = want["ownerId"].as_str().unwrap();
    // Sealed by Node's AES-256-GCM, opened here.
    let keys = connections.credentials(owner);
    assert_eq!(keys.len(), 1);
    assert_eq!(keys["openai"].key, want["openaiKey"].as_str().unwrap());
    assert_eq!(keys["openai"].models, vec!["gpt-fixture", "gpt-other"]);
    let list = connections.list(owner);
    assert_eq!(list["providers"].as_array().unwrap().len(), BYO_PROVIDERS.len());
    assert_eq!(list["providers"][0], json!({ "id": "openai", "connected": true, "hint": "…cdef" }));
    assert_eq!(list["providers"][1]["connected"], false);
    assert_eq!(list["tokens"][0]["name"], "ChatGPT");
    assert_eq!(list["tokens"][0]["id"], want["mcpId"]);
    assert!(!list.to_string().contains("hash") && !list.to_string().contains("qmcp_") && !list.to_string().contains("sealed"));
    assert_eq!(connections.user_for_token(want["mcpToken"].as_str().unwrap()).as_deref(), Some(owner));
    let tampered = format!("{}x", want["mcpToken"].as_str().unwrap());
    let swapped = want["mcpToken"].as_str().unwrap().replacen("qmcp_", "qmcp-", 1);
    for bad in ["", "qmcp_", &tampered, &swapped, &format!("qmcp_{}", "a".repeat(43))] {
        assert!(connections.user_for_token(bad).is_none(), "{bad}");
    }
    assert!(connections.credentials("someone-else").is_empty());
    assert_eq!(connections.list("someone-else")["tokens"], json!([]));
}

#[tokio::test]
async fn using_a_token_records_when_and_survives_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    copy_dir(&fixture().join("workspace"), dir.path());
    let want = expected();
    let connections = Connections::open(&config(dir.path())).await.unwrap();
    assert_eq!(connections.list(want["ownerId"].as_str().unwrap())["tokens"][0]["lastUsedAt"], Value::Null);
    assert!(connections.user_for_token(want["mcpToken"].as_str().unwrap()).is_some());
    let used = connections.list(want["ownerId"].as_str().unwrap())["tokens"][0]["lastUsedAt"].as_i64().expect("recorded at once");
    assert!((quanta::now_ms() - used).abs() < 5_000);
    // The write happens in the background; wait for it, then read it back fresh.
    let mut saved = false;
    for _ in 0..100 {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        saved = read_json(&dir.path().join("connections.json"))["users"][want["ownerId"].as_str().unwrap()]["tokens"][0]["lastUsedAt"].as_i64() == Some(used);
        if saved { break; }
    }
    assert!(saved, "last use was never written");
    let again = Connections::open(&config(dir.path())).await.unwrap();
    assert_eq!(again.list(want["ownerId"].as_str().unwrap())["tokens"][0]["lastUsedAt"], used);
}

#[tokio::test]
async fn saving_keys_validates_and_round_trips() {
    let dir = tempfile::tempdir().unwrap();
    let connections = Connections::open(&config(dir.path())).await.unwrap();
    let key_file = dir.path().join("connections.key");
    let key = STANDARD.decode(fs::read_to_string(&key_file).unwrap().trim()).unwrap();
    assert_eq!(key.len(), 32, "a fresh random key is created beside the data");
    for (provider, key, message) in [
        ("gemini", "sk-valid-key-1234", "Unknown provider"),
        ("openai", "short", "Paste the full API key"),
        ("openai", "has some spaces inside", "Paste the full API key"),
        ("openai", &"k".repeat(401), "Paste the full API key"),
    ] {
        let error = connections.save_key("u1", provider, key, vec![]).await.unwrap_err();
        assert_eq!((error.status, error.message.as_str()), (400, message), "{provider} {key}");
    }
    let models: Vec<String> = (0..400).map(|i| format!("m{i}")).collect();
    connections.save_key("u1", "anthropic", "  sk-ant-test-0123456789  ", models).await.unwrap();
    connections.save_key("u1", "openai", "sk-openai-aaaa", vec![]).await.unwrap();
    assert_eq!(connections.credentials("u1")["anthropic"].key, "sk-ant-test-0123456789");
    assert_eq!(connections.credentials("u1")["anthropic"].models.len(), 300);
    assert_eq!(connections.list("u1")["providers"][1]["hint"], "…6789");
    let disk = fs::read_to_string(dir.path().join("connections.json")).unwrap();
    assert!(!disk.contains("sk-ant") && !disk.contains("sk-openai"), "keys are never stored in the clear");
    let reopened = Connections::open(&config(dir.path())).await.unwrap();
    assert_eq!(reopened.credentials("u1")["openai"].key, "sk-openai-aaaa");
    connections.remove_key("u1", "openai").await.unwrap();
    assert!(!connections.credentials("u1").contains_key("openai"));
    // The sealed format is base64(iv).base64(tag).base64(body), which Node can open.
    let sealed = read_json(&dir.path().join("connections.json"))["users"]["u1"]["providers"]["anthropic"]["sealed"].as_str().unwrap().to_string();
    let parts: Vec<Vec<u8>> = sealed.split('.').map(|p| STANDARD.decode(p).unwrap()).collect();
    assert_eq!((parts.len(), parts[0].len(), parts[1].len()), (3, 12, 16));
    let script = r#"
      import { createDecipheriv } from "node:crypto";
      import { readFileSync } from "node:fs";
      const [keyFile, sealed] = process.argv.slice(1);
      const key = Buffer.from(readFileSync(keyFile, "utf8"), "base64");
      const [iv, tag, body] = sealed.split(".").map((p) => Buffer.from(p, "base64"));
      const d = createDecipheriv("aes-256-gcm", key, iv); d.setAuthTag(tag);
      console.log(Buffer.concat([d.update(body), d.final()]).toString("utf8"));
    "#;
    if let Some(opened) = node(script, &[&key_file, Path::new(&sealed)]) {
        assert_eq!(opened, "sk-ant-test-0123456789", "Node opens what Rust sealed");
    }
}

#[tokio::test]
async fn a_changed_secret_disconnects_instead_of_failing() {
    let dir = tempfile::tempdir().unwrap();
    let connections = Connections::open(&config(dir.path())).await.unwrap();
    connections.save_key("u1", "openai", "sk-openai-aaaa", vec![]).await.unwrap();
    drop(connections);
    fs::write(dir.path().join("connections.key"), STANDARD.encode([7u8; 32])).unwrap();
    let other = Connections::open(&config(dir.path())).await.unwrap();
    assert!(other.credentials("u1").is_empty(), "unreadable keys count as disconnected");
    assert_eq!(other.list("u1")["providers"][0]["connected"], true, "but the hint still shows one was saved");
    fs::write(dir.path().join("connections.key"), STANDARD.encode([7u8; 16])).unwrap();
    assert_eq!(Connections::open(&config(dir.path())).await.err().unwrap().message, "connections.key must hold 32 bytes");
}

#[tokio::test]
async fn tokens_are_named_limited_and_revocable() {
    let dir = tempfile::tempdir().unwrap();
    let connections = Connections::open(&config(dir.path())).await.unwrap();
    for name in [None, Some("   ")] {
        assert_eq!(connections.create_token("u1", name).await.unwrap_err().message, "Name this connection, for example “ChatGPT”");
    }
    let made = connections.create_token("u1", Some("  Claude  ")).await.unwrap();
    assert_eq!(made["name"], "Claude");
    let token = made["token"].as_str().unwrap();
    assert!(token.starts_with("qmcp_") && token.len() == 48);
    assert_eq!(connections.user_for_token(token).as_deref(), Some("u1"));
    let disk = fs::read_to_string(dir.path().join("connections.json")).unwrap();
    assert!(!disk.contains(token), "only a hash of the token is stored");
    for i in 1..10 {
        connections.create_token("u1", Some(&format!("t{i}"))).await.unwrap();
    }
    let error = connections.create_token("u1", Some("one too many")).await.unwrap_err();
    assert_eq!(error.message, "You can keep up to 10 connections. Revoke one first.");
    connections.create_token("u2", Some("separate allowance")).await.unwrap();
    connections.revoke_token("u1", made["id"].as_str().unwrap()).await.unwrap();
    assert!(connections.user_for_token(token).is_none());
    connections.revoke_token("u1", "no-such-id").await.unwrap();
    assert_eq!(connections.list("u1")["tokens"].as_array().unwrap().len(), 9);
    let long = connections.create_token("u2", Some(&"n".repeat(100))).await.unwrap();
    assert_eq!(long["name"].as_str().unwrap().len(), 60);
}

#[tokio::test]
async fn keys_and_tokens_never_show_in_debug_output() {
    let dir = tempfile::tempdir().unwrap();
    let connections = Connections::open(&config(dir.path())).await.unwrap();
    connections.save_key("u1", "openai", "sk-secret-0123456789", vec!["m".into()]).await.unwrap();
    let credentials = connections.credentials("u1");
    let shown = format!("{connections:?} {credentials:?} {:#?}", credentials["openai"]);
    assert!(!shown.contains("sk-secret"), "{shown}");
}

// ------------------------------------------------------------------ backups

#[tokio::test]
async fn backups_copy_verify_and_detect_damage() {
    let work = tempfile::tempdir().unwrap();
    let source = work.path().join("data");
    copy_dir(&fixture().join("workspace"), &source);
    fs::write(source.join(".quanta.lock"), "nonportable test lease").unwrap();
    fs::write(source.join("boards").join("half-written.json.tmp"), "{").unwrap();
    let destination = work.path().join("snapshot");
    let count = backup::create(&source, &destination).await.unwrap();
    let manifest = read_json(&destination.join("manifest.json"));
    assert_eq!(manifest["format"], 1);
    assert!(manifest["createdAt"].as_str().unwrap().ends_with('Z') && manifest["createdAt"].as_str().unwrap().len() == 24, "{manifest}");
    let files = manifest["files"].as_array().unwrap();
    assert_eq!(files.len(), count);
    assert!(!files.iter().any(|f| f["path"].as_str().unwrap().contains(".quanta.lock") || f["path"].as_str().unwrap().ends_with(".tmp")));
    assert!(files.iter().any(|f| f["path"].as_str().unwrap().starts_with("data/boards/") && f["path"].as_str().unwrap().ends_with(".json")));
    assert!(files.iter().all(|f| f["sha256"].as_str().unwrap().len() == 64));
    assert_eq!(backup::verify(&destination).await.unwrap(), count);
    // The copy is a faithful one.
    let original = fs::read(source.join("index.json")).unwrap();
    assert_eq!(fs::read(destination.join("data").join("index.json")).unwrap(), original);
    // Refusals.
    assert_eq!(backup::create(&source, &destination).await.unwrap_err().message, "Backup destination already exists");
    assert_eq!(backup::create(&source, &source.join("inside")).await.unwrap_err().message, "Backup destination must be separate from the data directory");
    assert_eq!(backup::create(&source, &source).await.unwrap_err().status, 400);
    assert_eq!(backup::create(&source, work.path()).await.unwrap_err().status, 400);
    // Damage is caught, whichever way it happens.
    let first = files[0]["path"].as_str().unwrap().to_string();
    fs::write(destination.join(&first), "tampered").unwrap();
    let error = backup::verify(&destination).await.unwrap_err();
    assert_eq!(error.message, format!("Backup checksum mismatch: {first}"));
    fs::write(destination.join("manifest.json"), r#"{"format":2,"files":[]}"#).unwrap();
    assert_eq!(backup::verify(&destination).await.unwrap_err().message, "Invalid backup manifest");
    fs::write(destination.join("manifest.json"), r#"{"format":1,"files":[{"path":"../outside","bytes":0,"sha256":""}]}"#).unwrap();
    assert_eq!(backup::verify(&destination).await.unwrap_err().message, "Invalid backup path");
    fs::write(destination.join("manifest.json"), "not json").unwrap();
    assert_eq!(backup::verify(&destination).await.unwrap_err().message, "Invalid backup manifest");
    assert!(backup::verify(&work.path().join("missing")).await.is_err());
    // A broken JSON file is refused rather than silently archived.
    fs::write(source.join("boards").join("broken.json"), "{oops").unwrap();
    assert!(backup::create(&source, &work.path().join("second")).await.is_err());
}
