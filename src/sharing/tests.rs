//! Sharing's state machine with a fake listener and a fake cloudflared.
use super::*;
use std::{
    collections::VecDeque,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
};
use tokio::sync::Notify;

struct FakeControl {
    host: Mutex<String>,
    rebinds: Mutex<Vec<String>>,
    lan: Mutex<Vec<String>>,
    disconnected: Mutex<Vec<String>>,
    policy: Arc<Policy>,
}
impl Control for FakeControl {
    fn bind_host(&self) -> String {
        self.host.lock().map(|h| h.clone()).unwrap_or_default()
    }
    fn rebind(&self, address: &str) -> Boxed<std::result::Result<(), String>> {
        if let Ok(mut rebinds) = self.rebinds.lock() {
            rebinds.push(address.to_string());
        }
        if let Ok(mut host) = self.host.lock() {
            *host = address.to_string();
        }
        self.policy.set_bind_host(address);
        Box::pin(async { Ok(()) })
    }
    fn public_port(&self) -> Boxed<std::result::Result<u16, String>> {
        Box::pin(async { Ok(5001) })
    }
    fn lan_urls(&self) -> Vec<String> {
        if is_wildcard(&self.bind_host()) { self.lan.lock().map(|l| l.clone()).unwrap_or_default() } else { Vec::new() }
    }
    fn disconnect_host(&self, hostname: &str) {
        if let Ok(mut gone) = self.disconnected.lock() {
            gone.push(hostname.to_string());
        }
    }
}

#[derive(Default)]
struct FakeOpener {
    results: Mutex<VecDeque<Result<Tunnel>>>,
    calls: AtomicUsize,
    downloading: AtomicBool,
    /// When set, `open` waits for this before answering (or for cancellation).
    hold: Mutex<Option<Arc<Notify>>>,
}
impl FakeOpener {
    fn queue(&self, result: Result<Tunnel>) {
        if let Ok(mut results) = self.results.lock() {
            results.push_back(result);
        }
    }
}
impl Opener for FakeOpener {
    fn open(&self, _port: u16, cancel: CancellationToken, say: Say) -> Boxed<Result<Tunnel>> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        if self.downloading.load(Ordering::Relaxed) {
            say("Downloading cloudflared (first time only)");
        }
        let hold = self.hold.lock().ok().and_then(|h| h.clone());
        let next = self.results.lock().ok().and_then(|mut r| r.pop_front());
        Box::pin(async move {
            if let Some(hold) = hold {
                tokio::select! {
                    _ = hold.notified() => {}
                    _ = cancel.cancelled() => return Err(Error::internal("cancelled")),
                }
            }
            next.unwrap_or_else(|| Err(Error::internal("no tunnel queued")))
        })
    }
}

fn tunnel(name: &str) -> Tunnel {
    Tunnel { url: format!("https://{name}.trycloudflare.com"), hostname: format!("{name}.trycloudflare.com"), service: "Cloudflare", closed: CancellationToken::new(), stop: CancellationToken::new(), guard: None }
}

struct Rig {
    sharing: Sharing,
    control: Arc<FakeControl>,
    opener: Arc<FakeOpener>,
    policy: Arc<Policy>,
    home: tempfile::TempDir,
}

fn config(home: &std::path::Path) -> Config {
    Config {
        port: 4173,
        host: "127.0.0.1".into(),
        host_fixed: false,
        data: home.join("data"),
        home: home.to_path_buf(),
        hosted: false,
        public_url: String::new(),
        owner_token: None,
        allowed_hosts: Vec::new(),
        tunnel_url: None,
        remote_run: false,
        run_file: Some(home.join("run.json")),
        can_remember: true,
        start_tunnel: false,
    }
}

fn rig_with(edit: impl FnOnce(&mut Config)) -> Rig {
    let home = tempfile::tempdir().expect("temp folder");
    let mut config = config(home.path());
    edit(&mut config);
    std::fs::write(home.path().join("run.json"), r#"{"pid": 1, "mode": "local", "ownerUrl": "https://old/#owner=x"}"#).expect("run file");
    let policy = Arc::new(Policy::new(&config));
    let control = Arc::new(FakeControl {
        host: Mutex::new(config.host.clone()),
        rebinds: Mutex::default(),
        lan: Mutex::new(vec!["http://192.168.1.20:4173".into()]),
        disconnected: Mutex::default(),
        policy: policy.clone(),
    });
    let opener = Arc::new(FakeOpener::default());
    let sharing = Sharing::with_opener(&config, policy.clone(), control.clone(), opener.clone())
        .with_reopen_delays(vec![Duration::from_millis(10); 3]);
    Rig { sharing, control, opener, policy, home }
}
fn rig() -> Rig {
    rig_with(|_| {})
}

impl Rig {
    async fn settled(&self) -> Value {
        for _ in 0..200 {
            let status = self.sharing.status();
            if status["busy"].is_null() {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("sharing never finished: {}", self.sharing.status());
    }
    fn run_file(&self) -> Value {
        read_json(&self.home.path().join("run.json")).unwrap_or(Value::Null)
    }
    fn saved(&self) -> Value {
        read_json(&self.home.path().join("config.json")).unwrap_or(json!({}))
    }
    fn rebinds(&self) -> Vec<String> {
        self.control.rebinds.lock().map(|r| r.clone()).unwrap_or_default()
    }
}

#[tokio::test]
async fn share_on_the_network_and_stop() {
    let rig = rig();
    let first = rig.sharing.status();
    assert_eq!((first["mode"].clone(), first["url"].clone(), first["canRemember"].clone(), first["remembered"].clone()), (json!("local"), Value::Null, json!(true), json!(false)));
    assert!(rig.sharing.change(json!({"mode": "lan"})).await.is_ok());
    let on = rig.sharing.status();
    assert_eq!((on["mode"].clone(), on["url"].clone(), on["error"].clone()), (json!("lan"), json!("http://192.168.1.20:4173"), Value::Null));
    assert_eq!(rig.run_file()["mode"], "share", "quanta status sees the new mode");
    assert_eq!(rig.saved(), json!({}), "nothing is saved unless asked");
    assert!(rig.policy.bind_host() == "0.0.0.0");

    rig.sharing.change(json!({"mode": "lan", "remember": true})).await.expect("remember");
    assert_eq!(rig.saved()["mode"], "share");
    assert_eq!(rig.sharing.status()["remembered"], true);
    rig.sharing.change(json!({"mode": "local", "remember": true})).await.expect("stop");
    assert_eq!(rig.sharing.status()["mode"], "local");
    assert_eq!(rig.saved()["mode"], "local");
    assert_eq!(rig.run_file()["mode"], "local");
    // Forgetting a mode that is not the saved one changes nothing.
    rig.sharing.change(json!({"mode": "lan", "remember": false})).await.expect("forget");
    assert_eq!(rig.saved()["mode"], "local");
    assert_eq!(rig.rebinds(), vec!["0.0.0.0", "127.0.0.1", "0.0.0.0"]);
}

#[tokio::test]
async fn no_network_means_back_to_local_with_a_reason() {
    let rig = rig();
    rig.control.lan.lock().map(|mut l| l.clear()).ok();
    rig.sharing.change(json!({"mode": "lan"})).await.expect("accepted");
    let status = rig.sharing.status();
    assert_eq!(status["mode"], "local");
    assert!(status["error"].as_str().is_some_and(|e| e.starts_with("No network connection")), "{status}");
    assert_eq!(rig.rebinds(), vec!["0.0.0.0", "127.0.0.1"]);
    // The next attempt starts clean.
    rig.control.lan.lock().map(|mut l| l.push("http://10.0.0.5:4173".into())).ok();
    rig.sharing.change(json!({"mode": "lan"})).await.expect("again");
    assert_eq!(rig.sharing.status()["error"], Value::Null);
}

#[tokio::test]
async fn bad_requests_and_fixed_addresses_are_refused() {
    let rig = rig();
    for (request, status, text) in [
        (json!({"mode": "everyone"}), 400, "Choose local, lan or tunnel."),
        (json!({}), 400, "Choose local, lan or tunnel."),
        (json!({"mode": 3}), 400, "Choose local, lan or tunnel."),
        (json!({"mode": "lan", "remember": "yes"}), 400, "remember must be true or false."),
        (json!({"mode": "lan", "remember": null}), 400, "remember must be true or false."),
    ] {
        let error = rig.sharing.change(request.clone()).await.expect_err("refused");
        assert_eq!((error.status, error.message.as_str()), (status, text), "{request}");
    }
    assert_eq!(rig.sharing.status()["mode"], "local");

    let pinned = rig_with(|c| c.host_fixed = true);
    let error = pinned.sharing.change(json!({"mode": "lan"})).await.expect_err("refused");
    assert_eq!(error.status, 409);
    assert!(error.message.contains("HOST"));
    assert!(pinned.sharing.status()["reason"].as_str().is_some_and(|r| r.contains("HOST")));
    assert_eq!(rig.sharing.status()["reason"], Value::Null);
}

#[tokio::test]
async fn a_start_through_the_tunnel_command_may_be_stopped_from_the_app() {
    let rig = rig_with(|c| {
        c.host_fixed = true;
        c.start_tunnel = true;
    });
    assert_eq!(rig.sharing.status()["reason"], Value::Null);
}

#[tokio::test]
async fn an_address_somebody_else_set_up_is_reported_and_allowed() {
    let rig = rig_with(|c| c.tunnel_url = Some("https://given.example.com".into()));
    let status = rig.sharing.status();
    assert_eq!((status["mode"].clone(), status["url"].clone()), (json!("tunnel"), json!("https://given.example.com")));
    assert_eq!(rig.sharing.tunnel_url().as_deref(), Some("https://given.example.com"));
    assert!(rig.sharing.change(json!({"mode": "local"})).await.is_err(), "pinned by the operator");
}

#[tokio::test]
async fn remembering_needs_the_command_line() {
    let rig = rig_with(|c| c.can_remember = false);
    rig.sharing.change(json!({"mode": "lan", "remember": true})).await.expect("accepted");
    assert_eq!(rig.saved(), json!({}));
    assert_eq!(rig.sharing.status()["canRemember"], false);
}

#[tokio::test]
async fn a_tunnel_opens_in_the_background_and_stops() {
    let rig = rig();
    let hold = Arc::new(Notify::new());
    rig.opener.downloading.store(true, Ordering::Relaxed);
    *rig.opener.hold.lock().expect("lock") = Some(hold.clone());
    let opened = tunnel("alpha");
    let stop = opened.stop.clone();
    rig.opener.queue(Ok(opened));

    rig.sharing.change(json!({"mode": "tunnel"})).await.expect("accepted at once");
    assert_eq!(rig.sharing.status()["busy"], "tunnel");
    for _ in 0..100 {
        if rig.sharing.status()["phase"] == "Downloading cloudflared (first time only)" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(rig.sharing.status()["phase"], "Downloading cloudflared (first time only)");
    assert_eq!(rig.sharing.change(json!({"mode": "lan"})).await.err().map(|e| e.status), Some(409), "busy");
    assert_eq!(rig.sharing.change(json!({"mode": "tunnel"})).await.err().map(|e| e.message), Some("Sharing is already changing. Try again in a moment.".into()));

    hold.notify_one();
    let done = rig.settled().await;
    assert_eq!((done["mode"].clone(), done["url"].clone(), done["error"].clone()), (json!("tunnel"), json!("https://alpha.trycloudflare.com"), Value::Null));
    assert!(rig.policy.host_allowed("alpha.trycloudflare.com"), "visitors by that name are let in");
    assert_eq!(rig.rebinds(), vec!["127.0.0.1"], "one way of sharing at a time");
    assert_eq!(rig.sharing.tunnel_url().as_deref(), Some("https://alpha.trycloudflare.com"));
    let run = rig.run_file();
    assert_eq!((run["mode"].clone(), run["publicUrl"].clone()), (json!("tunnel"), json!("https://alpha.trycloudflare.com")));
    assert_eq!(run["ownerUrl"], "https://old/#owner=x", "kept while the tunnel runs");

    rig.sharing.change(json!({"mode": "local"})).await.expect("stop");
    assert!(stop.is_cancelled(), "cloudflared is told to stop");
    assert!(!rig.policy.host_allowed("alpha.trycloudflare.com"));
    assert_eq!(rig.control.disconnected.lock().map(|d| d.clone()).unwrap_or_default(), vec!["alpha.trycloudflare.com"]);
    let run = rig.run_file();
    assert_eq!(run["mode"], "local");
    assert!(run.get("publicUrl").is_none() && run.get("ownerUrl").is_none());
    assert_eq!(rig.sharing.status()["mode"], "local");
}

#[tokio::test]
async fn cancelling_while_the_link_is_being_made_leaves_no_trace() {
    let rig = rig();
    *rig.opener.hold.lock().expect("lock") = Some(Arc::new(Notify::new()));
    rig.sharing.change(json!({"mode": "tunnel"})).await.expect("accepted");
    assert_eq!(rig.sharing.status()["busy"], "tunnel");
    rig.sharing.change(json!({"mode": "local"})).await.expect("cancel");
    let status = rig.settled().await;
    assert_eq!((status["mode"].clone(), status["error"].clone()), (json!("local"), Value::Null));
    assert!(rig.rebinds().is_empty());
}

#[tokio::test]
async fn a_failed_tunnel_explains_itself() {
    let rig = rig();
    rig.opener.queue(Err(Error::internal("ERR failed to request quick Tunnel")));
    rig.sharing.change(json!({"mode": "tunnel"})).await.expect("accepted");
    let status = rig.settled().await;
    assert_eq!(status["mode"], "local");
    let error = status["error"].as_str().unwrap_or_default();
    assert!(error.starts_with("Could not share over the internet. ERR failed to request quick Tunnel. Install cloudflared"), "{error}");
    assert!(error.ends_with("then restart Quanta and try again. Sharing on your network does not need it."), "{error}");
}

#[tokio::test]
async fn a_tunnel_that_dies_is_reopened_under_its_new_name() {
    let rig = rig();
    let first = tunnel("first");
    let died = first.closed.clone();
    rig.opener.queue(Ok(first));
    rig.sharing.change(json!({"mode": "tunnel"})).await.expect("accepted");
    rig.settled().await;
    // Two attempts fail, the third works.
    rig.opener.queue(Err(Error::internal("no")));
    rig.opener.queue(Err(Error::internal("no")));
    rig.opener.queue(Ok(tunnel("second")));
    died.cancel();
    let status = rig.settled().await;
    for _ in 0..100 {
        if rig.sharing.tunnel_url().as_deref() == Some("https://second.trycloudflare.com") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(rig.sharing.tunnel_url().as_deref(), Some("https://second.trycloudflare.com"), "{status}");
    assert_eq!(rig.sharing.status()["error"], Value::Null);
    assert!(rig.policy.host_allowed("second.trycloudflare.com"));
    assert!(!rig.policy.host_allowed("first.trycloudflare.com"), "the old name stops working");
    assert!(rig.control.disconnected.lock().map(|d| d.contains(&"first.trycloudflare.com".to_string())).unwrap_or(false));
    assert_eq!(rig.run_file()["publicUrl"], "https://second.trycloudflare.com");
    assert_eq!(rig.opener.calls.load(Ordering::Relaxed), 4);
}

#[tokio::test]
async fn a_tunnel_that_cannot_be_reopened_says_so() {
    let rig = rig();
    let first = tunnel("first");
    let died = first.closed.clone();
    rig.opener.queue(Ok(first));
    rig.sharing.change(json!({"mode": "tunnel"})).await.expect("accepted");
    rig.settled().await;
    died.cancel();
    for _ in 0..200 {
        if rig.sharing.status()["error"].is_string() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let status = rig.sharing.status();
    assert_eq!(status["error"], "The internet link closed. Share again to get a new one.");
    assert_eq!((status["mode"].clone(), status["busy"].clone()), (json!("local"), Value::Null));
    assert_eq!(rig.opener.calls.load(Ordering::Relaxed), 4, "three more attempts");
    assert!(!rig.policy.host_allowed("first.trycloudflare.com"));
    assert!(rig.run_file().get("publicUrl").is_none());
}

#[tokio::test]
async fn stopping_a_tunnel_ourselves_is_not_a_death() {
    let rig = rig();
    let first = tunnel("first");
    let closed = first.closed.clone();
    rig.opener.queue(Ok(first));
    rig.sharing.change(json!({"mode": "tunnel"})).await.expect("accepted");
    rig.settled().await;
    rig.sharing.change(json!({"mode": "local"})).await.expect("stop");
    closed.cancel(); // cloudflared reports exit after we stopped it
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(rig.sharing.status()["error"], Value::Null);
    assert_eq!(rig.opener.calls.load(Ordering::Relaxed), 1, "no reopening");
}

#[tokio::test]
async fn close_stops_what_we_started() {
    let rig = rig();
    let first = tunnel("first");
    let stop = first.stop.clone();
    rig.opener.queue(Ok(first));
    rig.sharing.change(json!({"mode": "tunnel"})).await.expect("accepted");
    rig.settled().await;
    rig.sharing.close();
    assert!(stop.is_cancelled());
    // Closing again, or closing while a link is being made, is harmless.
    rig.sharing.close();
}

#[tokio::test]
async fn closing_during_an_attempt_cancels_it() {
    let rig = rig();
    *rig.opener.hold.lock().expect("lock") = Some(Arc::new(Notify::new()));
    rig.sharing.change(json!({"mode": "tunnel"})).await.expect("accepted");
    rig.sharing.close();
    let status = rig.settled().await;
    assert_eq!(status["error"], Value::Null);
}

#[test]
fn network_addresses_are_ordered_and_have_the_port() {
    for url in lan_urls(4173) {
        assert!(url.starts_with("http://") && url.ends_with(":4173"), "{url}");
        assert!(!url.contains("127.0.0.1"));
    }
}

#[tokio::test]
async fn a_cloudflare_outage_does_not_tell_people_to_install_it() {
    let rig = rig();
    rig.opener.queue(Err(Error::new(503, "Cloudflare made a link but has not put it online.")));
    rig.sharing.change(json!({"mode": "tunnel"})).await.expect("accepted");
    let status = rig.settled().await;
    assert_eq!(status["mode"], "local");
    assert_eq!(status["url"], Value::Null);
    assert_eq!(status["error"], "Could not share over the internet. Cloudflare made a link but has not put it online.");
}

fn later(result: Result<Tunnel>, ms: u64) -> Boxed<Result<Tunnel>> {
    Box::pin(async move {
        tokio::time::sleep(Duration::from_millis(ms)).await;
        result
    })
}
fn pause(ms: u64) -> Boxed<()> {
    Box::pin(tokio::time::sleep(Duration::from_millis(ms)))
}

#[tokio::test(start_paused = true)]
async fn the_second_service_is_used_only_when_the_first_is_late_or_fails() {
    let url = |result: Result<Tunnel>| result.map(|t| t.hostname).map_err(|e| (e.status, e.message));
    let quick = first_working(later(Ok(tunnel("first")), 10), pause(100), || panic!("not needed")).await;
    assert_eq!(url(quick), Ok("first.trycloudflare.com".into()));
    let late = first_working(later(Ok(tunnel("first")), 900), pause(100), || later(Ok(tunnel("second")), 50)).await;
    assert_eq!(url(late), Ok("second.trycloudflare.com".into()));
    let broken = first_working(later(Err(Error::new(503, "Not online.")), 10), pause(100), || later(Ok(tunnel("second")), 50)).await;
    assert_eq!(url(broken), Ok("second.trycloudflare.com".into()));
    let recovered = first_working(later(Ok(tunnel("first")), 900), pause(100), || later(Err(Error::internal("no ssh")), 50)).await;
    assert_eq!(url(recovered), Ok("first.trycloudflare.com".into()));
    let neither = first_working(later(Err(Error::new(503, "Not online.")), 300), pause(100), || later(Err(Error::internal("no ssh")), 50)).await;
    assert_eq!(url(neither), Err((503, "Not online. The second service did not work either: no ssh.".into())));
}
