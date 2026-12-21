// Network settings for the peer-to-peer edition (docs/P2P_PROTOCOL.md, section 5.6):
// which relay and ICE servers to use, what this network allows, and when it changes.
// Nothing here touches storage: the caller passes its saved setting as `stored`.

export const DEFAULT_ICE_SERVERS = Object.freeze([
  Object.freeze({ urls: "stun:stun.cloudflare.com:3478" }),
  Object.freeze({ urls: "stun:stun.l.google.com:19302" }),
]);

const HOST_NAME = String.raw`(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9._-]+)`;
const STUN_URL = new RegExp(String.raw`^stuns?:${HOST_NAME}(:\d{1,5})?$`, "i");
const TURN_URL = new RegExp(String.raw`^turns?:${HOST_NAME}(:\d{1,5})?(\?transport=(udp|tcp))?$`, "i");

const isLoopback = (host) => host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127(\.\d+){3}$/.test(host);
const param = (location, name) => new URLSearchParams(location?.search ?? "").get(name);
const meta = (document, name) => document?.querySelector?.(`meta[name="${name}"]`)?.content;

/** The URL, normalised, if this page may open a WebSocket to it; otherwise null. */
function usableRelay(value, location) {
  if (typeof value !== "string" || !value.trim()) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  // WebSocket throws on a fragment, so refuse it here rather than at connect time.
  if (!["ws:", "wss:"].includes(url.protocol) || url.href.includes("#")) return null;
  // An https page elsewhere than this machine would have plain ws: blocked as mixed content.
  if (url.protocol === "ws:" && location?.protocol === "https:" && !isLoopback(location.hostname)) return null;
  return url.href;
}

/** The signaling relay: ?signal=, the saved setting, the page's meta tag, this host. A bad value is skipped. */
export function relayUrl({ location = globalThis.location, document = globalThis.document, stored } = {}) {
  for (const value of [param(location, "signal"), stored, meta(document, "quanta-signal")]) {
    const url = usableRelay(value, location);
    if (url) return url;
  }
  if (location?.origin === "https://quanta.kijmoshi.xyz") return "wss://quanta-relay.kijmoshi.xyz/signal";
  return `wss://${location?.host || "localhost"}/signal`;
}

const validPort = (url) => Number(url.match(/:(\d+)(\?|$)/)?.[1] ?? 1) <= 65535;

/** One RTCIceServer that RTCPeerConnection will accept, with only the fields we pass on; else null. */
function iceServer(entry) {
  const urls = [entry?.urls].flat();
  const valid = (url) => typeof url === "string" && (STUN_URL.test(url) || TURN_URL.test(url)) && validPort(url);
  if (!urls.length || !urls.every(valid)) return null;
  const server = { urls: entry.urls };
  if (!urls.some((url) => TURN_URL.test(url))) return server;
  // The constructor throws on TURN without both, which would take the whole connection down.
  const { username, credential } = entry;
  if (typeof username !== "string" || !username || typeof credential !== "string" || !credential) return null;
  return { ...server, username, credential };
}

/** A list of ICE servers from an array or its JSON; null when any part of it is wrong. */
function parseIceList(value) {
  let list = value;
  if (typeof value === "string") {
    try { list = JSON.parse(value); } catch { return null; }
  }
  if (!Array.isArray(list)) return null;
  const servers = list.map(iceServer);
  return servers.includes(null) ? null : servers;
}

function decodeBase64Url(value) {
  if (!value || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

/**
 * ICE servers: ?ice= (base64url JSON), the saved setting, the page's meta tag, the defaults.
 * A bad list is skipped whole. An empty list is a real choice: local network only.
 */
export function iceServers({ location = globalThis.location, document = globalThis.document, stored } = {}) {
  for (const value of [decodeBase64Url(param(location, "ice")), stored, meta(document, "quanta-ice")]) {
    const servers = parseIceList(value);
    if (servers) return servers;
  }
  return DEFAULT_ICE_SERVERS.map((server) => ({ ...server }));
}

// Weakest first. A relay candidate proves a TURN path, which works on nearly any network.
const REACH = ["none", "host", "srflx", "relay"];

const candidateType = (candidate) => candidate.type ?? / typ (\w+)/.exec(candidate.candidate)?.[1];

/**
 * Gathers ICE candidates once and reports the furthest-reaching kind this network produced.
 * No other peer is involved, so it shows what is possible, not that a given pair will connect.
 */
export async function probeConnectivity(servers = iceServers(), { timeoutMs = 5000 } = {}) {
  let kind = "none";
  let connection;
  let timer;
  try {
    connection = new RTCPeerConnection({ iceServers: servers });
    const finished = new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      connection.onicecandidate = ({ candidate }) => {
        if (!candidate) return resolve();
        const type = candidateType(candidate);
        if (REACH.indexOf(type) > REACH.indexOf(kind)) kind = type;
        if (kind === "relay") resolve(); // nothing better can follow
      };
    });
    // Without a channel or a track there is nothing to gather candidates for.
    connection.createDataChannel("probe");
    await connection.setLocalDescription(await connection.createOffer());
    await finished;
  } catch {
    /* no WebRTC, or it refused the servers: report what was found */
  } finally {
    clearTimeout(timer);
    connection?.close();
  }
  return { kind };
}

/**
 * Calls onChange({ reason, online }) when connections may need attention:
 * reason is "online", "offline", "visible" (a sleeping tab woke up) or "change".
 * Several can arrive together, so the handler must be safe to repeat.
 */
export function watchNetwork(onChange) {
  const stops = [];
  const listen = (target, type, reason, when = () => true) => {
    if (!target?.addEventListener) return;
    const handler = () => {
      if (when()) onChange({ reason, online: globalThis.navigator?.onLine !== false });
    };
    target.addEventListener(type, handler);
    stops.push(() => target.removeEventListener(type, handler));
  };
  listen(globalThis.window, "online", "online");
  listen(globalThis.window, "offline", "offline");
  listen(globalThis.document, "visibilitychange", "visible", () => globalThis.document.visibilityState === "visible");
  // Not in every browser; where it is, it catches a switch between Wi-Fi and mobile data.
  listen(globalThis.navigator?.connection, "change", "change");
  return () => stops.splice(0).forEach((stop) => stop());
}
