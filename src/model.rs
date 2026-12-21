//! Workspace data as it is stored on disk and sent to browsers. Field names and
//! JSON shapes are identical to Quanta 0.14, so existing data folders just open.
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::sync::Arc;

/// JavaScript prints whole numbers without ".0" or an exponent; stored timestamps are
/// whole numbers, so f64 fields holding them must serialize the same way.
pub mod js_number {
    use serde::Serializer;
    pub fn serialize<S: Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
        if value.is_finite() && value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
            serializer.serialize_i64(*value as i64)
        } else {
            serializer.serialize_f64(*value)
        }
    }
}
/// Same for the values of a map such as `Board::deleted`.
pub mod js_number_map {
    use indexmap::IndexMap;
    use serde::{Serializer, ser::SerializeMap};
    struct Whole<'a>(&'a f64);
    impl serde::Serialize for Whole<'_> {
        fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
            super::js_number::serialize(self.0, serializer)
        }
    }
    pub fn serialize<S: Serializer>(map: &IndexMap<String, f64>, serializer: S) -> Result<S::Ok, S::Error> {
        let mut out = serializer.serialize_map(Some(map.len()))?;
        for (key, value) in map {
            out.serialize_entry(key, &Whole(value))?;
        }
        out.end()
    }
}
/// A stored `null` where a collection belongs means "empty", as in 0.14.
fn null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}
fn default_settings() -> Map<String, Value> {
    let mut settings = Map::new();
    settings.insert("background".into(), Value::from("dots"));
    settings
}
fn null_settings<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Map<String, Value>, D::Error> {
    Ok(Option::<Map<String, Value>>::deserialize(deserializer)?.unwrap_or_else(default_settings))
}

fn ser_opt_number<S: serde::Serializer>(value: &Option<f64>, serializer: S) -> Result<S::Ok, S::Error> {
    match value {
        Some(number) => js_number::serialize(number, serializer),
        None => serializer.serialize_none(),
    }
}

/// Objects and strokes stay schemaless: unknown fields must survive a round trip.
pub type Entities = IndexMap<String, Arc<Value>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub folder_id: Option<String>,
    #[serde(default)]
    pub rev: u64,
    #[serde(default, serialize_with = "js_number::serialize")]
    pub created_at: f64,
    #[serde(default, serialize_with = "js_number::serialize")]
    pub updated_at: f64,
    #[serde(default = "default_settings", deserialize_with = "null_settings")]
    pub settings: Map<String, Value>,
    #[serde(default, deserialize_with = "null_default")]
    pub objects: Entities,
    #[serde(default, deserialize_with = "null_default")]
    pub strokes: Entities,
    #[serde(default, deserialize_with = "null_default", serialize_with = "js_number_map::serialize")]
    pub deleted: IndexMap<String, f64>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub id: String,
    pub name: String,
    pub folder_id: Option<String>,
    pub rev: u64,
    #[serde(serialize_with = "js_number::serialize")]
    pub updated_at: f64,
    pub objects: usize,
    pub strokes: usize,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invitation {
    pub id: String,
    pub name: String,
    pub hash: String,
    #[serde(serialize_with = "js_number::serialize")]
    pub created_at: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", serialize_with = "ser_opt_number")]
    pub expires_at: Option<f64>,
    /// "edit" (default) or "view". New in 1.0.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// Set for a link to one board (Index::invitations); folder invitations leave it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub board_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub id: String,
    pub name: String,
    /// Written as null for a top-level folder, as every earlier version did.
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default, serialize_with = "js_number::serialize")]
    pub created_at: f64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub invitations: Vec<Invitation>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Index {
    #[serde(default)]
    pub folders: Vec<Folder>,
    #[serde(default)]
    pub boards: Vec<Summary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub links: Vec<[String; 2]>,
    /// Links to a single board. New in 1.0; never sent to browsers as part of the workspace.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub invitations: Vec<Invitation>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Who is asking. Serialized as `workspace.access` for the browser.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Access {
    pub owner: bool,
    /// True when this person may look but not change anything.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub read_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_ids: Option<Vec<String>>,
    /// Accounts only: folders this person may view but not change, when they can edit others.
    /// Edit rights are per folder; see access::can_edit_folder.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_folder_ids: Option<Vec<String>>,
    /// Only this board (a single-board link).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub board_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invitation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}
impl Access {
    pub fn owner() -> Self { Self { owner: true, ..Self::default() } }
    /// Stable identity for a live connection.
    pub fn identity(&self) -> String {
        match (&self.user_id, self.owner, &self.invitation_id) {
            (Some(id), ..) => format!("user:{id}"),
            (None, true, _) => "owner".into(),
            (None, false, id) => format!("invite:{}", id.as_deref().unwrap_or_default()),
        }
    }
}

/// Facts about a request that access and policy decisions need, free of any web framework.
#[derive(Debug, Clone, Default)]
pub struct RequestInfo {
    pub method: String,
    pub path: String,
    /// Raw Host header.
    pub host: String,
    pub origin: Option<String>,
    pub cookie: String,
    pub sec_fetch_site: Option<String>,
    pub sec_fetch_mode: Option<String>,
    pub sec_fetch_dest: Option<String>,
    pub forwarded_proto: Option<String>,
    /// Who the nearest proxy says it is serving (the last X-Forwarded-For entry).
    pub forwarded_for: Option<std::net::IpAddr>,
    pub remote: Option<std::net::IpAddr>,
    /// Came in through the listener that only internet links use. Such a request is
    /// never from this computer, whatever its address and Host header claim.
    pub public: bool,
    /// Carries a header that only a proxy or tunnel adds. Programs on this computer that
    /// forward strangers here often rewrite the Host header to a local name, so such a
    /// request is never taken for the person at this computer.
    pub proxied: bool,
}
impl RequestInfo {
    pub fn cookie(&self, name: &str) -> Option<&str> {
        self.cookie.split(';').map(str::trim).find_map(|part| part.strip_prefix(name)?.strip_prefix('='))
    }
    /// Hostname without port, lowercase; IPv6 keeps its brackets.
    pub fn hostname(&self) -> String {
        let host = self.host.trim().to_lowercase();
        if host.starts_with('[') { return host.split_inclusive(']').next().unwrap_or("").to_string(); }
        host.split(':').next().unwrap_or("").to_string()
    }
    /// The visitor's address for rate limits: behind a reverse proxy on this machine or
    /// its private network, the one the proxy reports. Never use it to decide access.
    pub fn visitor(&self) -> Option<std::net::IpAddr> {
        let near = self.remote.map(|ip| ip.to_canonical()).is_some_and(|ip| match ip {
            std::net::IpAddr::V4(ip) => ip.is_loopback() || ip.is_private(),
            std::net::IpAddr::V6(ip) => ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00,
        });
        self.forwarded_for.filter(|_| near).or(self.remote)
    }
    pub fn is_loopback(&self) -> bool {
        !self.public && !self.proxied && self.remote.is_some_and(|ip| ip.to_canonical().is_loopback())
    }
    /// Sent from this computer to a local name: not over the network or a tunnel.
    pub fn is_local(&self) -> bool {
        self.is_loopback() && matches!(self.hostname().as_str(), "localhost" | "127.0.0.1" | "[::1]")
    }
}

/// Broadcast by the store after every committed change.
#[derive(Debug, Clone)]
pub enum StoreEvent {
    /// A whole board was replaced.
    Board { board: Arc<Board>, origin: Option<String> },
    /// `ops` is {objects, strokes, deleted, settings?} holding resulting values.
    Ops { board_id: String, ops: Value, rev: u64, origin: Option<String> },
    /// Name or folder changed: {boardId, name, folderId, rev, ...}.
    Meta { board_id: String, meta: Value },
    BoardDeleted { id: String },
    Workspace { index: Arc<Index> },
}
