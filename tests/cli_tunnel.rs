//! Tunnel lifecycle against the Node stand-in cloudflared, as in the 0.14 tests.
use std::fs;
use std::process::Command;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

fn node_available() -> bool {
    Command::new("node")
        .arg("--version")
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

#[test]
fn cancel_before_start_is_refused() {
    let cancel = CancellationToken::new();
    cancel.cancel();
    let runtime = tokio::runtime::Runtime::new().expect("runtime");
    let result = runtime.block_on(async {
        quanta::tunnel::open(0, std::path::Path::new("missing"), &cancel).await
    });
    let error = result.err().expect("cancelled tunnel fails");
    assert!(error.message.contains("Sharing was cancelled."), "{}", error.message);
}

#[tokio::test]
async fn tunnel_script_lifecycle_and_failures() {
    if !node_available() {
        return;
    }
    let dir = tempfile::tempdir().expect("temp dir");
    let home = dir.path().join("home");
    fs::create_dir_all(&home).expect("home");
    // Only this test binary touches QUANTA_HOME, and it is one test.
    unsafe {
        std::env::set_var("QUANTA_HOME", &home);
        std::env::remove_var("QUANTA_CLOUDFLARED");
    }

    let host = "fake-quanta-test.trycloudflare.com";
    let seen_config = dir.path().join("config-seen");
    let script = dir.path().join("cloudflared.mjs");
    fs::write(
        &script,
        format!(
            "import {{ existsSync, readFileSync, writeFileSync }} from 'node:fs';\n\
             if (existsSync({broken:?})) {{ console.error('ERR failed to request quick Tunnel'); process.exit(1); }}\n\
             const config = process.argv[process.argv.indexOf('--config') + 1];\n\
             writeFileSync({seen:?}, process.argv.includes('--config') ? readFileSync(config, 'utf8') : '');\n\
             console.error('INF |  https://{host}  |');\n\
             setTimeout(() => console.error('INF Registered tunnel connection connIndex=0'), 150);\n\
             process.stdin.on('end', () => process.exit(0)).resume();\n",
            broken = dir.path().join("broken"),
            seen = seen_config,
        ),
    )
    .expect("script");

    let cancel = CancellationToken::new();
    let tunnel = quanta::tunnel::open(4173, &script, &cancel).await.expect("tunnel opens");
    assert_eq!(tunnel.url, format!("https://{host}"));
    assert_eq!(tunnel.hostname, host);
    let config = fs::read_to_string(home.join("quick-tunnel.yml")).expect("config file");
    assert!(config.contains("no-autoupdate"));
    let passed = fs::read_to_string(&seen_config).expect("config seen");
    assert!(!passed.trim().is_empty(), "cloudflared gets a non-empty config of our own");

    tunnel.stop.cancel();
    tokio::time::timeout(Duration::from_secs(5), tunnel.closed.cancelled())
        .await
        .expect("cloudflared exits on stop");

    // A failing stand-in reports the diagnostic line.
    fs::write(dir.path().join("broken"), "").expect("broken marker");
    let error = match quanta::tunnel::open(4173, &script, &CancellationToken::new()).await {
        Ok(_) => panic!("broken cloudflared should fail"),
        Err(error) => error,
    };
    assert!(error.message.contains("failed to request quick Tunnel"), "{}", error.message);

    // QUANTA_CLOUDFLARED overrides PATH and the bundled copy.
    unsafe {
        std::env::set_var("QUANTA_CLOUDFLARED", dir.path().join("missing"));
    }
    let missing = match quanta::tunnel::find(&home, &CancellationToken::new(), &|| {}).await {
        Ok(_) => panic!("missing override should fail"),
        Err(error) => error,
    };
    assert!(missing.message.contains("QUANTA_CLOUDFLARED points to a missing file"));
    unsafe {
        std::env::set_var("QUANTA_CLOUDFLARED", &script);
    }
    let chosen = quanta::tunnel::find(&home, &CancellationToken::new(), &|| {})
        .await
        .expect("override found");
    assert_eq!(chosen, script);

    // Dropping the tunnel without stopping it also ends cloudflared.
    fs::remove_file(dir.path().join("broken")).expect("remove broken marker");
    let dropped_closed = {
        let tunnel = quanta::tunnel::open(4173, &script, &CancellationToken::new())
            .await
            .expect("second tunnel opens");
        let closed = tunnel.closed.clone();
        drop(tunnel);
        closed
    };
    tokio::time::timeout(Duration::from_secs(5), dropped_closed.cancelled())
        .await
        .expect("dropping the tunnel ends cloudflared");
}
