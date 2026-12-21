//! Hosted accounts. Runs against accounts.json written by the 0.14 JavaScript, so old
//! password hashes, sessions and grants must keep working.
use quanta::{
    auth::{Auth, AuthReply},
    config::Config,
    error::Error,
    model::RequestInfo,
    store::{NewInvitation, Store},
};
use serde_json::{Value, json};
use std::{fs, path::{Path, PathBuf}};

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
fn request(cookie: &str) -> RequestInfo {
    RequestInfo { method: "POST".into(), host: "quanta.test".into(), cookie: cookie.into(), remote: "203.0.113.9".parse().ok(), ..RequestInfo::default() }
}
fn cookie_pair(reply: &AuthReply) -> String {
    reply.cookie.as_ref().expect("a cookie").split(';').next().unwrap().to_string()
}

/// A hosted workspace copied from the 0.14 fixture, with its sessions kept alive.
struct Site {
    dir: tempfile::TempDir,
    store: Store,
    auth: Auth,
    expected: Value,
}
async fn site() -> Site {
    let dir = tempfile::tempdir().unwrap();
    copy_dir(&fixture().join("workspace"), dir.path());
    // The fixture's sessions were issued some time ago; make them live now.
    let file = dir.path().join("accounts.json");
    let mut accounts: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    for session in accounts["sessions"].as_array_mut().unwrap() {
        session["expires"] = json!(quanta::now_ms() + 3_600_000);
    }
    fs::write(&file, serde_json::to_vec(&accounts).unwrap()).unwrap();
    let store = Store::open(dir.path()).await.unwrap();
    let auth = Auth::open(&config(dir.path())).await.unwrap();
    Site { dir, store, auth, expected: expected() }
}
impl Site {
    async fn post(&self, action: &str, cookie: &str, body: Value) -> Result<AuthReply, Error> {
        self.auth.handle(action, &request(cookie), body, &self.store.index()).await
    }
    fn nested(&self) -> String { self.expected["folders"]["nested"].as_str().unwrap().into() }
    fn research(&self) -> String { self.expected["folders"]["research"].as_str().unwrap().into() }
    async fn invite(&self, folder: &str, email: &str, role: Option<&str>, expires: f64) -> Value {
        self.store
            .create_invitation(folder, NewInvitation { name: email.into(), email: Some(email.into()), expires_at: Some(expires), role: role.map(String::from) })
            .await
            .unwrap()
    }
}
fn future() -> f64 {
    quanta::now_ms() as f64 + 7.0 * 86_400_000.0
}
const PASSWORD: &str = "a-long-test-password-2026";

#[tokio::test]
async fn passwords_hashed_by_0_14_still_verify() {
    let site = site().await;
    let owner = site.post("login", "", json!({ "email": "OWNER@example.com", "password": site.expected["ownerPassword"] })).await.unwrap();
    assert_eq!(owner.body["user"]["role"], "owner");
    assert_eq!(owner.body["user"]["email"], "owner@example.com");
    let text = owner.body.to_string();
    assert!(!text.contains("hash") && !text.contains("salt"), "{text}");
    let cookie = owner.cookie.as_ref().unwrap();
    assert!(cookie.starts_with("quanta_session=") && cookie.contains("HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000") && cookie.ends_with("; Secure"), "{cookie}");
    let token = cookie.split(';').next().unwrap().trim_start_matches("quanta_session=");
    assert_eq!(token.len(), 43);
    let member = site.post("login", "", json!({ "email": "member@example.com", "password": site.expected["memberPassword"] })).await.unwrap();
    assert_eq!(member.body["user"]["name"], "Member");
    // Wrong password and unknown account answer the same way.
    for (email, password) in [("owner@example.com", "incorrect-password"), ("nobody@example.com", PASSWORD)] {
        let error = site.post("login", "", json!({ "email": email, "password": password })).await.unwrap_err();
        assert_eq!((error.status, error.message.as_str()), (401, "Email or password is incorrect"));
    }
}

#[tokio::test]
async fn old_sessions_identify_users_and_expire() {
    let site = site().await;
    let owner_cookie = site.expected["ownerCookie"].as_str().unwrap();
    let member_cookie = site.expected["memberCookie"].as_str().unwrap();
    assert_eq!(site.auth.current_user(&request(owner_cookie)).unwrap()["email"], "owner@example.com");
    assert_eq!(site.auth.current_user(&request(&format!("x=1; {member_cookie}"))).unwrap()["name"], "Member");
    assert!(site.auth.current_user(&request("quanta_session=short")).is_none());
    assert!(site.auth.current_user(&request(&format!("quanta_session={}", "a".repeat(43)))).is_none());
    assert!(site.auth.current_user(&request("")).is_none());
    let error = site.auth.access(&request(""), &site.store.index()).unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (401, "Sign in to open your workspace"));
    let index = site.store.index();
    let owner = site.auth.access(&request(owner_cookie), &index).unwrap();
    assert!(owner.owner && !owner.read_only);
    assert_eq!(owner.folder_ids, Some(vec![]));
    let member = site.auth.access(&request(member_cookie), &index).unwrap();
    assert!(!member.owner);
    assert_eq!(member.folder_ids, Some(vec![site.nested()]));
    assert_eq!(member.folder_id.as_deref(), Some(site.nested().as_str()));
    assert_eq!(member.user_id.as_deref(), site.expected["memberId"].as_str());
    assert_eq!(member.identity(), format!("user:{}", site.expected["memberId"].as_str().unwrap()));
    assert_eq!(site.auth.access_for_user(site.expected["memberId"].as_str().unwrap(), &index).unwrap(), member);
    assert_eq!(site.auth.access_for_user("ghost", &index).unwrap_err().message, "This connection is no longer valid");
    // The grant stops counting when its invitation is revoked.
    let nested = site.nested();
    let invitation = index.folders.iter().find(|f| f.id == nested).unwrap().invitations[0].id.clone();
    site.store.revoke_invitation(&nested, &invitation).await.unwrap();
    assert_eq!(site.auth.access(&request(member_cookie), &site.store.index()).unwrap().folder_ids, Some(vec![]));
    // Sessions end when they expire; this one is reissued from disk with a past date.
    let dir = site.dir.path().to_path_buf();
    let file = dir.join("accounts.json");
    let mut accounts: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    for session in accounts["sessions"].as_array_mut().unwrap() {
        session["expires"] = json!(quanta::now_ms() - 1);
    }
    fs::write(&file, serde_json::to_vec(&accounts).unwrap()).unwrap();
    let again = Auth::open(&config(&dir)).await.unwrap();
    assert!(again.current_user(&request(owner_cookie)).is_none());
}

#[tokio::test]
async fn invitation_members_show_who_joined_without_hashes() {
    let site = site().await;
    let folder = site.store.index().folders.iter().find(|f| f.id == site.nested()).cloned().unwrap();
    let members = site.auth.invitation_members(&folder);
    assert_eq!(members.len(), 1);
    assert_eq!(members[0]["member"]["email"], "member@example.com");
    assert!(members[0]["joinedAt"].as_i64().unwrap() > 0);
    assert_eq!(members[0]["email"], "member@example.com");
    assert!(!Value::Array(members).to_string().contains("hash"));
    let other = site.store.index().folders.iter().find(|f| f.id == site.research()).cloned().unwrap();
    assert!(site.auth.invitation_members(&other)[0].get("member").is_none(), "an unused invitation has no member");
}

#[tokio::test]
async fn registering_needs_a_valid_matching_invitation() {
    let site = site().await;
    let register = |token: &Value, email: &str, name: &str, password: &str| json!({ "token": token, "email": email, "name": name, "password": password });
    // No invitation, a made-up one, wrong email, a taken email, a missing name.
    let error = site.post("register", "", register(&Value::Null, "intruder@example.com", "Intruder", PASSWORD)).await.unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (403, "This invitation is invalid or has been revoked"));
    let error = site.post("register", "", register(&json!("A".repeat(43)), "intruder@example.com", "Intruder", PASSWORD)).await.unwrap_err();
    assert_eq!(error.status, 403);
    let good = site.invite(&site.research(), "alice@example.com", None, future()).await;
    let token = &good["token"];
    let error = site.post("register", "", register(token, "wrong@example.com", "Wrong", PASSWORD)).await.unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (403, "Sign in with the email address this invitation was created for"));
    let error = site.post("register", "", register(token, "member@example.com", "Dup", PASSWORD)).await.unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (409, "An account already exists. Sign in to accept this invitation."));
    let error = site.post("register", "", register(token, "alice@example.com", "  ", PASSWORD)).await.unwrap_err();
    assert_eq!(error.message, "Enter your name");
    let error = site.post("register", "", register(token, "not-an-email", "Alice", PASSWORD)).await.unwrap_err();
    assert_eq!(error.message, "Enter a valid email address");
    let error = site.post("register", "", register(token, "alice@example.com", "Alice", "short")).await.unwrap_err();
    assert_eq!(error.message, "Use a password between 12 and 256 characters");
    // The real thing.
    let reply = site.post("register", "", register(token, "alice@example.com", "Alice", PASSWORD)).await.unwrap();
    assert_eq!(reply.body["user"]["role"], "member");
    let cookie = cookie_pair(&reply);
    let access = site.auth.access(&request(&cookie), &site.store.index()).unwrap();
    assert_eq!(access.folder_ids, Some(vec![site.research()]));
    // Taken: a second person cannot reuse it.
    let error = site.post("register", "", register(token, "alice2@example.com", "Two", PASSWORD)).await.unwrap_err();
    assert_eq!(error.status, 403);
    // Expired invitations cannot create accounts.
    let old = site.invite(&site.research(), "late@example.com", None, quanta::now_ms() as f64 - 1.0).await;
    let error = site.post("register", "", register(&old["token"], "late@example.com", "Late", PASSWORD)).await.unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (403, "This invitation has expired. Ask the owner for a new one."));
    // The account file stays in the 0.14 shape.
    let accounts: Value = serde_json::from_slice(&fs::read(site.dir.path().join("accounts.json")).unwrap()).unwrap();
    let alice = accounts["users"].as_array().unwrap().iter().find(|u| u["email"] == "alice@example.com").unwrap();
    assert_eq!(alice["salt"].as_str().unwrap().len(), 32);
    assert_eq!(alice["hash"].as_str().unwrap().len(), 128);
    assert!(alice["id"].as_str().unwrap().len() == 36 && alice["role"] == "member");
    assert!(accounts["grants"].as_array().unwrap().iter().any(|g| g["userId"] == alice["id"] && g["folderId"] == site.research().as_str() && g["joinedAt"].is_i64()));
}

#[tokio::test]
async fn view_invitations_make_view_only_accounts_and_accept_adds_folders() {
    let site = site().await;
    let view = site.invite(&site.research(), "reader@example.com", Some("view"), future()).await;
    let reply = site.post("register", "", json!({ "token": view["token"], "email": "reader@example.com", "name": "Reader", "password": PASSWORD })).await.unwrap();
    let cookie = cookie_pair(&reply);
    let access = site.auth.access(&request(&cookie), &site.store.index()).unwrap();
    assert!(access.read_only, "a view invitation gives a view-only account");
    // Joining another folder through `accept`.
    let error = site.post("accept", "", json!({ "token": view["token"] })).await.unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (401, "Sign in first"));
    let edit = site.invite(&site.nested(), "reader@example.com", None, future()).await;
    site.post("accept", &cookie, json!({ "token": edit["token"] })).await.unwrap();
    let access = site.auth.access(&request(&cookie), &site.store.index()).unwrap();
    assert_eq!(access.folder_ids.as_ref().map(Vec::len), Some(2));
    assert!(!access.read_only, "one editable folder lets the account edit");
    // Accepting twice is harmless; somebody else accepting the same one is not.
    site.post("accept", &cookie, json!({ "token": edit["token"] })).await.unwrap();
    let other = site.post("login", "", json!({ "email": "member@example.com", "password": site.expected["memberPassword"] })).await.unwrap();
    let error = site.post("accept", &cookie_pair(&other), json!({ "token": edit["token"] })).await.unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (403, "This invitation has already been accepted"));
}

#[tokio::test]
async fn logging_in_with_a_token_claims_it_and_logout_ends_the_session() {
    let site = site().await;
    let invite = site.invite(&site.research(), "member@example.com", None, future()).await;
    let reply = site.post("login", "", json!({ "email": "member@example.com", "password": site.expected["memberPassword"], "token": invite["token"] })).await.unwrap();
    let cookie = cookie_pair(&reply);
    assert_eq!(site.auth.access(&request(&cookie), &site.store.index()).unwrap().folder_ids.unwrap().len(), 2);
    let out = site.post("logout", &cookie, Value::Null).await.unwrap();
    assert_eq!(out.body, json!({ "ok": true }));
    assert!(out.cookie.unwrap().contains("quanta_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"));
    assert!(site.auth.current_user(&request(&cookie)).is_none());
    site.post("logout", "", Value::Null).await.unwrap();
}

#[tokio::test]
async fn changing_a_password_signs_everyone_out() {
    let site = site().await;
    let cookie = site.expected["memberCookie"].as_str().unwrap().to_string();
    let error = site.post("password", "", json!({})).await.unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (401, "Sign in first"));
    let error = site.post("password", &cookie, json!({ "currentPassword": "wrong-password-here", "password": PASSWORD })).await.unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (401, "Current password is incorrect"));
    let error = site.post("password", &cookie, json!({ "currentPassword": site.expected["memberPassword"], "password": "short" })).await.unwrap_err();
    assert_eq!(error.status, 400);
    let reply = site.post("password", &cookie, json!({ "currentPassword": site.expected["memberPassword"], "password": PASSWORD })).await.unwrap();
    assert!(reply.cookie.unwrap().contains("Max-Age=0"));
    assert!(site.auth.current_user(&request(&cookie)).is_none(), "password changes revoke sessions");
    assert!(site.post("login", "", json!({ "email": "member@example.com", "password": site.expected["memberPassword"] })).await.is_err());
    assert!(site.post("login", "", json!({ "email": "member@example.com", "password": PASSWORD })).await.is_ok());
    // And the new hash is a real 0.14-format scrypt record.
    let accounts: Value = serde_json::from_slice(&fs::read(site.dir.path().join("accounts.json")).unwrap()).unwrap();
    let member = accounts["users"].as_array().unwrap().iter().find(|u| u["email"] == "member@example.com").unwrap();
    assert_eq!((member["salt"].as_str().unwrap().len(), member["hash"].as_str().unwrap().len()), (32, 128));
}

#[tokio::test]
async fn too_many_attempts_are_throttled() {
    let site = site().await;
    let attempt = || site.post("login", "", json!({ "email": "owner@example.com", "password": "incorrect-password" }));
    for _ in 0..10 {
        assert_eq!(attempt().await.unwrap_err().status, 401);
    }
    let error = attempt().await.unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (429, "Too many attempts. Try again in 15 minutes."));
    // Another account from the same address still gets through until the address limit.
    let ok = site.post("login", "", json!({ "email": "member@example.com", "password": site.expected["memberPassword"] })).await;
    assert!(ok.is_ok());
}

#[tokio::test]
async fn a_person_keeps_at_most_twenty_sessions() {
    let site = site().await;
    let mut first = None;
    for round in 0..22 {
        let reply = site.post("login", "", json!({ "email": "member@example.com", "password": site.expected["memberPassword"] })).await.unwrap();
        first.get_or_insert(cookie_pair(&reply));
        assert!(round < 22);
    }
    let accounts: Value = serde_json::from_slice(&fs::read(site.dir.path().join("accounts.json")).unwrap()).unwrap();
    let member = site.expected["memberId"].as_str().unwrap();
    let mine = accounts["sessions"].as_array().unwrap().iter().filter(|s| s["userId"] == member).count();
    assert_eq!(mine, 20);
    assert!(site.auth.current_user(&request(&first.unwrap())).is_none(), "the oldest session was dropped");
    assert!(accounts["sessions"].as_array().unwrap().iter().all(|s| s["hash"].as_str().unwrap().len() == 64), "only digests of session tokens are stored");
}

#[tokio::test]
async fn sessions_survive_a_restart() {
    let site = site().await;
    let reply = site.post("login", "", json!({ "email": "owner@example.com", "password": site.expected["ownerPassword"] })).await.unwrap();
    let cookie = cookie_pair(&reply);
    let again = Auth::open(&config(site.dir.path())).await.unwrap();
    assert_eq!(again.current_user(&request(&cookie)).unwrap()["role"], "owner");
}

#[tokio::test]
async fn the_owner_can_reset_a_password_offline() {
    let site = site().await;
    let config = config(site.dir.path());
    let before = site.expected["ownerCookie"].as_str().unwrap().to_string();
    Auth::reset_password(&config, "Owner@Example.com", PASSWORD).await.unwrap();
    assert_eq!(Auth::reset_password(&config, "nobody@example.com", PASSWORD).await.unwrap_err().status, 404);
    assert_eq!(Auth::reset_password(&config, "owner@example.com", "short").await.unwrap_err().status, 400);
    assert_eq!(Auth::reset_password(&config, "bad", PASSWORD).await.unwrap_err().message, "Enter a valid email address");
    let fresh = Auth::open(&config).await.unwrap();
    assert!(fresh.current_user(&request(&before)).is_none(), "the reset signed the account out");
    let reply = fresh.handle("login", &request(""), json!({ "email": "owner@example.com", "password": PASSWORD }), &site.store.index()).await.unwrap();
    assert_eq!(reply.body["user"]["role"], "owner");
}

#[tokio::test]
async fn secrets_never_show_in_debug_output() {
    let site = site().await;
    let reply = site.post("login", "", json!({ "email": "owner@example.com", "password": site.expected["ownerPassword"] })).await.unwrap();
    let token = cookie_pair(&reply).trim_start_matches("quanta_session=").to_string();
    let accounts = fs::read_to_string(site.dir.path().join("accounts.json")).unwrap();
    let hash = serde_json::from_str::<Value>(&accounts).unwrap()["users"][0]["hash"].as_str().unwrap().to_string();
    let shown = format!("{:?} {:?} {:#?}", site.auth, reply, site.auth);
    for secret in [token.as_str(), hash.as_str(), site.expected["ownerPassword"].as_str().unwrap()] {
        assert!(!shown.contains(secret), "{shown}");
    }
}

#[tokio::test]
async fn hosted_mode_checks_its_public_address_and_other_modes_have_no_accounts() {
    let dir = tempfile::tempdir().unwrap();
    for (url, message) in [
        ("", "Hosted mode requires QUANTA_PUBLIC_URL"),
        ("http://example.com", "QUANTA_PUBLIC_URL must be an HTTPS origin (HTTP localhost is allowed for testing)"),
        ("https://quanta.test/app", "QUANTA_PUBLIC_URL must be an HTTPS origin (HTTP localhost is allowed for testing)"),
        ("https://user:pw@quanta.test", "QUANTA_PUBLIC_URL must be an HTTPS origin (HTTP localhost is allowed for testing)"),
    ] {
        let mut hosted = config(dir.path());
        hosted.public_url = url.into();
        assert_eq!(Auth::open(&hosted).await.err().unwrap().message, message, "{url}");
    }
    let mut plain = config(dir.path());
    plain.hosted = false;
    let auth = Auth::open(&plain).await.unwrap();
    assert!(!dir.path().join("accounts.json").exists(), "nothing is written unless hosted");
    let me = auth.handle("me", &request(""), Value::Null, &Default::default()).await.unwrap();
    assert_eq!(me.body, json!({ "enabled": false, "user": null, "publicUrl": null }));
    let error = auth.handle("login", &request(""), json!({}), &Default::default()).await.unwrap_err();
    assert_eq!((error.status, error.message.as_str()), (404, "Accounts are available in hosted mode"));
    let site = site().await;
    let me = site.post("me", site.expected["ownerCookie"].as_str().unwrap(), Value::Null).await.unwrap();
    assert_eq!(me.body["enabled"], true);
    assert_eq!(me.body["publicUrl"], "https://quanta.test");
    assert_eq!(me.body["user"]["email"], "owner@example.com");
    assert_eq!(site.post("teleport", "", json!({})).await.unwrap_err().status, 404);
}
