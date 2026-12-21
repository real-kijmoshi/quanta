//! Accounts for hosted mode. Port of server/auth.mjs; accounts.json stays compatible.
//! Passwords are scrypt (N=32768, r=8, p=1, 64 bytes) over the salt's text, exactly as
//! 0.14 stored them. Session tokens are kept only as SHA-256 digests.
use crate::{
    config::Config,
    error::{Error, Result},
    model::*,
    now_ms,
    store::{persist, public_invitation},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fmt,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock, RwLock},
};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex as AsyncMutex;

const SESSION_AGE_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_USER: usize = 20;
const ATTEMPT_WINDOW_MS: i64 = 15 * 60 * 1000;

#[derive(Clone, Default, Serialize, Deserialize)]
struct User {
    id: String,
    name: String,
    email: String,
    role: String,
    salt: String,
    hash: String,
    #[serde(flatten)]
    extra: Map<String, Value>,
}
impl fmt::Debug for User {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("User").field("id", &self.id).field("role", &self.role).finish_non_exhaustive()
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Session {
    hash: String,
    #[serde(rename = "userId")]
    user_id: String,
    expires: i64,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Grant {
    #[serde(rename = "userId")]
    user_id: String,
    #[serde(rename = "folderId")]
    folder_id: String,
    #[serde(rename = "invitationId")]
    invitation_id: String,
    #[serde(rename = "joinedAt", default)]
    joined_at: i64,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Db {
    #[serde(default)]
    users: Vec<User>,
    #[serde(default)]
    sessions: Vec<Session>,
    #[serde(default)]
    grants: Vec<Grant>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

struct Attempt {
    count: u32,
    until: i64,
}

pub struct Auth {
    hosted: bool,
    public_url: String,
    file: PathBuf,
    db: RwLock<Arc<Db>>,
    write: AsyncMutex<()>,
    attempts: Mutex<HashMap<String, Attempt>>,
}
impl fmt::Debug for Auth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Auth").field("hosted", &self.hosted).finish_non_exhaustive()
    }
}

/// What an auth route answers. `cookie` is a complete Set-Cookie value.
pub struct AuthReply {
    pub body: Value,
    pub cookie: Option<String>,
}
impl fmt::Debug for AuthReply {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthReply").field("cookie", &self.cookie.as_ref().map(|_| "<set>")).finish_non_exhaustive()
    }
}

// ----------------------------------------------------------- small helpers

fn digest(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}
fn is_token(value: &str) -> bool {
    value.len() == 43 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn safe_user(user: &User) -> Value {
    json!({ "id": user.id, "name": user.name, "email": user.email, "role": user.role })
}
fn email_value(value: Option<&Value>) -> Result<String> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").expect("the email pattern is valid"));
    match value.and_then(Value::as_str) {
        Some(email) if email.len() <= 254 && pattern.is_match(email) => Ok(email.trim().to_lowercase()),
        _ => Err(Error::bad("Enter a valid email address")),
    }
}
fn password_value(value: Option<&Value>) -> Result<String> {
    match value.and_then(Value::as_str) {
        Some(password) if (12..=256).contains(&password.encode_utf16().count()) => Ok(password.to_string()),
        _ => Err(Error::bad("Use a password between 12 and 256 characters")),
    }
}

/// scrypt over the password and the salt's *text*, as 0.14 does.
async fn derive(password: &str, salt: &str) -> Result<[u8; 64]> {
    // Each hash takes 32 MB. A burst of sign-ins waits its turn instead of filling memory.
    static TURNS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let _turn = TURNS.acquire().await.map_err(|_| Error::internal("password hashing stopped"))?;
    let (password, salt) = (password.as_bytes().to_vec(), salt.as_bytes().to_vec());
    persist::blocking(move || {
        let params = scrypt::Params::new(15, 8, 1, 64).map_err(|_| Error::internal("password hashing is misconfigured"))?;
        let mut key = [0u8; 64];
        scrypt::scrypt(&password, &salt, &params, &mut key).map_err(|_| Error::internal("password hashing failed"))?;
        Ok(key)
    })
    .await
}

/// Returns (salt, hash) ready to store.
async fn password_hash(password: &str) -> Result<(String, String)> {
    let salt = hex::encode(crate::random_bytes::<16>());
    let key = derive(password, &salt).await?;
    Ok((salt, hex::encode(key)))
}

/// Always spends the same time, whether or not the account exists.
async fn password_matches(password: &str, user: Option<&User>) -> Result<bool> {
    let salt = user.map_or("0".repeat(32), |user| user.salt.clone());
    let actual = derive(password, &salt).await?;
    let stored = user.and_then(|user| hex::decode(&user.hash).ok()).filter(|bytes| bytes.len() == 64).unwrap_or_else(|| vec![0; 64]);
    Ok(bool::from(actual.ct_eq(stored.as_slice())) && user.is_some())
}

fn forbid_invitation() -> Error {
    Error::forbidden("This invitation is invalid or has been revoked")
}

/// The folder invitation a token belongs to.
fn find_invitation<'a>(index: &'a Index, token: Option<&Value>) -> Result<(&'a Folder, &'a Invitation)> {
    let Some(token) = token.and_then(Value::as_str).filter(|token| is_token(token)) else { return Err(forbid_invitation()) };
    let hash = crate::store::token_hash(token);
    let mut found = None;
    for folder in &index.folders {
        for invite in &folder.invitations {
            if bool::from(invite.hash.as_bytes().ct_eq(hash.as_bytes())) {
                found.get_or_insert((folder, invite));
            }
        }
    }
    found.ok_or_else(forbid_invitation)
}

fn claim(db: &mut Db, index: &Index, token: Option<&Value>, user: &User) -> Result<()> {
    let (folder, invite) = find_invitation(index, token)?;
    if let Some(existing) = db.grants.iter().find(|grant| grant.invitation_id == invite.id) {
        if existing.user_id != user.id {
            return Err(Error::forbidden("This invitation has already been accepted"));
        }
        return Ok(());
    }
    if invite.expires_at.is_some_and(|at| at > 0.0 && at < now_ms() as f64) {
        return Err(Error::forbidden("This invitation has expired. Ask the owner for a new one."));
    }
    if invite.email.as_ref().is_some_and(|email| !email.is_empty() && *email != user.email) {
        return Err(Error::forbidden("Sign in with the email address this invitation was created for"));
    }
    db.grants.push(Grant { user_id: user.id.clone(), folder_id: folder.id.clone(), invitation_id: invite.id.clone(), joined_at: now_ms() });
    Ok(())
}

impl Auth {
    fn snapshot(&self) -> Arc<Db> {
        self.db.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    /// Change a copy, save it, then publish it, one change at a time.
    async fn mutate<R>(&self, change: impl FnOnce(&mut Db) -> Result<R>) -> Result<R> {
        let _turn = self.write.lock().await;
        let mut draft = (*self.snapshot()).clone();
        let result = change(&mut draft)?;
        let (file, saved) = (self.file.clone(), draft.clone());
        persist::blocking(move || persist::write_json(&file, &saved, true)).await?;
        *self.db.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = Arc::new(draft);
        Ok(result)
    }

    /// Does nothing unless hosted. Creates the owner on first start.
    pub async fn open(config: &Config) -> Result<Self> {
        let auth = Self {
            hosted: config.hosted,
            public_url: config.public_url.clone(),
            file: config.data.join("accounts.json"),
            db: RwLock::new(Arc::new(Db::default())),
            write: AsyncMutex::new(()),
            attempts: Mutex::new(HashMap::new()),
        };
        if !config.hosted {
            return Ok(auth);
        }
        let origin = url::Url::parse(&config.public_url).map_err(|_| Error::internal("Hosted mode requires QUANTA_PUBLIC_URL"))?;
        let local_http = origin.scheme() == "http" && matches!(origin.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        let plain = origin.path() == "/" && origin.query().is_none() && origin.fragment().is_none() && origin.username().is_empty() && origin.password().is_none();
        if !plain || !(origin.scheme() == "https" || local_http) {
            return Err(Error::internal("QUANTA_PUBLIC_URL must be an HTTPS origin (HTTP localhost is allowed for testing)"));
        }
        let file = auth.file.clone();
        std::fs::create_dir_all(&config.data)?;
        let loaded = persist::blocking(move || persist::read_json::<Db>(&file)).await?;
        *auth.db.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = Arc::new(loaded.unwrap_or_default());
        if !auth.snapshot().users.iter().any(|user| user.role == "owner") {
            let email = email_value(crate::config::var("QUANTA_ADMIN_EMAIL").map(Value::from).as_ref())?;
            let password = crate::config::var("QUANTA_ADMIN_PASSWORD");
            if password.as_deref() == Some("replace-with-a-long-random-password") {
                return Err(Error::internal("Replace QUANTA_ADMIN_PASSWORD in .env before starting hosted mode"));
            }
            let password = password_value(password.map(Value::from).as_ref())?;
            let (salt, hash) = password_hash(&password).await?;
            let owner = User { id: uuid::Uuid::new_v4().to_string(), name: "Workspace owner".into(), email, role: "owner".into(), salt, hash, extra: Map::new() };
            auth.mutate(|db| { db.users.push(owner); Ok(()) }).await?;
        }
        Ok(auth)
    }

    fn session(&self, request: &RequestInfo) -> Option<Session> {
        let token = request.cookie("quanta_session").filter(|token| is_token(token))?;
        let wanted = digest(token);
        let now = now_ms();
        self.snapshot().sessions.iter().find(|session| bool::from(session.hash.as_bytes().ct_eq(wanted.as_bytes())) && session.expires > now).cloned()
    }

    fn user(&self, request: &RequestInfo) -> Option<User> {
        let session = self.session(request)?;
        self.snapshot().users.iter().find(|user| user.id == session.user_id).cloned()
    }

    pub fn current_user(&self, request: &RequestInfo) -> Option<Value> {
        self.user(request).map(|user| safe_user(&user))
    }

    pub fn access(&self, request: &RequestInfo, index: &Index) -> Result<Access> {
        let user = self.user(request).ok_or_else(|| Error::unauthorized("Sign in to open your workspace"))?;
        Ok(access_of(&self.snapshot(), &user, index))
    }

    /// Same grants as a signed-in session, for a personal MCP token.
    pub fn access_for_user(&self, user_id: &str, index: &Index) -> Result<Access> {
        let db = self.snapshot();
        let user = db.users.iter().find(|user| user.id == user_id).ok_or_else(|| Error::unauthorized("This connection is no longer valid"))?;
        Ok(access_of(&db, user, index))
    }

    pub fn invitation_members(&self, folder: &Folder) -> Vec<Value> {
        let db = self.snapshot();
        folder
            .invitations
            .iter()
            .map(|invite| {
                let mut value = public_invitation(invite);
                let grant = db.grants.iter().find(|grant| grant.invitation_id == invite.id);
                let member = grant.and_then(|grant| db.users.iter().find(|user| user.id == grant.user_id).map(|user| (grant, user)));
                if let (Some(map), Some((grant, user))) = (value.as_object_mut(), member) {
                    map.insert("member".into(), safe_user(user));
                    map.insert("joinedAt".into(), grant.joined_at.into());
                }
                value
            })
            .collect()
    }

    fn throttle(&self, request: &RequestInfo, email: &str) -> Result<()> {
        let now = now_ms();
        let mut attempts = self.attempts.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        attempts.retain(|_, attempt| attempt.until >= now);
        let address = request.visitor().map_or_else(|| "unknown".to_string(), |ip| ip.to_string());
        for (key, limit) in [(format!("email:{email}"), 10), (format!("ip:{address}"), 100)] {
            let attempt = attempts.entry(key).or_insert(Attempt { count: 0, until: now + ATTEMPT_WINDOW_MS });
            if attempt.count >= limit {
                return Err(Error::new(429, "Too many attempts. Try again in 15 minutes."));
            }
            attempt.count += 1;
        }
        Ok(())
    }

    fn session_cookie(&self, token: &str, max_age: i64) -> String {
        let secure = if self.public_url.starts_with("https:") { "; Secure" } else { "" };
        format!("quanta_session={token}; HttpOnly; SameSite=Lax; Path=/; Max-Age={max_age}{secure}")
    }

    async fn start_session(&self, user: &User) -> Result<String> {
        let token = URL_SAFE_NO_PAD.encode(crate::random_bytes::<32>());
        let (hash, user_id) = (digest(&token), user.id.clone());
        self.mutate(move |db| {
            let now = now_ms();
            db.sessions.retain(|session| session.expires > now);
            let own: Vec<String> = db.sessions.iter().filter(|session| session.user_id == user_id).map(|session| session.hash.clone()).collect();
            if own.len() >= MAX_SESSIONS_PER_USER {
                db.sessions.retain(|session| session.hash != own[0]);
            }
            db.sessions.push(Session { hash, user_id, expires: now + SESSION_AGE_MS });
            Ok(())
        })
        .await?;
        Ok(token)
    }

    /// /api/auth/<action>; `me` is GET, the rest POST.
    pub async fn handle(&self, action: &str, request: &RequestInfo, body: Value, index: &Index) -> Result<AuthReply> {
        if action == "me" {
            let user = if self.hosted { self.current_user(request) } else { None };
            let public_url = if self.hosted { Value::from(self.public_url.clone()) } else { Value::Null };
            return Ok(AuthReply { body: json!({ "enabled": self.hosted, "user": user, "publicUrl": public_url }), cookie: None });
        }
        if !self.hosted {
            return Err(Error::not_found("Accounts are available in hosted mode"));
        }
        if !["login", "register", "logout", "accept", "password"].contains(&action) {
            return Err(Error::not_found("No account route"));
        }
        let cleared = Some(self.session_cookie("", 0));
        if action == "logout" {
            if let Some(found) = self.session(request) {
                self.mutate(|db| { db.sessions.retain(|session| session.hash != found.hash); Ok(()) }).await?;
            }
            return Ok(AuthReply { body: json!({ "ok": true }), cookie: cleared });
        }
        if action == "accept" {
            let user = self.user(request).ok_or_else(|| Error::unauthorized("Sign in first"))?;
            self.mutate(|db| claim(db, index, body.get("token"), &user)).await?;
            return Ok(AuthReply { body: json!({ "ok": true }), cookie: None });
        }
        if action == "password" {
            let user = self.user(request).ok_or_else(|| Error::unauthorized("Sign in first"))?;
            self.throttle(request, &user.email)?;
            let current = body.get("currentPassword").and_then(Value::as_str).filter(|password| password.len() <= 256);
            let stored = self.snapshot().users.iter().find(|u| u.id == user.id).cloned();
            let correct = match current {
                Some(password) => password_matches(password, stored.as_ref()).await?,
                None => false,
            };
            if !correct {
                return Err(Error::unauthorized("Current password is incorrect"));
            }
            let (salt, hash) = password_hash(&password_value(body.get("password"))?).await?;
            self.mutate(|db| {
                if let Some(account) = db.users.iter_mut().find(|u| u.id == user.id) {
                    account.salt = salt;
                    account.hash = hash;
                }
                db.sessions.retain(|session| session.user_id != user.id);
                Ok(())
            })
            .await?;
            return Ok(AuthReply { body: json!({ "ok": true }), cookie: cleared });
        }
        let email = email_value(body.get("email"))?;
        self.throttle(request, &email)?;
        let password = password_value(body.get("password"))?;
        let user = if action == "register" {
            let name = body.get("name").and_then(Value::as_str).map(|name| name.trim().chars().take(80).collect::<String>()).unwrap_or_default();
            if name.is_empty() {
                return Err(Error::bad("Enter your name"));
            }
            find_invitation(index, body.get("token"))?;
            let (salt, hash) = password_hash(&password).await?;
            let user = User { id: uuid::Uuid::new_v4().to_string(), name, email: email.clone(), role: "member".into(), salt, hash, extra: Map::new() };
            let created = user.clone();
            self.mutate(|db| {
                if db.users.iter().any(|existing| existing.email == email) {
                    return Err(Error::new(409, "An account already exists. Sign in to accept this invitation."));
                }
                claim(db, index, body.get("token"), &created)?;
                db.users.push(created);
                Ok(())
            })
            .await?;
            user
        } else {
            let found = self.snapshot().users.iter().find(|item| item.email == email).cloned();
            if !password_matches(&password, found.as_ref()).await? {
                return Err(Error::unauthorized("Email or password is incorrect"));
            }
            let Some(user) = found else { return Err(Error::unauthorized("Email or password is incorrect")) };
            if body.get("token").is_some_and(|token| !token.is_null() && token != &Value::Bool(false) && token != "") {
                self.mutate(|db| claim(db, index, body.get("token"), &user)).await?;
            }
            user
        };
        let token = self.start_session(&user).await?;
        self.attempts.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&format!("email:{email}"));
        Ok(AuthReply { body: json!({ "user": safe_user(&user) }), cookie: Some(self.session_cookie(&token, SESSION_AGE_MS / 1000)) })
    }

    /// Offline: edits accounts.json directly.
    pub async fn reset_password(config: &Config, email: &str, password: &str) -> Result<()> {
        let target = email_value(Some(&Value::from(email)))?;
        let password = password_value(Some(&Value::from(password)))?;
        let (salt, hash) = password_hash(&password).await?;
        let file = config.data.join("accounts.json");
        persist::blocking(move || {
            let mut db = persist::read_json::<Db>(&file)?.unwrap_or_default();
            let Some(user) = db.users.iter_mut().find(|user| user.email == target) else { return Err(Error::not_found("Account not found")) };
            user.salt = salt;
            user.hash = hash;
            let id = user.id.clone();
            db.sessions.retain(|session| session.user_id != id);
            persist::write_json(&file, &db, true)
        })
        .await
    }
}

fn access_of(db: &Db, user: &User, index: &Index) -> Access {
    // A grant counts only while the invitation behind it still exists.
    let live: Vec<(&Grant, &Invitation)> = db
        .grants
        .iter()
        .filter(|grant| grant.user_id == user.id)
        .filter_map(|grant| {
            let invite = index.folders.iter().find(|folder| folder.id == grant.folder_id)?.invitations.iter().find(|invite| invite.id == grant.invitation_id)?;
            Some((grant, invite))
        })
        .collect();
    let owner = user.role == "owner";
    Access {
        owner,
        // True when nothing at all can be changed; mixed accounts list their view-only folders.
        read_only: !owner && !live.is_empty() && live.iter().all(|(_, invite)| invite.role.as_deref() == Some("view")),
        folder_id: live.first().map(|(grant, _)| grant.folder_id.clone()),
        folder_ids: Some(live.iter().map(|(grant, _)| grant.folder_id.clone()).collect()),
        view_folder_ids: (!owner)
            .then(|| live.iter().filter(|(_, invite)| invite.role.as_deref() == Some("view")).map(|(grant, _)| grant.folder_id.clone()).collect::<Vec<_>>())
            .filter(|ids| !ids.is_empty()),
        user_id: Some(user.id.clone()),
        name: Some(user.name.clone()),
        ..Access::default()
    }
}
