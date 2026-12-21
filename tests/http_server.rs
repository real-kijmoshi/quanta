//! Startup, the starting gate and failures before anything is written.
mod http_common;
use http_common::*;
use tokio::net::TcpListener;

#[tokio::test]
async fn a_busy_port_is_refused_before_the_disk_is_touched() {
    let blocker = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
    let port = blocker.local_addr().expect("address").port();
    let dir = tempfile::tempdir().expect("temp folder");
    let data = dir.path().join("never-created");
    let mut config = quanta::config::Config::from_env().expect("config");
    config.port = port;
    config.host = "127.0.0.1".into();
    config.data = data.clone();
    config.home = dir.path().join("home");
    let result = quanta::server::run_until(config, std::future::pending::<()>()).await;
    assert_eq!(result, Err(quanta::startup::port_in_use(port)));
    assert!(!data.exists(), "nothing is written before the port check");
}

#[tokio::test]
async fn an_unwritable_data_folder_is_one_clear_line() {
    let dir = tempfile::tempdir().expect("temp folder");
    let blocker = dir.path().join("blocker");
    std::fs::write(&blocker, "not a folder").expect("file");
    let mut config = quanta::config::Config::from_env().expect("config");
    config.port = free_port();
    config.host = "127.0.0.1".into();
    config.data = blocker.clone();
    config.home = dir.path().join("home");
    let result = quanta::server::run_until(config, std::future::pending::<()>()).await;
    let line = result.expect_err("refused");
    assert!(line.starts_with("cannot write to the data folder "), "{line}");
    assert!(line.contains(blocker.to_str().unwrap_or("?")) && !line.contains('\n'), "{line}");
}

#[tokio::test]
async fn a_second_server_on_the_same_data_names_the_first() {
    let first = Server::start().await;
    let data = first.dir.path().join("data");
    let dir = tempfile::tempdir().expect("temp folder");
    let mut config = quanta::config::Config::from_env().expect("config");
    config.port = free_port();
    config.host = "127.0.0.1".into();
    config.data = data;
    config.home = dir.path().join("home");
    let line = quanta::server::run_until(config, std::future::pending::<()>()).await.expect_err("locked");
    assert!(line.starts_with("this workspace is already open in Quanta process "), "{line}");
    first.stop().await.expect("clean stop");
}

#[tokio::test]
async fn the_data_folder_of_an_old_version_opens_unchanged() {
    let dir = tempfile::tempdir().expect("temp folder");
    let data = dir.path().join("data");
    std::fs::create_dir_all(data.join("boards")).expect("folders");
    let board = serde_json::json!({"id": "b_old", "name": "Old board", "rev": 3, "createdAt": 1.0, "updatedAt": 2.0, "objects": {}, "strokes": {}, "settings": {}, "futureField": {"kept": true}});
    std::fs::write(data.join("boards").join("b_old.json"), board.to_string()).expect("board file");
    std::fs::write(data.join("index.json"), serde_json::json!({"folders": [], "boards": [{"id": "b_old", "name": "Old board", "folderId": null, "rev": 3, "updatedAt": 2.0, "objects": 0, "strokes": 0}], "links": []}).to_string()).expect("index");
    let server = Server::start_in(dir, |_| {}).await;
    let loaded = server.call("GET", "/api/boards/b_old", None).await.json();
    assert_eq!((loaded["name"].clone(), loaded["futureField"].clone()), (serde_json::json!("Old board"), serde_json::json!({"kept": true})));
    server.stop().await.expect("clean stop");
}
