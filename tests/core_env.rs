//! Behaviour that reads process environment variables. One test only, in its own
//! program, so setting variables cannot disturb other tests.
use quanta::{auth::Auth, config::Config, connections::Connections, model::RequestInfo};
use serde_json::{Value, json};
use std::{fs, process::Command};

fn config(dir: &std::path::Path) -> Config {
    Config {
        port: 4173, host: "127.0.0.1".into(), host_fixed: false, data: dir.to_path_buf(), home: dir.to_path_buf(), hosted: true,
        public_url: "http://localhost:4173".into(), owner_token: None, allowed_hosts: vec![], tunnel_url: None,
        remote_run: false, run_file: None, can_remember: false, start_tunnel: false,
    }
}

#[tokio::test]
async fn the_first_owner_comes_from_the_environment_and_the_secret_can_live_outside_the_data() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    // SAFETY: this program has exactly one test and no other thread reads the environment yet.
    unsafe {
        std::env::set_var("QUANTA_ADMIN_EMAIL", "Boss@Example.com");
        std::env::set_var("QUANTA_ADMIN_PASSWORD", "replace-with-a-long-random-password");
    }
    // The placeholder from the example .env is refused.
    let error = Auth::open(&config(&data)).await.err().unwrap();
    assert_eq!(error.message, "Replace QUANTA_ADMIN_PASSWORD in .env before starting hosted mode");
    unsafe { std::env::set_var("QUANTA_ADMIN_PASSWORD", "owner-password-for-this-test") };
    let auth = Auth::open(&config(&data)).await.unwrap();
    let request = RequestInfo { remote: "198.51.100.1".parse().ok(), ..RequestInfo::default() };
    let reply = auth.handle("login", &request, json!({ "email": "boss@example.com", "password": "owner-password-for-this-test" }), &Default::default()).await.unwrap();
    assert_eq!(reply.body["user"]["role"], "owner");
    assert_eq!(reply.body["user"]["name"], "Workspace owner");
    // Starting again does not create a second owner.
    Auth::open(&config(&data)).await.unwrap();
    let accounts: Value = serde_json::from_slice(&fs::read(data.join("accounts.json")).unwrap()).unwrap();
    assert_eq!(accounts["users"].as_array().unwrap().len(), 1);
    let user = &accounts["users"][0];
    let (salt, hash) = (user["salt"].as_str().unwrap(), user["hash"].as_str().unwrap());
    // Node, with the parameters 0.14 used, derives the same bytes: old servers can read our hashes.
    let script = r#"
      import { scryptSync } from "node:crypto";
      const [password, salt] = process.argv.slice(1);
      console.log(scryptSync(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString("hex"));
    "#;
    if let Ok(output) = Command::new("node").args(["--input-type=module", "-e", script, "owner-password-for-this-test", salt]).output() {
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), hash);
    }
    // A missing or malformed address is refused before anything is created.
    unsafe { std::env::set_var("QUANTA_ADMIN_EMAIL", "nope") };
    let other = dir.path().join("other");
    assert_eq!(Auth::open(&config(&other)).await.err().unwrap().message, "Enter a valid email address");

    // QUANTA_SECRET keeps the encryption key outside the data folder.
    unsafe { std::env::set_var("QUANTA_SECRET", "an operator chosen secret") };
    let connections = Connections::open(&config(&data)).await.unwrap();
    assert!(!data.join("connections.key").exists(), "no key file is made when the secret comes from the environment");
    connections.save_key("u1", "openai", "sk-from-env-0123456789", vec![]).await.unwrap();
    assert_eq!(connections.credentials("u1")["openai"].key, "sk-from-env-0123456789");
    let again = Connections::open(&config(&data)).await.unwrap();
    assert_eq!(again.credentials("u1")["openai"].key, "sk-from-env-0123456789");
    unsafe { std::env::set_var("QUANTA_SECRET", "a different secret") };
    assert!(Connections::open(&config(&data)).await.unwrap().credentials("u1").is_empty());
    unsafe { std::env::remove_var("QUANTA_SECRET") };
}
