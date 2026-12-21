//! Per-account provider keys (AES-256-GCM at rest) and MCP tokens (hashed).
//! Port of server/connections.mjs; connections.json and .key stay compatible.
//!
//! A sealed key is `base64(iv).base64(tag).base64(body)`, which is what 0.14 wrote.
use crate::{
    config::Config,
    error::{Error, Result},
    now_ms,
    store::persist,
};
use aes_gcm::{Aes256Gcm, Key, KeyInit, Nonce, aead::AeadInPlace};
use base64::{
    Engine,
    alphabet,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig, general_purpose::{STANDARD, URL_SAFE_NO_PAD}},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    io::{ErrorKind, Write},
    path::PathBuf,
    sync::{Arc, RwLock},
};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex as AsyncMutex;

pub const BYO_PROVIDERS: &[&str] = &["openai", "anthropic", "openrouter"];
const MAX_TOKENS: usize = 10;
const TOUCH_AFTER_MS: i64 = 10 * 60 * 1000;

/// Node's base64 decoder accepts padded and unpadded input alike; so do we.
const LENIENT: GeneralPurpose = GeneralPurpose::new(&alphabet::STANDARD, GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent));

/// Decrypted key and the models its owner may pick.
#[derive(Clone, Default)]
pub struct ProviderKey {
    pub key: String,
    pub models: Vec<String>,
}
impl fmt::Debug for ProviderKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderKey").field("key", &"<hidden>").field("models", &self.models.len()).finish()
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredKey {
    sealed: String,
    #[serde(default)]
    hint: String,
    #[serde(default)]
    models: Vec<String>,
    #[serde(default)]
    saved_at: i64,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredToken {
    id: String,
    name: String,
    hash: String,
    #[serde(default)]
    created_at: i64,
    #[serde(default)]
    last_used_at: Option<i64>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Account {
    #[serde(default)]
    providers: BTreeMap<String, StoredKey>,
    #[serde(default)]
    tokens: Vec<StoredToken>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Db {
    #[serde(default)]
    users: BTreeMap<String, Account>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

pub struct Connections {
    file: PathBuf,
    secret: [u8; 32],
    db: RwLock<Arc<Db>>,
    write: Arc<AsyncMutex<()>>,
}
impl fmt::Debug for Connections {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Connections").finish_non_exhaustive()
    }
}

fn digest(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

fn load_secret(config: &Config) -> Result<[u8; 32]> {
    // QUANTA_SECRET lets an operator keep the key outside the data volume.
    if let Some(secret) = crate::config::var("QUANTA_SECRET") {
        return Ok(Sha256::digest(secret.as_bytes()).into());
    }
    let file = config.data.join("connections.key");
    let read = |file: &PathBuf| -> Result<Vec<u8>> {
        let text = std::fs::read_to_string(file)?;
        let compact: String = text.split_whitespace().collect();
        LENIENT.decode(compact.as_bytes()).or_else(|_| URL_SAFE_NO_PAD.decode(compact.trim_end_matches('=').as_bytes())).map_err(|_| Error::internal("connections.key must hold 32 bytes"))
    };
    let bytes = match std::fs::metadata(&file) {
        Ok(_) => read(&file)?,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            std::fs::create_dir_all(&config.data)?;
            let fresh = crate::random_bytes::<32>();
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            match options.open(&file) {
                Ok(mut handle) => {
                    handle.write_all(STANDARD.encode(fresh).as_bytes())?;
                    handle.sync_all()?;
                    fresh.to_vec()
                }
                Err(error) if error.kind() == ErrorKind::AlreadyExists => read(&file)?,
                Err(error) => return Err(error.into()),
            }
        }
        Err(error) => return Err(error.into()),
    };
    bytes.try_into().map_err(|_| Error::internal("connections.key must hold 32 bytes"))
}

fn seal(secret: &[u8; 32], text: &str) -> Result<String> {
    let iv = crate::random_bytes::<12>();
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(secret));
    let mut body = text.as_bytes().to_vec();
    let tag = cipher.encrypt_in_place_detached(Nonce::from_slice(&iv), b"", &mut body).map_err(|_| Error::internal("could not encrypt the key"))?;
    Ok([iv.as_slice(), tag.as_slice(), body.as_slice()].map(|part| STANDARD.encode(part)).join("."))
}

fn open_sealed(secret: &[u8; 32], sealed: &str) -> Option<String> {
    let mut parts = sealed.split('.').map(|part| LENIENT.decode(part.as_bytes()).ok());
    let (iv, tag, mut body) = (parts.next()??, parts.next()??, parts.next()??);
    if parts.next().is_some() || iv.len() != 12 || tag.len() != 16 {
        return None;
    }
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(secret));
    cipher.decrypt_in_place_detached(Nonce::from_slice(&iv), b"", &mut body, aes_gcm::Tag::from_slice(&tag)).ok()?;
    String::from_utf8(body).ok()
}

impl Connections {
    pub async fn open(config: &Config) -> Result<Self> {
        let secret = persist::blocking({
            let config = config.clone();
            move || load_secret(&config)
        })
        .await?;
        let file = config.data.join("connections.json");
        let loaded = persist::blocking({
            let file = file.clone();
            move || persist::read_json::<Db>(&file)
        })
        .await?;
        Ok(Self { file, secret, db: RwLock::new(Arc::new(loaded.unwrap_or_default())), write: Arc::new(AsyncMutex::new(())) })
    }

    fn snapshot(&self) -> Arc<Db> {
        self.db.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    async fn mutate<R>(&self, change: impl FnOnce(&mut Db) -> Result<R>) -> Result<R> {
        let _turn = self.write.lock().await;
        let mut draft = (*self.snapshot()).clone();
        let result = change(&mut draft)?;
        let (file, saved) = (self.file.clone(), draft.clone());
        persist::blocking(move || persist::write_json(&file, &saved, true)).await?;
        *self.db.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = Arc::new(draft);
        Ok(result)
    }

    pub fn list(&self, user: &str) -> Value {
        let db = self.snapshot();
        let empty = Account::default();
        let mine = db.users.get(user).unwrap_or(&empty);
        let providers: Vec<Value> = BYO_PROVIDERS
            .iter()
            .map(|id| json!({ "id": id, "connected": mine.providers.contains_key(*id), "hint": mine.providers.get(*id).map_or("", |p| p.hint.as_str()) }))
            .collect();
        let tokens: Vec<Value> = mine.tokens.iter().map(|t| json!({ "id": t.id, "name": t.name, "createdAt": t.created_at, "lastUsedAt": t.last_used_at })).collect();
        json!({ "providers": providers, "tokens": tokens })
    }

    /// Decrypted keys and discovered models for one account's assistant requests.
    pub fn credentials(&self, user: &str) -> HashMap<String, ProviderKey> {
        let db = self.snapshot();
        let mut out = HashMap::new();
        for (id, stored) in db.users.get(user).map(|a| &a.providers).into_iter().flatten() {
            // Unreadable after a secret change: treat as disconnected.
            if let Some(key) = open_sealed(&self.secret, &stored.sealed) {
                out.insert(id.clone(), ProviderKey { key, models: stored.models.clone() });
            }
        }
        out
    }

    pub async fn save_key(&self, user: &str, provider: &str, key: &str, models: Vec<String>) -> Result<()> {
        if !BYO_PROVIDERS.contains(&provider) {
            return Err(Error::bad("Unknown provider"));
        }
        let clean = key.trim();
        if clean.chars().count() < 8 || key.chars().count() > 400 || clean.chars().any(char::is_whitespace) {
            return Err(Error::bad("Paste the full API key"));
        }
        let last: String = clean.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
        let stored = StoredKey { sealed: seal(&self.secret, clean)?, hint: format!("…{last}"), models: models.into_iter().take(300).collect(), saved_at: now_ms(), extra: Map::new() };
        let (user, provider) = (user.to_string(), provider.to_string());
        self.mutate(move |db| { db.users.entry(user).or_default().providers.insert(provider, stored); Ok(()) }).await
    }

    pub async fn remove_key(&self, user: &str, provider: &str) -> Result<()> {
        let (user, provider) = (user.to_string(), provider.to_string());
        self.mutate(move |db| { db.users.entry(user).or_default().providers.remove(&provider); Ok(()) }).await
    }

    pub async fn create_token(&self, user: &str, name: Option<&str>) -> Result<Value> {
        let label: String = name.map(|name| name.trim().chars().take(60).collect()).unwrap_or_default();
        if label.is_empty() {
            return Err(Error::bad("Name this connection, for example “ChatGPT”"));
        }
        let token = format!("qmcp_{}", URL_SAFE_NO_PAD.encode(crate::random_bytes::<32>()));
        let id = uuid::Uuid::new_v4().to_string();
        let stored = StoredToken { id: id.clone(), name: label.clone(), hash: digest(&token), created_at: now_ms(), last_used_at: None };
        let user = user.to_string();
        self.mutate(move |db| {
            let mine = db.users.entry(user).or_default();
            if mine.tokens.len() >= MAX_TOKENS {
                return Err(Error::bad(format!("You can keep up to {MAX_TOKENS} connections. Revoke one first.")));
            }
            mine.tokens.push(stored);
            Ok(())
        })
        .await?;
        Ok(json!({ "id": id, "name": label, "token": token }))
    }

    pub async fn revoke_token(&self, user: &str, id: &str) -> Result<()> {
        let (user, id) = (user.to_string(), id.to_string());
        self.mutate(move |db| { db.users.entry(user).or_default().tokens.retain(|t| t.id != id); Ok(()) }).await
    }

    /// Resolves a presented token to its account id, or None. Compares hashes only.
    pub fn user_for_token(&self, token: &str) -> Option<String> {
        let valid = token.strip_prefix("qmcp_").is_some_and(|rest| rest.len() == 43 && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
        if !valid {
            return None;
        }
        let wanted = digest(token);
        let now = now_ms();
        let mut found = None;
        for (user, account) in &self.snapshot().users {
            for stored in &account.tokens {
                if bool::from(stored.hash.as_bytes().ct_eq(wanted.as_bytes())) {
                    found.get_or_insert((user.clone(), stored.id.clone(), stored.last_used_at.is_none_or(|at| now - at > TOUCH_AFTER_MS)));
                }
            }
        }
        let (user, token_id, stale) = found?;
        if stale {
            self.note_use(&user, &token_id, now);
        }
        Some(user)
    }

    /// Remember when a token was last used. Quiet and best effort; the answer to the
    /// caller never waits for the disk.
    fn note_use(&self, user: &str, token_id: &str, now: i64) {
        let mut next = (*self.snapshot()).clone();
        let Some(stored) = next.users.get_mut(user).and_then(|a| a.tokens.iter_mut().find(|t| t.id == token_id)) else { return };
        stored.last_used_at = Some(now);
        *self.db.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = Arc::new(next);
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let (file, write, snapshot) = (self.file.clone(), self.write.clone(), self.snapshot());
        runtime.spawn(async move {
            let _turn = write.lock().await;
            let _ = persist::blocking(move || persist::write_json(&file, &*snapshot, true)).await;
        });
    }
}
