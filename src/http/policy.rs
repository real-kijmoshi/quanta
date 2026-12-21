//! Who may talk to this server, from where. Port of server/http-policy.mjs.
//!
//! Every HTTP request and every WebSocket upgrade passes through `Policy::check`
//! before anything else looks at it. The allowed names change while the server
//! runs (a tunnel appears, the listener moves to the network), so they live here
//! behind a lock instead of in the environment.
use crate::{config::Config, error::Error, model::RequestInfo};
use http::{HeaderMap, HeaderValue};
use std::{
    collections::HashSet,
    sync::{Mutex, RwLock},
    time::{Duration, Instant},
};

const LOCAL_NAMES: [&str; 3] = ["localhost", "127.0.0.1", "[::1]"];
/// How long the list of this computer's network addresses is reused.
const LAN_CACHE: Duration = Duration::from_secs(5);

pub fn is_wildcard(host: &str) -> bool {
    host == "0.0.0.0" || host == "::"
}

struct Names {
    bind_host: String,
    tunnel_hosts: HashSet<String>,
}

pub struct Policy {
    port: u16,
    /// (origin, host) of the public address in accounts mode.
    public: Option<(String, String)>,
    names: RwLock<Names>,
    lan: Mutex<Option<(Instant, HashSet<String>)>>,
}

/// A Host header, split the way a browser URL would be.
#[derive(Debug, PartialEq, Eq)]
struct HostParts {
    /// Lowercase, IPv6 keeps its brackets.
    hostname: String,
    port: Option<u16>,
}
impl HostParts {
    /// `host[:port]` without the default port, like URL.host.
    fn host(&self) -> String {
        match self.port {
            Some(port) if port != 80 => format!("{}:{port}", self.hostname),
            _ => self.hostname.clone(),
        }
    }
}

/// Strict on purpose: no user info, paths or spaces ever pass for a host name.
fn parse_host(raw: &str) -> Option<HostParts> {
    let text = raw.trim().to_ascii_lowercase();
    let (hostname, rest) = if text.starts_with('[') {
        let end = text.find(']')? + 1;
        let inner = &text[1..end - 1];
        if inner.is_empty() || !inner.chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.') {
            return None;
        }
        (text[..end].to_string(), &text[end..])
    } else {
        let (name, rest) = match text.find(':') {
            Some(at) => (&text[..at], &text[at..]),
            None => (text.as_str(), ""),
        };
        let valid = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'));
        if !valid {
            return None;
        }
        (name.to_string(), rest)
    };
    let port = match rest {
        "" => None,
        // An empty port after the colon is legal in a URL and means the default.
        ":" => None,
        _ => {
            let digits = rest.strip_prefix(':')?;
            if digits.len() > 5 || !digits.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            Some(digits.parse::<u16>().ok()?)
        }
    };
    Some(HostParts { hostname, port })
}

impl Policy {
    /// Seeded from the configuration: the bind address, QUANTA_ALLOWED_HOSTS and
    /// the host of a tunnel somebody else set up.
    pub fn new(config: &Config) -> Self {
        let mut tunnel_hosts: HashSet<String> = config.allowed_hosts.iter().map(|h| h.to_lowercase()).collect();
        if let Some(host) = config.tunnel_url.as_deref().and_then(|url| url::Url::parse(url).ok()).and_then(|url| url.host_str().map(str::to_lowercase)) {
            tunnel_hosts.insert(host);
        }
        let public = config.hosted.then(|| url::Url::parse(&config.public_url).ok()).flatten().and_then(|url| {
            let host = url.host_str()?.to_lowercase();
            let host = match url.port() { Some(port) => format!("{host}:{port}"), None => host };
            let origin = url.origin().ascii_serialization();
            Some((origin, host))
        });
        Self {
            port: config.port,
            public,
            names: RwLock::new(Names { bind_host: config.host.clone(), tunnel_hosts }),
            lan: Mutex::new(None),
        }
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn bind_host(&self) -> String {
        self.names.read().map(|n| n.bind_host.clone()).unwrap_or_default()
    }
    pub fn set_bind_host(&self, host: &str) {
        if let Ok(mut names) = self.names.write() {
            names.bind_host = host.to_string();
        }
    }

    /// A public name (a tunnel) that may now reach this server.
    pub fn allow_host(&self, hostname: &str) {
        if let Ok(mut names) = self.names.write() {
            names.tunnel_hosts.insert(hostname.to_lowercase());
        }
    }
    pub fn forget_host(&self, hostname: &str) {
        if let Ok(mut names) = self.names.write() {
            names.tunnel_hosts.remove(&hostname.to_lowercase());
        }
    }
    pub fn host_allowed(&self, hostname: &str) -> bool {
        self.names.read().is_ok_and(|n| n.tunnel_hosts.contains(&hostname.to_lowercase()))
    }
    pub fn tunnel_hosts(&self) -> Vec<String> {
        let mut hosts: Vec<String> = self.names.read().map(|n| n.tunnel_hosts.iter().cloned().collect()).unwrap_or_default();
        hosts.sort();
        hosts
    }

    /// This computer's own network addresses, used while listening on every interface.
    fn lan_names(&self) -> HashSet<String> {
        let Ok(mut cache) = self.lan.lock() else { return HashSet::new() };
        if let Some((at, names)) = cache.as_ref()
            && at.elapsed() < LAN_CACHE {
                return names.clone();
            }
        let names: HashSet<String> = if_addrs::get_if_addrs()
            .unwrap_or_default()
            .into_iter()
            .map(|interface| match interface.ip() {
                std::net::IpAddr::V6(ip) => format!("[{ip}]"),
                ip => ip.to_string(),
            })
            .collect();
        *cache = Some((Instant::now(), names.clone()));
        names
    }

    fn local_name_allowed(&self, hostname: &str, bind_host: &str) -> bool {
        if LOCAL_NAMES.contains(&hostname) {
            return true;
        }
        let bind = bind_host.to_ascii_lowercase();
        let bracketed = if bind.contains(':') && !bind.starts_with('[') { format!("[{bind}]") } else { bind.clone() };
        if hostname == bind || hostname == bracketed {
            return true;
        }
        is_wildcard(&bind) && self.lan_names().contains(hostname)
    }

    /// 400 for a malformed Host, 403 for a name or origin that is not ours.
    pub fn check(&self, info: &RequestInfo) -> Result<(), Error> {
        let parts = parse_host(&info.host).ok_or_else(|| Error::bad("Invalid request URL or Host"))?;
        let (bind_host, via_tunnel) = {
            let names = self.names.read().map_err(|_| Error::internal("policy lock poisoned"))?;
            (names.bind_host.clone(), names.tunnel_hosts.contains(&parts.hostname))
        };
        let host = parts.host();
        let via_public = self.public.as_ref().is_some_and(|(_, public_host)| *public_host == host);
        // Tunnel and public names arrive on the public HTTPS port, not ours.
        // A tunnel may pass on any Host a visitor sends, so behind one only its own name counts.
        if info.public && !via_tunnel {
            return Err(Error::forbidden("Host is not allowed"));
        }
        if !via_public && !via_tunnel
            && (!self.local_name_allowed(&parts.hostname, &bind_host) || parts.port.unwrap_or(80) != self.port)
        {
            return Err(Error::forbidden("Host is not allowed"));
        }
        if let Some(origin) = info.origin.as_deref() {
            let origin = origin.trim().to_ascii_lowercase();
            let accepted = if via_public {
                self.public.as_ref().is_some_and(|(public, _)| *public == origin)
            } else if via_tunnel {
                origin == format!("http://{host}") || origin == format!("https://{host}")
            } else {
                origin == format!("http://{host}")
            };
            if !accepted {
                return Err(Error::forbidden("Requests must come from this application"));
            }
        }
        // Links and bookmarks may navigate into the app. Cross-site subrequests and
        // API navigation stay blocked; a top-level public page does not grant API access.
        let navigation = info.method == "GET"
            && info.sec_fetch_mode.as_deref() == Some("navigate")
            && info.sec_fetch_dest.as_deref() == Some("document")
            && !is_service_path(&info.path);
        if info.sec_fetch_site.as_deref() == Some("cross-site") && !navigation {
            return Err(Error::forbidden("Cross-site requests are not allowed"));
        }
        Ok(())
    }
}

/// /api, /mcp and /health, exactly or with a path below.
fn is_service_path(path: &str) -> bool {
    ["/api", "/mcp", "/health"].iter().any(|prefix| path.strip_prefix(prefix).is_some_and(|rest| rest.is_empty() || rest.starts_with('/')))
}

/// Headers every response carries.
pub fn security_headers(headers: &mut HeaderMap, request_id: &str) {
    let mut set = |name: &'static str, value: &str| {
        if let Ok(value) = HeaderValue::from_str(value) {
            headers.insert(name, value);
        }
    };
    set("x-request-id", request_id);
    set("x-content-type-options", "nosniff");
    set("referrer-policy", "same-origin");
    set("x-frame-options", "DENY");
    set("permissions-policy", "camera=(), microphone=(self), geolocation=()");
    // A route's own policy is stricter (uploaded files are sandboxed): never replace it.
    headers.entry("content-security-policy").or_insert(HeaderValue::from_static("frame-ancestors 'none'; base-uri 'self'; object-src 'none'"));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr};

    fn config() -> Config {
        let mut config = Config::from_env().unwrap_or_else(|_| panic!("environment"));
        config.port = 4173;
        config.host = "127.0.0.1".into();
        config.hosted = false;
        config.allowed_hosts = vec!["tunnel.test".into()];
        config.tunnel_url = None;
        config.public_url = String::new();
        config
    }
    fn info(host: &str) -> RequestInfo {
        RequestInfo { method: "GET".into(), path: "/api/workspace".into(), host: host.into(), remote: Some(IpAddr::V4(Ipv4Addr::LOCALHOST)), ..RequestInfo::default() }
    }
    fn status(policy: &Policy, info: &RequestInfo) -> u16 {
        policy.check(info).map_or_else(|e| e.status, |_| 200)
    }

    #[test]
    fn local_names_need_the_right_port() {
        let policy = Policy::new(&config());
        for host in ["localhost:4173", "127.0.0.1:4173", "[::1]:4173", "LOCALHOST:4173"] {
            assert_eq!(status(&policy, &info(host)), 200, "{host}");
        }
        for host in ["localhost", "localhost:4174", "127.0.0.1:80", "evil.test:4173", "192.168.1.9:4173"] {
            assert_eq!(status(&policy, &info(host)), 403, "{host}");
        }
    }

    #[test]
    fn a_visitor_through_a_tunnel_cannot_pretend_to_be_this_computer() {
        let policy = Policy::new(&config());
        for host in ["localhost:4173", "127.0.0.1:4173", "[::1]:4173", "later.test"] {
            let mut request = info(host);
            request.public = true;
            assert_eq!(status(&policy, &request), 403, "{host}");
            assert!(!request.is_local() && !request.is_loopback(), "{host}");
        }
        let mut request = info("tunnel.test");
        request.public = true;
        assert_eq!(status(&policy, &request), 200);
    }

    #[test]
    fn a_forwarding_program_on_this_computer_is_not_the_owner() {
        let mut request = info("localhost:4173");
        assert!(request.is_local());
        request.proxied = true;
        assert!(!request.is_local() && !request.is_loopback());
    }

    #[test]
    fn rate_limits_count_the_visitor_behind_a_near_proxy_only() {
        let visitor = IpAddr::from([203, 0, 113, 9]);
        let mut request = info("localhost:4173");
        request.forwarded_for = Some(visitor);
        assert_eq!(request.visitor(), Some(visitor));
        request.remote = Some(IpAddr::from([198, 51, 100, 1]));
        assert_eq!(request.visitor(), request.remote, "a stranger cannot name somebody else");
    }

    #[test]
    fn malformed_hosts_are_400() {
        let policy = Policy::new(&config());
        for host in ["", "user@localhost:4173", "local host", "localhost:99999", "localhost:abc", "[::1", "a/b", "localhost:4173/x", "[]:4173"] {
            assert_eq!(status(&policy, &info(host)), 400, "{host:?}");
        }
    }

    #[test]
    fn tunnel_hosts_change_at_runtime() {
        let policy = Policy::new(&config());
        assert_eq!(status(&policy, &info("tunnel.test")), 200, "seeded from the configuration");
        assert_eq!(status(&policy, &info("later.test")), 403);
        policy.allow_host("Later.Test");
        assert_eq!(status(&policy, &info("later.test")), 200);
        assert_eq!(status(&policy, &info("later.test:4173")), 200);
        policy.forget_host("later.test");
        assert_eq!(status(&policy, &info("later.test")), 403);
        assert_eq!(policy.tunnel_hosts(), vec!["tunnel.test".to_string()]);
    }

    #[test]
    fn tunnel_url_from_config_is_allowed() {
        let mut config = config();
        config.allowed_hosts.clear();
        config.tunnel_url = Some("https://quick-name.trycloudflare.com".into());
        let policy = Policy::new(&config);
        assert_eq!(status(&policy, &info("quick-name.trycloudflare.com")), 200);
    }

    #[test]
    fn origin_must_match_the_host() {
        let policy = Policy::new(&config());
        let with = |host: &str, origin: &str| RequestInfo { origin: Some(origin.into()), ..info(host) };
        assert_eq!(status(&policy, &with("127.0.0.1:4173", "http://127.0.0.1:4173")), 200);
        assert_eq!(status(&policy, &with("127.0.0.1:4173", "http://localhost:4173")), 403, "another local name is another origin");
        assert_eq!(status(&policy, &with("127.0.0.1:4173", "https://evil.test")), 403);
        assert_eq!(status(&policy, &with("127.0.0.1:4173", "null")), 403);
        // A tunnel is reached over HTTPS from the outside.
        assert_eq!(status(&policy, &with("tunnel.test", "https://tunnel.test")), 200);
        assert_eq!(status(&policy, &with("tunnel.test", "http://tunnel.test")), 200);
        assert_eq!(status(&policy, &with("tunnel.test", "https://evil.test")), 403);
    }

    #[test]
    fn cross_site_only_for_page_navigation() {
        let policy = Policy::new(&config());
        let site = |path: &str, method: &str, mode: &str, dest: &str| RequestInfo {
            method: method.into(),
            path: path.into(),
            sec_fetch_site: Some("cross-site".into()),
            sec_fetch_mode: Some(mode.into()),
            sec_fetch_dest: Some(dest.into()),
            ..info("127.0.0.1:4173")
        };
        assert_eq!(status(&policy, &site("/", "GET", "navigate", "document")), 200, "a link into the app");
        assert_eq!(status(&policy, &site("/", "GET", "cors", "empty")), 403);
        assert_eq!(status(&policy, &site("/", "POST", "navigate", "document")), 403);
        for path in ["/api/workspace", "/api", "/mcp", "/mcp/token", "/health"] {
            assert_eq!(status(&policy, &site(path, "GET", "navigate", "document")), 403, "{path}");
        }
        assert_eq!(status(&policy, &site("/apiary", "GET", "navigate", "document")), 200);
        let same = RequestInfo { sec_fetch_site: Some("same-origin".into()), ..info("127.0.0.1:4173") };
        assert_eq!(status(&policy, &same), 200);
    }

    #[test]
    fn hosted_public_address_has_its_own_origin() {
        let mut config = config();
        config.hosted = true;
        config.public_url = "https://quanta.test".into();
        let policy = Policy::new(&config);
        let with = |origin: &str| RequestInfo { origin: Some(origin.into()), ..info("quanta.test") };
        assert_eq!(status(&policy, &with("https://quanta.test")), 200);
        assert_eq!(status(&policy, &with("https://evil.test")), 403);
        assert_eq!(status(&policy, &with("http://quanta.test")), 403, "only the public origin");
        assert_eq!(status(&policy, &info("other.test")), 403);
    }

    #[test]
    fn wildcard_bind_allows_this_computers_addresses() {
        let policy = Policy::new(&config());
        let own = if_addrs::get_if_addrs().unwrap_or_default().into_iter().find_map(|i| match i.ip() {
            IpAddr::V4(ip) if !ip.is_loopback() => Some(ip.to_string()),
            _ => None,
        });
        let Some(own) = own else { return };
        let host = format!("{own}:4173");
        assert_eq!(status(&policy, &info(&host)), 403, "not while listening on this computer only");
        policy.set_bind_host("0.0.0.0");
        assert_eq!(status(&policy, &info(&host)), 200);
        assert_eq!(status(&policy, &info("evil.test:4173")), 403);
        policy.set_bind_host("127.0.0.1");
        std::thread::sleep(LAN_CACHE.min(Duration::from_millis(1)));
        assert_eq!(status(&policy, &info(&host)), 403, "the answer follows the bind address, not the cache");
    }

    #[test]
    fn host_parsing() {
        assert_eq!(parse_host("Example.COM:8080"), Some(HostParts { hostname: "example.com".into(), port: Some(8080) }));
        assert_eq!(parse_host("[::1]:4173").map(|p| p.hostname), Some("[::1]".into()));
        assert_eq!(parse_host("a.test:").map(|p| p.port), Some(None));
        assert_eq!(parse_host("a.test:80").map(|p| p.host()), Some("a.test".into()));
        assert_eq!(parse_host("a.test:81").map(|p| p.host()), Some("a.test:81".into()));
    }

    #[test]
    fn response_headers_are_set() {
        let mut headers = HeaderMap::new();
        security_headers(&mut headers, "abc");
        assert_eq!(headers["x-request-id"], "abc");
        assert_eq!(headers["x-frame-options"], "DENY");
        assert!(headers["content-security-policy"].to_str().is_ok_and(|v| v.contains("frame-ancestors 'none'")));
    }
}
