//! Static files: the embedded web app (client/, shared/, vendor/) and uploaded assets.
//! Port of serveStatic in server/index.mjs.
use crate::{App, error::Error, model::*};
use axum::{
    body::Body,
    response::Response,
};
use base64::{Engine, engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD}};
use bytes::Bytes;
use http::{HeaderMap, HeaderValue, StatusCode, header};
use rust_embed::RustEmbed;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    io::Write,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::sync::OnceCell;

#[derive(RustEmbed)]
#[folder = "packages/client/"]
struct ClientFiles;
#[derive(RustEmbed)]
#[folder = "packages/shared/"]
struct SharedFiles;
#[derive(RustEmbed)]
#[folder = "apps/server/vendor/"]
struct VendorFiles;

/// Third-party libraries served under /vendor/<name>/.
const VENDOR: [&str; 3] = ["katex", "pdfjs", "fonts"];
const COMPRESS_MIN_BYTES: usize = 512;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Area {
    Client,
    Shared,
    Vendor,
}

pub fn mime_for(name: &str) -> &'static str {
    let ext = name.rsplit_once('.').map(|(_, ext)| ext.to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "wasm" => "application/wasm",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "webm" => "audio/webm",
        "m4a" => "audio/mp4",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "mp3" => "audio/mpeg",
        "py" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn compressible(mime: &str) -> bool {
    let kind = mime.split(';').next().unwrap_or("");
    kind.starts_with("text/") || matches!(kind, "application/json" | "application/javascript" | "application/wasm" | "application/xml" | "image/svg+xml")
}

/// A file ready to be sent, with its compressed forms made on first use.
pub struct Entry {
    raw: Bytes,
    pub etag: String,
    pub mime: &'static str,
    /// What the page or worker in this file may do, for those that need a rule of their own.
    csp: Option<HeaderValue>,
    compressible: bool,
    br: OnceCell<Bytes>,
    gzip: OnceCell<Bytes>,
}

/// The app runs only the scripts shipped with it, so text on a board can never become
/// script even if a card slips past the escaping. Code cards need `eval`, so the two
/// workers that run them have their own rule: evaluate, but reach nothing here.
fn policy_for(name: &str, raw: &[u8]) -> Option<HeaderValue> {
    let policy = match name {
        "src/js-worker.js" => "default-src 'none'; script-src 'self' 'unsafe-eval'".to_string(),
        "src/py-worker.js" => {
            let python = "https://cdn.jsdelivr.net/pyodide/";
            format!("default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' {python}; connect-src {python}")
        }
        _ if name.ends_with(".html") => {
            let hashes: String = inline_scripts(&String::from_utf8_lossy(raw))
                .map(|script| format!(" 'sha256-{}'", STANDARD.encode(Sha256::digest(script.as_bytes()))))
                .collect();
            format!("script-src 'self'{hashes}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
        }
        _ => return None,
    };
    HeaderValue::from_str(&policy).ok()
}

fn inline_scripts(html: &str) -> impl Iterator<Item = &str> {
    html.split("<script>").skip(1).filter_map(|rest| rest.split_once("</script>").map(|(script, _)| script))
}

fn etag_of(hash: &[u8]) -> String {
    format!("\"{}\"", URL_SAFE_NO_PAD.encode(hash))
}

impl Entry {
    fn new(raw: Bytes, hash: &[u8], name: &str) -> Self {
        let mime = mime_for(name);
        Self {
            csp: policy_for(name, &raw),
            compressible: compressible(mime) && raw.len() >= COMPRESS_MIN_BYTES,
            raw,
            etag: etag_of(hash),
            mime,
            br: OnceCell::new(),
            gzip: OnceCell::new(),
        }
    }

    /// The body for an encoding: compressed once (brotli 5, gzip 6), then reused.
    async fn encoded(&self, encoding: Encoding) -> Bytes {
        let cell = match encoding {
            Encoding::Brotli => &self.br,
            Encoding::Gzip => &self.gzip,
        };
        cell.get_or_init(|| async {
            let raw = self.raw.clone();
            tokio::task::spawn_blocking(move || compress(&raw, encoding)).await.unwrap_or_default()
        })
        .await
        .clone()
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Encoding {
    Brotli,
    Gzip,
}
impl Encoding {
    fn name(self) -> &'static str {
        match self {
            Self::Brotli => "br",
            Self::Gzip => "gzip",
        }
    }
}

fn compress(raw: &[u8], encoding: Encoding) -> Bytes {
    let mut out = Vec::with_capacity(raw.len() / 3);
    match encoding {
        Encoding::Brotli => {
            let mut writer = brotli::CompressorWriter::new(&mut out, 4096, 5, 22);
            let _ = writer.write_all(raw);
            drop(writer);
        }
        Encoding::Gzip => {
            let mut writer = flate2::write::GzEncoder::new(&mut out, flate2::Compression::new(6));
            let _ = writer.write_all(raw);
            let _ = writer.finish();
        }
    }
    Bytes::from(out)
}

/// Which encoding to use for an Accept-Encoding header: brotli, then gzip, else none.
pub fn accepted_encoding(header: Option<&str>) -> Option<Encoding> {
    let header = header?;
    let (mut br, mut gzip, mut star) = (0.0_f32, 0.0_f32, 0.0_f32);
    let (mut seen_br, mut seen_gzip) = (false, false);
    for part in header.split(',') {
        let part = part.trim().to_ascii_lowercase();
        let mut pieces = part.split(';');
        let name = pieces.next().unwrap_or("").trim();
        if name.is_empty() {
            continue;
        }
        let mut quality = 1.0_f32;
        for param in pieces {
            if let Some(value) = param.trim().strip_prefix('q').map(str::trim_start).and_then(|rest| rest.strip_prefix('='))
                && let Ok(parsed) = value.trim().parse::<f32>() {
                    quality = parsed;
                }
        }
        match name {
            "br" if !seen_br => (br, seen_br) = (quality, true),
            "gzip" if !seen_gzip => (gzip, seen_gzip) = (quality, true),
            "*" => star = quality,
            _ => {}
        }
    }
    if (if seen_br { br } else { star }) > 0.0 {
        return Some(Encoding::Brotli);
    }
    if (if seen_gzip { gzip } else { star }) > 0.0 {
        return Some(Encoding::Gzip);
    }
    None
}

/// If-None-Match against an ETag, comparing weakly as the old server did.
pub fn etag_matches(header: Option<&str>, etag: &str) -> bool {
    let Some(header) = header else { return false };
    let bare = etag.trim_start_matches("W/");
    header.split(',').any(|tag| {
        let tag = tag.trim();
        tag == "*" || tag.trim_start_matches("W/") == bare
    })
}

/// A request path made safe: percent-decoded, `.` and `..` resolved without ever
/// leaving the root, no empty parts. None for anything that cannot name a public file.
pub fn clean_path(raw: &str) -> Result<Vec<String>, Error> {
    let decoded = percent_decode(raw).ok_or_else(|| Error::bad("URI malformed"))?;
    let mut parts: Vec<&str> = Vec::new();
    for part in decoded.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    Ok(parts.into_iter().map(str::to_string).collect())
}

fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            let value = u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?;
            out.push(value);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// A name that is safe to look up as a file: no dot files, separators, drive letters or control characters.
fn public_part(part: &str) -> bool {
    !part.starts_with('.') && !part.chars().any(|c| c.is_control() || matches!(c, '\\' | ':' | '/' | '<' | '>' | '"' | '|' | '?' | '*'))
}

pub struct Statics {
    /// QUANTA_DEV=1: read from the source folders so client edits show on reload.
    dev: bool,
    root: PathBuf,
    cache: Mutex<HashMap<String, Arc<Entry>>>,
}

impl Statics {
    pub fn new() -> Self {
        Self::with_dev(crate::config::var("QUANTA_DEV").as_deref() == Some("1"))
    }
    pub fn with_dev(dev: bool) -> Self {
        Self { dev, root: PathBuf::from(env!("CARGO_MANIFEST_DIR")), cache: Mutex::default() }
    }

    /// Where a public URL path points, or None when it is not a public static file.
    pub fn locate(path: &str) -> Result<Option<(Area, String)>, Error> {
        let parts = clean_path(path)?;
        if parts.iter().any(|part| !public_part(part)) {
            return Ok(None);
        }
        let located = match parts.first().map(String::as_str) {
            None => Some((Area::Client, "index.html".to_string())),
            Some("vendor") => match parts.get(1) {
                Some(name) if VENDOR.contains(&name.as_str()) && parts.len() > 2 => Some((Area::Vendor, parts[1..].join("/"))),
                _ => None,
            },
            Some("shared") if parts.len() > 1 => Some((Area::Shared, parts[1..].join("/"))),
            Some(_) => Some((Area::Client, parts.join("/"))),
        };
        Ok(located)
    }

    fn folder(area: Area) -> &'static str {
        match area {
            Area::Client => "packages/client",
            Area::Shared => "packages/shared",
            Area::Vendor => "apps/server/vendor",
        }
    }

    pub fn get(&self, area: Area, rel: &str) -> Option<Arc<Entry>> {
        if self.dev {
            return self.get_from_disk(area, rel);
        }
        let key = format!("{}/{rel}", Self::folder(area));
        if let Some(entry) = self.cache.lock().ok()?.get(&key) {
            return Some(entry.clone());
        }
        let file = match area {
            Area::Client => ClientFiles::get(rel),
            Area::Shared => SharedFiles::get(rel),
            Area::Vendor => VendorFiles::get(rel),
        }?;
        let raw = match file.data {
            std::borrow::Cow::Borrowed(bytes) => Bytes::from_static(bytes),
            std::borrow::Cow::Owned(vec) => Bytes::from(vec),
        };
        let entry = Arc::new(Entry::new(raw, &file.metadata.sha256_hash(), rel));
        self.cache.lock().ok()?.insert(key, entry.clone());
        Some(entry)
    }

    fn get_from_disk(&self, area: Area, rel: &str) -> Option<Arc<Entry>> {
        if rel.split('/').any(|part| part.is_empty() || part == "." || part == "..") {
            return None;
        }
        let mut file = self.root.join(Self::folder(area));
        file.extend(rel.split('/'));
        let raw = Bytes::from(std::fs::read(&file).ok()?);
        let hash = Sha256::digest(&raw);
        let key = format!("{}/{rel}", Self::folder(area));
        let mut cache = self.cache.lock().ok()?;
        if let Some(entry) = cache.get(&key)
            && entry.etag == etag_of(&hash) {
                return Some(entry.clone());
            }
        let entry = Arc::new(Entry::new(raw, &hash, rel));
        cache.insert(key, entry.clone());
        Some(entry)
    }

    /// The response for a public static URL, or None when there is no such file.
    pub async fn serve(&self, path: &str, versioned: bool, headers: &HeaderMap, head: bool) -> Result<Response, Error> {
        let Some((area, rel)) = Self::locate(path)? else { return Ok(not_found(false)) };
        let Some(entry) = self.get(area, &rel) else { return Ok(not_found(true)) };
        let cache = if versioned { "public, max-age=31536000, immutable" } else { "no-cache" };
        Ok(respond(&entry, headers, head, cache).await)
    }
}

impl Default for Statics {
    fn default() -> Self {
        Self::new()
    }
}

pub fn not_found(with_type: bool) -> Response {
    let mut response = Response::new(Body::from("Not Found"));
    *response.status_mut() = StatusCode::NOT_FOUND;
    if with_type {
        response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    }
    response
}

fn value(text: &str) -> HeaderValue {
    HeaderValue::from_str(text).unwrap_or_else(|_| HeaderValue::from_static(""))
}

fn header_text(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// 304, or the body in the best encoding the client accepts.
pub async fn respond(entry: &Entry, request: &HeaderMap, head: bool, cache_control: &str) -> Response {
    let mut response = Response::new(Body::empty());
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(entry.mime));
    headers.insert(header::CACHE_CONTROL, value(cache_control));
    headers.insert(header::ETAG, value(&entry.etag));
    if let Some(policy) = &entry.csp {
        headers.insert(header::CONTENT_SECURITY_POLICY, policy.clone());
    }
    if entry.compressible {
        headers.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    }
    if etag_matches(header_text(request, header::IF_NONE_MATCH), &entry.etag) {
        *response.status_mut() = StatusCode::NOT_MODIFIED;
        return response;
    }
    let mut body = entry.raw.clone();
    if entry.compressible
        && let Some(encoding) = accepted_encoding(header_text(request, header::ACCEPT_ENCODING)) {
            body = entry.encoded(encoding).await;
            response.headers_mut().insert(header::CONTENT_ENCODING, HeaderValue::from_static(encoding.name()));
        }
    response.headers_mut().insert(header::CONTENT_LENGTH, value(&body.len().to_string()));
    if !head {
        *response.body_mut() = Body::from(body);
    }
    response
}

type Refs = (u64, Arc<HashSet<String>>);

/// Uploaded files. Whoever may see a board may see the files on it; the person
/// who just uploaded a file may see it for an hour before it is on a board.
#[derive(Default)]
pub struct Uploads {
    pending: Mutex<HashMap<String, i64>>,
    /// board id -> (rev, asset names it mentions)
    refs: Mutex<HashMap<String, Refs>>,
    /// uploader -> (start of the hour, bytes since)
    used: Mutex<HashMap<String, (i64, u64)>>,
}
/// What one guest or account may upload in an hour: several large PDFs, not a full disk.
const UPLOAD_HOURLY_BYTES: u64 = 500 * 1024 * 1024;
const UPLOAD_GRACE_MS: i64 = 3_600_000;
const PENDING_LIMIT: usize = 2000;


/// `/assets/<name>` mentions in a document, by name.
fn asset_names(text: &str) -> HashSet<String> {
    let mut names = HashSet::new();
    for (at, _) in text.match_indices("/assets/") {
        let rest = &text[at + "/assets/".len()..];
        let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))).unwrap_or(rest.len());
        if end > 0 {
            names.insert(rest[..end].to_string());
        }
    }
    names
}

impl Uploads {
    /// Counts `bytes` for this uploader; false when the hour's share is used up.
    pub fn within_limit(&self, owner_key: &str, bytes: u64) -> bool {
        let now = crate::now_ms();
        let Ok(mut used) = self.used.lock() else { return false };
        used.retain(|_, (since, _)| now - *since < UPLOAD_GRACE_MS);
        let (_, total) = used.entry(owner_key.to_string()).or_insert((now, 0));
        if *total + bytes > UPLOAD_HOURLY_BYTES {
            return false;
        }
        *total += bytes;
        true
    }

    pub fn remember(&self, owner_key: &str, url: &str) {
        let Ok(mut pending) = self.pending.lock() else { return };
        pending.insert(format!("{owner_key}:{url}"), crate::now_ms());
        if pending.len() > PENDING_LIMIT
            && let Some(oldest) = pending.iter().min_by_key(|(_, at)| **at).map(|(key, _)| key.clone()) {
                pending.remove(&oldest);
            }
    }

    fn recently_uploaded(&self, owner_key: &str, name: &str) -> bool {
        let at = self.pending.lock().ok().and_then(|p| p.get(&format!("{owner_key}:/assets/{name}")).copied()).unwrap_or(0);
        crate::now_ms() - at <= UPLOAD_GRACE_MS
    }

    async fn board_mentions(&self, app: &App, summary: &Summary, name: &str) -> bool {
        let cached = self.refs.lock().ok().and_then(|r| r.get(&summary.id).filter(|(rev, _)| *rev == summary.rev).map(|(_, names)| names.clone()));
        let names = match cached {
            Some(names) => names,
            None => {
                let Ok(Some(board)) = app.store.board(&summary.id).await else { return false };
                let rev = board.rev;
                let names = tokio::task::spawn_blocking(move || Arc::new(serde_json::to_string(&*board).map(|text| asset_names(&text)).unwrap_or_default()))
                    .await
                    .unwrap_or_default();
                if let Ok(mut refs) = self.refs.lock() {
                    if refs.len() > 4096 {
                        refs.clear();
                    }
                    refs.insert(summary.id.clone(), (rev, names.clone()));
                }
                names
            }
        };
        names.contains(name)
    }

    /// Whether this person may fetch the asset.
    pub async fn allowed(&self, app: &App, index: &Index, access: &Access, name: &str) -> bool {
        if access.owner {
            return true;
        }
        let owner_key = access.user_id.as_deref().or(access.invitation_id.as_deref()).unwrap_or_default();
        if self.recently_uploaded(owner_key, name) {
            return true;
        }
        for summary in index.boards.iter().filter(|b| crate::access::can_board(index, access, &b.id)) {
            if self.board_mentions(app, summary, name).await {
                return true;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uploads_have_an_hourly_share_each() {
        let uploads = Uploads::default();
        assert!(uploads.within_limit("ann", UPLOAD_HOURLY_BYTES - 1));
        assert!(!uploads.within_limit("ann", 2));
        assert!(uploads.within_limit("ann", 1), "a refused file does not count");
        assert!(uploads.within_limit("bob", 2));
        uploads.used.lock().expect("lock").get_mut("ann").expect("ann").0 -= UPLOAD_GRACE_MS;
        assert!(uploads.within_limit("ann", 2), "a new hour");
    }

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, text) in pairs {
            map.insert(*name, value(text));
        }
        map
    }
    async fn body(response: Response) -> Bytes {
        axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap_or_default()
    }

    #[test]
    fn encoding_negotiation() {
        assert_eq!(accepted_encoding(None), None);
        assert_eq!(accepted_encoding(Some("gzip, deflate, br")), Some(Encoding::Brotli));
        assert_eq!(accepted_encoding(Some("gzip")), Some(Encoding::Gzip));
        assert_eq!(accepted_encoding(Some("br;q=0, gzip")), Some(Encoding::Gzip));
        assert_eq!(accepted_encoding(Some("br;q=0, gzip;q=0")), None);
        assert_eq!(accepted_encoding(Some("*")), Some(Encoding::Brotli));
        assert_eq!(accepted_encoding(Some("*;q=0, gzip")), Some(Encoding::Gzip));
        assert_eq!(accepted_encoding(Some("gzip, *;q=0")), Some(Encoding::Gzip));
        assert_eq!(accepted_encoding(Some("identity")), None);
        assert_eq!(accepted_encoding(Some("BR ; Q=0.5")), Some(Encoding::Brotli));
        assert_eq!(accepted_encoding(Some("br;q=0, br")), None, "the first mention counts");
        assert_eq!(accepted_encoding(Some(",,")), None);
    }

    #[test]
    fn etags_compare_weakly() {
        assert!(etag_matches(Some("\"abc\""), "\"abc\""));
        assert!(etag_matches(Some("W/\"abc\""), "\"abc\""));
        assert!(etag_matches(Some("\"x\", \"abc\""), "\"abc\""));
        assert!(etag_matches(Some("*"), "\"abc\""));
        assert!(!etag_matches(Some("\"abd\""), "\"abc\""));
        assert!(!etag_matches(None, "\"abc\""));
    }

    #[test]
    fn paths_cannot_leave_their_folder() {
        let located = |path: &str| Statics::locate(path).ok().flatten();
        assert_eq!(located("/"), Some((Area::Client, "index.html".into())));
        assert_eq!(located("/src/app.js"), Some((Area::Client, "src/app.js".into())));
        assert_eq!(located("/shared/pen-path.js"), Some((Area::Shared, "pen-path.js".into())));
        assert_eq!(located("/vendor/katex/katex.min.js"), Some((Area::Vendor, "katex/katex.min.js".into())));
        // Climbing out only reaches the top of the public tree, never the disk.
        assert_eq!(located("/../../etc/passwd"), Some((Area::Client, "etc/passwd".into())));
        assert_eq!(located("/shared/../index.html"), Some((Area::Client, "index.html".into())));
        assert_eq!(located("/%2e%2e/%2e%2e/secret"), Some((Area::Client, "secret".into())));
        for hidden in ["/.env", "/src/.git/config", "/%2eenv", "/vendor/.hidden/x", "/a/%5c..%5cb", "/c:/windows/win.ini", "/a%00b", "/vendor/other/x.js", "/vendor/katex", "/vendor"] {
            assert_eq!(located(hidden), None, "{hidden}");
        }
        assert!(Statics::locate("/%zz").is_err());
        assert!(Statics::locate("/%ff").is_err(), "not UTF-8");
    }

    #[test]
    fn pages_run_only_their_own_scripts() {
        let statics = Statics::with_dev(false);
        let csp = |rel: &str| statics.get(Area::Client, rel).and_then(|entry| entry.csp.clone()).map(|v| v.to_str().unwrap_or_default().to_string());
        let page = csp("index.html").unwrap_or_default();
        assert!(page.starts_with("script-src 'self' 'sha256-") && !page.contains("unsafe"), "{page}");
        // A checkout with Windows line endings must hash what it serves.
        assert_eq!(inline_scripts("<script>a\r\n</script><script src=x></script>").collect::<Vec<_>>(), ["a\r\n"]);
        let worker = csp("src/js-worker.js").unwrap_or_default();
        assert!(worker.contains("default-src 'none'") && !worker.contains("connect-src"), "{worker}");
        assert!(csp("src/main.js").is_none());
    }

    #[test]
    fn mime_types() {
        assert_eq!(mime_for("a.js"), "text/javascript; charset=utf-8");
        assert_eq!(mime_for("a.MJS"), "text/javascript; charset=utf-8");
        assert_eq!(mime_for("a.woff2"), "font/woff2");
        assert_eq!(mime_for("a.svg"), "image/svg+xml");
        assert_eq!(mime_for("a.wasm"), "application/wasm");
        assert_eq!(mime_for("a.unknown"), "application/octet-stream");
        assert_eq!(mime_for("noext"), "application/octet-stream");
    }

    #[test]
    fn asset_names_are_found_in_documents() {
        let names = asset_names(r#"{"src":"/assets/abc123.png","b":"/assets/d-e_f.svg?x=1","c":"/assets/"}"#);
        assert!(names.contains("abc123.png") && names.contains("d-e_f.svg"));
        assert_eq!(names.len(), 2);
    }

    #[tokio::test]
    async fn embedded_files_are_served_with_encodings_and_etags() {
        let statics = Statics::with_dev(false);
        let plain = statics.serve("/", false, &HeaderMap::new(), false).await.unwrap_or_else(|_| not_found(false));
        assert_eq!(plain.status(), 200);
        assert_eq!(plain.headers()[header::CONTENT_TYPE], "text/html; charset=utf-8");
        assert_eq!(plain.headers()[header::CACHE_CONTROL], "no-cache");
        assert_eq!(plain.headers()[header::VARY], "accept-encoding");
        let etag = plain.headers()[header::ETAG].to_str().unwrap_or("").to_string();
        assert!(etag.starts_with('"') && etag.ends_with('"'));
        let original = body(plain).await;
        assert!(original.starts_with(b"<!doctype html>") || original.starts_with(b"<!DOCTYPE html>"), "index.html");

        // brotli and gzip decode back to the original.
        let request = headers(&[("accept-encoding", "br, gzip")]);
        let compressed = statics.serve("/", false, &request, false).await.unwrap_or_else(|_| not_found(false));
        assert_eq!(compressed.headers()[header::CONTENT_ENCODING], "br");
        assert_eq!(compressed.headers()[header::ETAG].to_str().unwrap_or(""), etag);
        let packed = body(compressed).await;
        let mut unpacked = Vec::new();
        assert!(brotli::BrotliDecompress(&mut packed.as_ref(), &mut unpacked).is_ok());
        assert_eq!(unpacked, original.as_ref());
        let zipped = statics.serve("/", false, &headers(&[("accept-encoding", "gzip")]), false).await.unwrap_or_else(|_| not_found(false));
        assert_eq!(zipped.headers()[header::CONTENT_ENCODING], "gzip");
        let packed = body(zipped).await;
        let mut decoder = flate2::read::GzDecoder::new(packed.as_ref());
        let mut unpacked = Vec::new();
        assert!(std::io::Read::read_to_end(&mut decoder, &mut unpacked).is_ok());
        assert_eq!(unpacked, original.as_ref());

        // 304 for a matching tag, with or without compression, and for weak tags.
        for tag in [etag.clone(), format!("W/{etag}"), "*".to_string()] {
            let again = statics.serve("/", false, &headers(&[("if-none-match", &tag), ("accept-encoding", "br")]), false).await.unwrap_or_else(|_| not_found(false));
            assert_eq!(again.status(), 304, "{tag}");
            assert_eq!(again.headers()[header::ETAG].to_str().unwrap_or(""), etag);
            assert!(body(again).await.is_empty());
        }
        let stale = statics.serve("/", false, &headers(&[("if-none-match", "\"nope\"")]), false).await.unwrap_or_else(|_| not_found(false));
        assert_eq!(stale.status(), 200);
    }

    #[tokio::test]
    async fn versioned_urls_are_immutable_and_head_has_no_body() {
        let statics = Statics::with_dev(false);
        let versioned = statics.serve("/", true, &HeaderMap::new(), false).await.unwrap_or_else(|_| not_found(false));
        assert_eq!(versioned.headers()[header::CACHE_CONTROL], "public, max-age=31536000, immutable");
        let head = statics.serve("/", false, &HeaderMap::new(), true).await.unwrap_or_else(|_| not_found(false));
        assert_eq!(head.status(), 200);
        let length: usize = head.headers()[header::CONTENT_LENGTH].to_str().unwrap_or("0").parse().unwrap_or(0);
        assert!(length > 0);
        assert!(body(head).await.is_empty());
    }

    #[tokio::test]
    async fn missing_hidden_and_vendor_files() {
        let statics = Statics::with_dev(false);
        let check = |path: &'static str| {
            let statics = &statics;
            async move { statics.serve(path, false, &HeaderMap::new(), false).await.map(|r| r.status().as_u16()).unwrap_or(400) }
        };
        assert_eq!(check("/nothing-here.js").await, 404);
        assert_eq!(check("/.git/config").await, 404);
        assert_eq!(check("/vendor/katex/katex.min.js").await, 200);
        assert_eq!(check("/vendor/pdfjs/pdf.min.mjs").await, 200);
        assert_eq!(check("/vendor/transformers/x.js").await, 404);
        assert_eq!(check("/shared/pen-path.js").await, 200);
        assert_eq!(check("/%zz").await, 400);
        let font = statics.serve("/vendor/katex/katex.min.css", false, &headers(&[("accept-encoding", "br")]), false).await;
        assert!(font.is_ok_and(|r| r.headers().contains_key(header::CONTENT_ENCODING)), "css is compressed");
    }

    #[tokio::test]
    async fn dev_mode_reads_from_disk() {
        let statics = Statics::with_dev(true);
        let response = statics.serve("/", false, &HeaderMap::new(), false).await.unwrap_or_else(|_| not_found(false));
        assert_eq!(response.status(), 200);
        assert_eq!(statics.get(Area::Client, "../Cargo.toml").map(|_| ()), None, "no way out of the folder");
    }

    #[test]
    fn small_files_are_not_compressed() {
        let entry = Entry::new(Bytes::from_static(b"tiny"), b"x", "a.js");
        assert!(!entry.compressible);
        let big = Entry::new(Bytes::from(vec![b'a'; 2000]), b"x", "a.js");
        assert!(big.compressible);
        assert!(!Entry::new(Bytes::from(vec![0; 2000]), b"x", "a.woff2").compressible);
    }
}
