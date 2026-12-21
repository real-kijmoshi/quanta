// Quanta server: static files, the board API, live sync over WebSockets, local code
// execution, the optional assistant, and an MCP endpoint over the same store.
import { createServer, STATUS_CODES } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { readFile, stat } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { extname, join, normalize, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { gzip, brotliCompress, constants as zlibConstants } from "node:zlib";
import { promisify } from "node:util";
import { checkRequest, responseHeaders } from "./http-policy.mjs";
import { validateJson } from "./validation.mjs";
import * as store from "./store.mjs";
import { accessFor, invitationAccess, ownerTokenMatches, visibleWorkspace, canBoard, requireBoard, requireFolder, requireOwner } from "./folder-access.mjs";
import { detectRuntimes, runCode } from "./exec.mjs";
import * as ai from "./ai.mjs";
import { hosted, publicUrl, initAuth, handleAuth, currentUser, invitationMembers, accessForUserId } from "./auth.mjs";
import * as connections from "./connections.mjs";
import { createSharing, isWildcard } from "./sharing.mjs";
import { fetchModels } from "./providers.mjs";
import { DEFAULT_PORT, displayHost, invalidPort, nextSteps, parsePort, portTaken, startupError, summaryLines } from "./startup.mjs";

const root = fileURLToPath(new URL("../", import.meta.url)).replace(/[\\/]+$/, "");
const clientRoot = join(root, "client");
const sharedRoot = join(root, "shared");
const port = parsePort(process.env.PORT || DEFAULT_PORT);
const host = process.env.HOST ?? (process.argv.includes("--share") ? "0.0.0.0" : "127.0.0.1");
const remoteRun = process.env.QUANTA_REMOTE_RUN === "1";
const dataPath = resolvePath(process.env.QUANTA_DATA ?? join(root, "data"));
// The port is claimed before the workspace is opened; requests wait for both.
let ready = false;

// Third-party browser libraries are served from node_modules so the app works
// on a LAN with no internet access.
const VENDOR = {
  katex: join(root, "node_modules", "katex", "dist"),
  pdfjs: join(root, "node_modules", "pdfjs-dist", "build"),
  transformers: join(root, "node_modules", "@huggingface", "transformers", "dist"),
  onnx: join(root, "node_modules", "onnxruntime-web", "dist"),
  tesseract: join(root, "node_modules", "tesseract.js", "dist"),
  "tesseract-core": join(root, "node_modules", "tesseract.js-core"),
};

// Sharing can widen or narrow the listening address while the server runs.
let bindHost = host;

function lanUrls() {
  if (!isWildcard(bindHost)) return [];
  const found = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const address of list ?? []) {
      if (address.family === "IPv4" && !address.internal) found.push({ name, ip: address.address });
    }
  }
  // Home Wi-Fi first; VPN, VM, container and link-local adapters last. A friend
  // on the same network cannot open a VPN address (100.64.0.0/10 is Tailscale's).
  const rank = ({ name, ip }) => (/^169\.254\./.test(ip) ? 8 : 0) + (/vbox|virtualbox|vmware|vethernet|wsl|docker|hyper-v|br-|veth/i.test(name) ? 4 : 0)
    + (/tailscale|zerotier|wireguard|vpn|^(tun|tap|utun|wg)\d/i.test(name) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip) ? 5 : 0)
    + (/^192\.168\.56\./.test(ip) ? 3 : 0) + (/^172\./.test(ip) ? 2 : /^10\./.test(ip) ? 1 : 0);
  return found.sort((a, b) => rank(a) - rank(b)).map(({ ip }) => `http://${ip}:${port}`);
}

let runtimes = { javascript: true };
const sharing = createSharing({ port, bindHost: () => bindHost, rebind, lanUrls, disconnectHost });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".webm": "audio/webm",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".py": "text/plain; charset=utf-8",
};

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

// MCP and its Zod schemas are only loaded when an MCP request arrives, so
// ordinary page loads and API calls do not pay their startup cost.
let mcpModulePromise = null;
function loadMcp() {
  mcpModulePromise ??= Promise.all([
    import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
    import("./mcp.mjs"),
  ]).then(([transport, mcp]) => ({
    StreamableHTTPServerTransport: transport.StreamableHTTPServerTransport,
    createMcpServer: mcp.createMcpServer,
  })).catch((error) => {
    mcpModulePromise = null;
    throw error;
  });
  return mcpModulePromise;
}

async function readRaw(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("Payload too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(req, limit = 12 * 1024 * 1024) {
  const raw = await readRaw(req, limit);
  if (!raw.length) return {};
  if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) throw Object.assign(new Error("Content-Type must be application/json"), { status: 415 });
  let body;
  try { body = JSON.parse(raw.toString("utf8")); }
  catch { throw Object.assign(new Error("Malformed JSON body"), { status: 400 }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw Object.assign(new Error("JSON body must be an object"), { status: 400 });
  validateJson(body);
  return body;
}

const isLoopbackAddress = (address) => address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
const isLoopback = (req) => isLoopbackAddress(req.socket.remoteAddress ?? "");

/** Sent from this computer, to a local name: not over the network or a tunnel. */
function isLocalRequest(req) {
  if (!isLoopback(req)) return false;
  try {
    const hostname = new URL(`http://${req.headers.host}`).hostname;
    return ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  } catch { return false; }
}
const isLocalAssistant = (req) => !hosted && isLocalRequest(req);

// Hosted members run the assistant on their own keys; the operator's server keys stay owner-only.
const assistantAllowed = (access) => access.owner || (hosted && Boolean(access.userId));
const assistantContext = (req, access) => ({
  local: isLocalAssistant(req),
  credentials: hosted ? { keys: connections.userCredentials(access.userId), shared: access.owner } : {},
});
function requireAccount(access) {
  if (!hosted || !access.userId) throw Object.assign(new Error("Assistant connections need a signed-in account"), { status: 403 });
}

// ---------------------------------------------------------------- live sync

const clients = new Set();
const presence = new Map();
let liveIndex = null;
const pendingAssets = new Map();

function sendText(client, text) {
  if (client.ws.readyState !== WebSocket.OPEN) return;
  // Drop stalled viewers; reconnect reloads a snapshot instead of queueing forever.
  if (client.ws.bufferedAmount > 1024 * 1024) {
    client.ws.terminate();
    return;
  }
  client.ws.send(text, (error) => { if (error) client.ws.terminate(); });
}

function send(client, payload) {
  sendText(client, JSON.stringify(payload));
}

function broadcast(payload, { boardId, except } = {}) {
  let serialized = null;
  for (const client of clients) {
    let access;
    try { access = accessFor(client.req, liveIndex); }
    catch {
      send(client, { type: "access-revoked" });
      client.ws.close(1008, "Access revoked");
      continue;
    }
    if (boardId && !canBoard(liveIndex, access, boardId)) continue;
    if (payload.type === "workspace") {
      send(client, { type: "workspace", workspace: visibleWorkspace(liveIndex, access) });
      if (client.boardId && !canBoard(liveIndex, access, client.boardId)) {
        send(client, { type: "board-deleted", id: client.boardId });
        client.ws.close(1008, "Access revoked");
      }
      continue;
    }
    if (boardId && client.boardId !== boardId) continue;
    if (except && client.id === except) continue;
    serialized ??= JSON.stringify(payload);
    sendText(client, serialized);
  }
}

// Workshop state is ephemeral and scoped to the current board connection.
function workshopPresence(value, now) {
  if (!value || typeof value.round !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(value.round)) return null;
  const votes = Array.isArray(value.votes) ? [...new Set(value.votes.slice(0, 3)
    .filter(id => typeof id === "string" && id.length <= 100))] : [];
  const until = Number.isSafeInteger(value.until) && value.until > 0 && value.until <= now + 31 * 60000
    ? value.until : null;
  const results = until && Array.isArray(value.results)
    ? value.results.slice(0, 1000).filter(pair => Array.isArray(pair) && pair.length === 2 &&
      typeof pair[0] === "string" && pair[0].length <= 100 && Number.isSafeInteger(pair[1]) && pair[1] > 0)
    : null;
  return { round: value.round, votes, until, results };
}

function presenceFor(boardId, exceptId) {
  const now = Date.now();
  const peers = [];
  for (const [id, peer] of presence) {
    if (now - peer.at > 45000) {
      presence.delete(id);
      continue;
    }
    if (peer.boardId === boardId && id !== exceptId) peers.push({ id, ...peer });
  }
  return peers;
}

store.events.on("board", ({ board, origin }) => {
  broadcast({ type: "board", board }, { boardId: board.id, except: origin });
});
store.events.on("ops", ({ boardId, ops, rev, origin }) => {
  broadcast({ type: "ops", boardId, ops, rev }, { boardId, except: origin });
});
store.events.on("meta", (meta) => broadcast({ type: "meta", ...meta }, { boardId: meta.boardId }));
store.events.on("board-deleted", ({ id }) => broadcast({ type: "board-deleted", id }, { boardId: id }));
store.events.on("workspace", (index) => { liveIndex = index; broadcast({ type: "workspace" }); });

function updatePresence(body, access, id, boardId, guestName) {
  const previous = presence.get(id)?.boardId === boardId ? presence.get(id) : null;
  const peer = {
    boardId,
    name: String(access.owner ? body.name ?? "Someone" : (!access.userId && guestName) || access.name).slice(0, 40),
    color: String(body.color ?? "#5a67eb").slice(0, 24),
    x: Number.isFinite(body.x) ? body.x : previous?.x ?? 0,
    y: Number.isFinite(body.y) ? body.y : previous?.y ?? 0,
    view: body.view && typeof body.view === "object" ? body.view : previous?.view ?? null,
    sel: Array.isArray(body.sel) ? body.sel.slice(0, 200) : previous?.sel ?? [],
    editing: body.editing ?? null,
    workshop: workshopPresence(body.workshop, Date.now()),
    at: Date.now(),
  };
  presence.set(id, peer);
  const ink = body.ink && typeof body.ink === "object" ? body.ink : null;
  broadcast({ type: "presence", peer: { id, ...peer, ink } }, { boardId, except: id });
}

const accessIdentity = (access) => access.userId ? `user:${access.userId}` : access.owner ? "owner" : `invite:${access.invitationId}`;

function openLiveSocket(req, ws, url) {
  req.socket.setNoDelay(true);
  const id = url.searchParams.get("client") || store.uid("c");
  const client = { id, req, ws, boardId: url.searchParams.get("board") || null, identity: accessIdentity(accessFor(req, liveIndex)) };
  // An invited guest says once, when connecting, what to be called. Accounts keep their own name.
  const guestName = url.searchParams.get("as")?.trim().slice(0, 40);
  let alive = true;
  clients.add(client);
  ws.on("error", () => {
    // Protocol errors already started a close handshake. Terminating it here
    // can discard the close frame before the peer receives the reason.
    if (ws.readyState === WebSocket.OPEN) ws.terminate();
  });
  ws.on("pong", () => { alive = true; });
  ws.on("message", (data, binary) => {
    try {
      const access = accessFor(req, liveIndex);
      if (client.boardId) requireBoard(liveIndex, access, client.boardId);
      if (binary) throw new Error("Expected a JSON text message");
      const body = JSON.parse(data.toString());
      validateJson(body);
      if (!body || Array.isArray(body) || body.type !== "presence" || !client.boardId) throw new Error("Expected board presence");
      // The authenticated socket owns its board and identity; ignore client overrides.
      updatePresence(body, access, id, client.boardId, guestName);
    } catch (error) {
      if (error.status === 401 || error.status === 403) {
        send(client, { type: "access-revoked" });
        ws.close(1008, "Access revoked");
      } else ws.close(1008, "Invalid live message");
    }
  });
  const ping = setInterval(() => {
    try {
      const access = accessFor(req, liveIndex);
      if (client.boardId) requireBoard(liveIndex, access, client.boardId);
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
      // Browsers cannot observe protocol ping frames; this feeds their watchdog.
      send(client, { type: "ping" });
    } catch {
      send(client, { type: "access-revoked" });
      ws.close(1008, "Access revoked");
    }
  }, 25000);
  ws.on("close", () => {
    clearInterval(ping);
    clients.delete(client);
    // A closing connection must not erase the presence of its replacement.
    if ([...clients].some((other) => other.id === id)) return;
    const peer = presence.get(id);
    presence.delete(id);
    if (peer) broadcast({ type: "presence-left", id }, { boardId: peer.boardId });
  });
  send(client, { type: "hello", clientId: id, peers: presenceFor(client.boardId, id) });
  send(client, { type: "workspace", workspace: visibleWorkspace(liveIndex, accessFor(req, liveIndex)) });
}

// ------------------------------------------------------------------- routes

async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method ?? "GET";
  const segments = pathname.split("/").filter(Boolean); // ["api", ...]
  const index = await store.listWorkspace();
  if (pathname.startsWith("/api/auth/")) {
    const result = await handleAuth(req, res, url, index, readBody, json);
    if (req.method === "POST") broadcast({ type: "workspace" });
    return result;
  }
  if (hosted && pathname === "/health" && method === "GET" && !currentUser(req)) return json(res, 200, { ok: true });
  if (pathname === "/api/access" && method === "POST") {
    if (hosted) return json(res, 401, { error: "Sign in to accept this invitation" });
    const body = await readBody(req, 2048);
    const secure = req.socket.encrypted || req.headers["x-forwarded-proto"] === "https";
    if (body.owner !== undefined) {
      if (!ownerTokenMatches(body.owner)) return json(res, 403, { error: "This owner link is invalid or has expired" });
      res.setHeader("set-cookie", `quanta_owner=${body.owner}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000${secure ? "; Secure" : ""}`);
      return json(res, 200, { owner: true });
    }
    const access = invitationAccess(index, body.token);
    res.setHeader("set-cookie", `quanta_folder=${body.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000${secure ? "; Secure" : ""}`);
    return json(res, 200, access);
  }
  if (pathname === "/api/access" && method === "DELETE") {
    res.setHeader("set-cookie", [
      "quanta_folder=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
      "quanta_owner=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
    ]);
    return json(res, 200, { ok: true });
  }
  const access = accessFor(req, index);

  if (pathname === "/health" || pathname === "/api/health") {
    // Python runs as a process on this machine, so only this machine (or an
    // explicitly trusted LAN) may use it; everyone else runs Python in-browser.
    const local = !hosted && access.owner && (isLoopback(req) || remoteRun);
    const visible = Object.fromEntries(Object.entries(runtimes).map(([lang, ok]) => [lang, ok && (lang === "javascript" || local)]));
    return json(res, 200, {
      ok: true,
      runtimes: visible,
      ai: assistantAllowed(access) ? ai.status({ local: isLocalAssistant(req), ...assistantContext(req, access).credentials }) : { available: false, providers: [] },
      mcp: "/mcp",
      clients: clients.size,
      lan: lanUrls(),
      shared: isWildcard(bindHost),
      hosted,
      publicUrl: hosted ? publicUrl : null,
      // The owner builds invitation links on localhost; they must use the tunnel address.
      tunnelUrl: !hosted && access.owner ? sharing.tunnelUrl() : null,
    });
  }

  // Who can reach this server. Accounts mode is deployed, not switched from the app.
  if (pathname === "/api/sharing" && !hosted && ["GET", "POST"].includes(method)) {
    requireOwner(access);
    const local = isLocalRequest(req);
    if (method === "POST") {
      // Opening this computer to others: only from this computer, and only from
      // our own page (a cross-site form cannot send this header or content type).
      if (!local) return json(res, 403, { error: "Change sharing from the computer running Quanta." });
      if (req.headers["x-quanta-request"] !== "sharing" || !(req.headers["content-type"] ?? "").startsWith("application/json")) {
        return json(res, 403, { error: "Sharing can only be changed from the Quanta app." });
      }
      await sharing.change(await readBody(req, 1024));
    }
    const status = sharing.status();
    return json(res, method === "POST" && status.busy ? 202 : 200, {
      ...status,
      canControl: local && !status.reason,
      reason: local ? status.reason : "Change sharing from the computer running Quanta.",
    });
  }

  if (pathname === "/api/events" && method === "GET") {
    if (url.searchParams.get("board")) requireBoard(index, access, url.searchParams.get("board"));
    res.setHeader("upgrade", "websocket");
    return json(res, 426, { error: "Use a WebSocket connection for live events" });
  }

  if (pathname === "/api/workspace" && method === "GET") {
    return json(res, 200, visibleWorkspace(index, access));
  }
  if (pathname === "/api/trash" && method === "GET") {
    requireOwner(access);
    return json(res, 200, { boards: await store.deletedBoards() });
  }

  if (pathname === "/api/presence" && method === "POST") {
    const body = await readBody(req, 512 * 1024);
    requireBoard(index, access, body.boardId);
    const id = String(body.clientId ?? "");
    if (!id) return json(res, 400, { error: "clientId required" });
    return json(res, 426, { error: "Send presence through the board WebSocket" });
  }

  if (pathname === "/api/assets" && method === "POST") {
    const type = req.headers["content-type"] ?? "";
    const buffer = await readRaw(req, 40 * 1024 * 1024);
    try {
      const asset = await store.saveAsset(buffer, type);
      if (!access.owner) {
        const key = `${access.userId ?? access.invitationId}:${asset.url}`;
        pendingAssets.set(key, Date.now());
        if (pendingAssets.size > 2000) pendingAssets.delete(pendingAssets.keys().next().value);
      }
      return json(res, 200, asset);
    } catch (error) {
      return json(res, 415, { error: error.message });
    }
  }

  if (pathname === "/api/search" && method === "GET") {
    const ids = new Set(visibleWorkspace(index, access).boards.map((b) => b.id));
    return json(res, 200, { hits: await store.searchBoards(url.searchParams.get("q") ?? "", 40, ids) });
  }

  if (pathname === "/api/folders" && method === "POST") {
    requireOwner(access);
    const body = await readBody(req, 8 * 1024);
    return json(res, 200, await store.createFolder(body.name, body.parentId ?? null));
  }

  if (segments[0] === "api" && segments[1] === "folders" && segments[2]) {
    requireOwner(access);
    const id = segments[2];
    if (segments[3] === "invitations") {
      const folder = index.folders.find((f) => f.id === id);
      if (!folder) return json(res, 404, { error: "Folder not found" });
      if (method === "GET") return json(res, 200, { invitations: hosted ? invitationMembers(folder) : (folder.invitations ?? []).map(({ hash, ...invite }) => invite) });
      if (method === "POST") {
        const body = await readBody(req, 2048);
        if (hosted) {
          const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
          if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { error: "Enter the email address of the person you want to invite" });
          return json(res, 200, await store.createInvitation(id, body.name || email, { email, expiresAt: Date.now() + 7 * 86400000 }));
        }
        return json(res, 200, await store.createInvitation(id, body.name));
      }
      if (method === "DELETE" && segments[4]) {
        await store.revokeInvitation(id, segments[4]);
        return json(res, 200, { ok: true });
      }
      return false;
    }
    if (method === "PATCH") return json(res, 200, (await store.patchFolder(id, await readBody(req, 8 * 1024))) ?? {});
    if (method === "DELETE") {
      await store.deleteFolder(id);
      return json(res, 200, { ok: true });
    }
  }

  if (pathname === "/api/boards" && method === "POST") {
    const body = await readBody(req);
    body.folderId ??= access.owner ? null : access.folderId;
    requireFolder(index, access, body.folderId);
    const board = await store.createBoard({ name: body.name, folderId: body.folderId ?? null, doc: body.doc });
    return json(res, 200, board);
  }

  if (segments[0] === "api" && segments[1] === "boards" && segments[2]) {
    const id = segments[2];
    if (segments[3] === "restore" && method === "POST") {
      requireOwner(access);
      const restored = await store.restoreBoard(id);
      return restored ? json(res, 200, restored) : json(res, 404, { error: "Deleted board not found" });
    }
    requireBoard(index, access, id);
    if (segments[3] === "links" && ["POST", "DELETE"].includes(method)) {
      const { targetId } = await readBody(req, 2048);
      requireBoard(index, access, targetId);
      await store.setBoardLink(id, targetId, method === "POST");
      return json(res, 200, { ok: true });
    }
    if (segments[3] === "markdown" && method === "GET") {
      const doc = await store.getBoard(id);
      if (!doc) return json(res, 404, { error: "Board not found" });
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
      res.end(store.boardToMarkdown(doc));
      return true;
    }
    if (method === "GET") {
      const doc = await store.getBoard(id);
      return doc ? json(res, 200, doc) : json(res, 404, { error: "Board not found" });
    }
    if (segments[3] === "ops" && method === "POST") {
      const body = await readBody(req, 24 * 1024 * 1024);
      const result = await store.applyOps(id, body.ops ?? {}, body.clientId ?? null);
      return result ? json(res, 200, result) : json(res, 404, { error: "Board not found" });
    }
    if (method === "PUT") {
      const body = await readBody(req, 24 * 1024 * 1024);
      const saved = await store.saveBoard(id, body.doc ?? {}, { origin: body.clientId });
      return saved ? json(res, 200, { rev: saved.rev }) : json(res, 404, { error: "Board not found" });
    }
    if (method === "PATCH") {
      const patch = await readBody(req, 16 * 1024);
      if ("folderId" in patch) requireFolder(index, access, patch.folderId);
      const saved = await store.patchBoard(id, patch);
      return saved ? json(res, 200, saved) : json(res, 404, { error: "Board not found" });
    }
    if (method === "DELETE") {
      requireOwner(access);
      await store.deleteBoard(id);
      return json(res, 200, { ok: true });
    }
  }

  if (pathname === "/api/run" && method === "POST") {
    requireOwner(access);
    if (hosted) return json(res, 403, { error: "Hosted code cards run in your browser" });
    if (!isLoopback(req) && !remoteRun) return json(res, 403, { error: "Code execution is limited to this machine" });
    const body = await readBody(req, 1024 * 1024);
    const lang = String(body.lang ?? "");
    if (!runtimes[lang]) return json(res, 400, { error: `${lang || "that language"} is not available here` });
    return json(res, 200, await runCode(lang, body.code ?? ""));
  }

  if (pathname === "/api/ai/providers" && method === "GET") {
    if (!assistantAllowed(access)) return json(res, 200, { available: false, providers: [] });
    if (url.searchParams.has("refresh") && isLocalAssistant(req)) await ai.refreshProviders();
    return json(res, 200, ai.status({ local: isLocalAssistant(req), ...assistantContext(req, access).credentials }));
  }

  if (pathname === "/api/connections" || pathname.startsWith("/api/connections/")) {
    requireAccount(access);
    const [, , kind, id] = segments;
    if (!kind && method === "GET") return json(res, 200, { ...connections.listConnections(access.userId), mcpUrl: `${publicUrl}/mcp` });
    if (kind === "providers" && id && method === "PUT") {
      const body = await readBody(req, 4096);
      if (!connections.BYO_PROVIDERS.includes(id)) return json(res, 400, { error: "Unknown provider" });
      if (typeof body.key !== "string") return json(res, 400, { error: "Paste the full API key" });
      let models;
      try { models = await fetchModels(id, body.key.trim()); }
      catch (error) { return json(res, 400, { error: /\((401|403)\)|authentication|invalid|permission|incorrect/i.test(error.message) ? "That provider rejected this key. Check it and try again." : "Could not reach the provider to check this key. Try again shortly." }); }
      await connections.saveProviderKey(access.userId, id, body.key, models);
      return json(res, 200, connections.listConnections(access.userId));
    }
    if (kind === "providers" && id && method === "DELETE") {
      await connections.removeProviderKey(access.userId, id);
      return json(res, 200, connections.listConnections(access.userId));
    }
    if (kind === "tokens" && !id && method === "POST") {
      const body = await readBody(req, 1024);
      const created = await connections.createToken(access.userId, body.name);
      // The token is shown once; only its hash is stored.
      return json(res, 200, { created, ...connections.listConnections(access.userId), mcpUrl: `${publicUrl}/mcp` });
    }
    if (kind === "tokens" && id && method === "DELETE") {
      await connections.revokeToken(access.userId, id);
      return json(res, 200, connections.listConnections(access.userId));
    }
    return json(res, 404, { error: `No route for ${method} ${pathname}` });
  }

  if (pathname === "/api/ai" && method === "POST") {
    if (!assistantAllowed(access)) throw Object.assign(new Error("Sign in to use the assistant"), { status: 403 });
    // A browser on another origin must never drive a logged-in local CLI.
    if (req.headers.origin && req.headers.origin !== (hosted ? new URL(publicUrl).origin : url.origin)) return json(res, 403, { error: "Assistant requests must come from this app" });
    const body = await readBody(req, 1024 * 1024);
    requireBoard(index, access, body.boardId);
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
    const write = (payload) => { if (!res.destroyed) res.write(`${JSON.stringify(payload)}\n`); };
    try {
      await ai.chat({ tutor: body.tutor === true, boardId: body.boardId, messages: body.messages ?? [], provider: body.provider, model: body.model, ...assistantContext(req, access), signal: controller.signal, write });
    } catch (error) {
      write({ type: "error", error: error.message });
    }
    res.end();
    return true;
  }

  return false;
}

// Only client/ and the explicitly shared runtime are public.
const PRIVATE = /(^|[/\\])\.[^/\\]+/;

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);
const COMPRESSIBLE = /^(?:text\/|application\/(?:json|javascript|wasm|xml)|image\/svg\+xml)/i;
const COMPRESS_MIN_BYTES = 512;
const STATIC_CACHE_LIMIT = 64 * 1024 * 1024;
const staticCache = new Map();
let staticCacheBytes = 0;

function acceptedEncoding(header) {
  if (!header) return null;
  const q = { br: 0, gzip: 0, "*": 0 };
  const seen = new Set();
  for (const part of String(header).split(",")) {
    const [rawName, ...params] = part.trim().toLowerCase().split(";");
    const name = rawName.trim();
    if (!name) continue;
    let quality = 1;
    for (const param of params) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(param);
      if (match) quality = Number(match[1]);
    }
    if (name in q) {
      if (!seen.has(name)) q[name] = quality;
      seen.add(name);
    }
  }
  if ((seen.has("br") ? q.br : q["*"]) > 0) return "br";
  if ((seen.has("gzip") ? q.gzip : q["*"]) > 0) return "gzip";
  return null;
}

function etagMatches(header, etag) {
  if (!header) return false;
  const bare = etag.replace(/^W\//, "");
  return String(header).split(",").some((tag) => {
    const value = tag.trim();
    return value === "*" || value.replace(/^W\//, "") === bare;
  });
}

function rememberStatic(file, entry) {
  const previous = staticCache.get(file);
  if (previous) {
    staticCacheBytes -= previous.raw.length;
    staticCache.delete(file);
  }
  if (entry.raw.length > STATIC_CACHE_LIMIT / 2) return entry;
  staticCache.set(file, entry);
  staticCacheBytes += entry.raw.length;
  while (staticCacheBytes > STATIC_CACHE_LIMIT) {
    const oldest = staticCache.keys().next().value;
    if (oldest === undefined || oldest === file) break;
    const dropped = staticCache.get(oldest);
    staticCache.delete(oldest);
    staticCacheBytes -= dropped?.raw.length ?? 0;
  }
  return entry;
}

async function loadStatic(file, mime) {
  const info = await stat(file);
  if (!info.isFile()) throw new Error("Not a file");
  const cached = staticCache.get(file);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached;
  const raw = await readFile(file);
  const entry = {
    mtimeMs: info.mtimeMs,
    size: info.size,
    raw,
    etag: `"${createHash("sha1").update(raw).digest("base64url")}"`,
    compressible: COMPRESSIBLE.test(mime) && raw.length >= COMPRESS_MIN_BYTES,
    compressed: new Map(),
  };
  return rememberStatic(file, entry);
}

async function encodedBody(entry, encoding) {
  if (!encoding) return entry.raw;
  if (!entry.compressed.has(encoding)) {
    const body = encoding === "br"
      ? await brotliAsync(entry.raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } })
      : await gzipAsync(entry.raw, { level: 6 });
    entry.compressed.set(encoding, body);
  }
  return entry.compressed.get(encoding);
}

async function serveStatic(req, res, url) {
  const requested = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
  const safe = normalize(requested).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
  if (PRIVATE.test(safe)) {
    res.writeHead(404).end("Not Found");
    return;
  }
  let base = clientRoot;
  let rel = safe;
  let immutable = false;
  const [head, sub = "", ...rest] = safe.split(/[/\\]/);
  if (head === "vendor" && VENDOR[sub]) {
    base = VENDOR[sub];
    rel = rest.join(sep);
    // Vendor URLs are stable across upgrades; only explicitly versioned ones
    // (the ?v= query the app appends) are immutable.
  } else if (head === "assets") {
    // Uploaded SVG/PDF documents must never run script with workspace cookies
    // when opened directly. Image embedding still works with a sandboxed origin.
    res.setHeader("content-security-policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
    const index = await store.listWorkspace();
    const access = accessFor(req, index);
    if (!access.owner) {
      const docs = await Promise.all(visibleWorkspace(index, access).boards.map((b) => store.getBoard(b.id)));
      const uploadedAt = pendingAssets.get(`${access.userId ?? access.invitationId}:/assets/${sub}`) ?? 0;
      if (Date.now() - uploadedAt > 3600000 && !docs.some((doc) => JSON.stringify(doc).includes(`/assets/${sub}`))) throw Object.assign(new Error("Asset access denied"), { status: 403 });
    }
    if (!store.assetPath(sub) || rest.length) {
      res.writeHead(404).end("Not Found");
      return;
    }
    base = store.assetsDir;
    rel = sub;
    immutable = false;
  } else if (head === "shared") {
    base = sharedRoot;
    rel = [sub, ...rest].join(sep);
  }
  const file = join(base, rel);
  if (!file.startsWith(base + sep)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  try {
    const mime = MIME[extname(file)] ?? "application/octet-stream";
    const entry = await loadStatic(file, mime);
    const versioned = url.searchParams.has("v");
    const headers = {
      "content-type": mime,
      "cache-control": head === "assets" ? "private, no-store" : immutable || versioned ? "public, max-age=31536000, immutable" : "no-cache",
      etag: entry.etag,
    };
    if (entry.compressible) headers.vary = "accept-encoding";
    if (etagMatches(req.headers["if-none-match"], entry.etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    let body = entry.raw;
    if (entry.compressible) {
      const encoding = acceptedEncoding(req.headers["accept-encoding"]);
      if (encoding) {
        body = await encodedBody(entry, encoding);
        headers["content-encoding"] = encoding;
      }
    }
    headers["content-length"] = String(body.length);
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : body);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not Found");
  }
}

async function handleRequest(req, res) {
  if (!ready) {
    res.writeHead(503, { "content-type": "application/json; charset=utf-8", "retry-after": "1" });
    res.end(JSON.stringify({ error: "Quanta is starting" }));
    return;
  }
  const requestId = randomUUID();
  responseHeaders(res, requestId);
  let url;
  try {
    url = checkRequest(req, { host: bindHost, port });
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      const index = await store.listWorkspace();
      // A personal token (Authorization header, or /mcp/<token> for connectors that cannot
      // send headers) acts as its account and sees only that account's folders.
      const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
      const presented = bearer ?? /^\/mcp\/([^/]+)$/.exec(url.pathname)?.[1];
      let mcpAccess;
      if (presented) {
        const userId = hosted ? connections.userForToken(presented) : null;
        if (!userId) {
          res.setHeader("www-authenticate", "Bearer");
          throw Object.assign(new Error("This MCP connection is invalid or was revoked"), { status: 401 });
        }
        mcpAccess = accessForUserId(userId, index);
      } else if (url.pathname !== "/mcp") {
        throw Object.assign(new Error("Not found"), { status: 404 });
      } else {
        requireOwner(accessFor(req, index));
        mcpAccess = { owner: true };
      }
      if (req.headers.origin) res.setHeader("access-control-allow-origin", req.headers.origin);
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-methods": "POST, GET, DELETE, OPTIONS",
          "access-control-allow-headers": "content-type, mcp-session-id, mcp-protocol-version",
          "access-control-expose-headers": "mcp-session-id",
        });
        res.end();
        return;
      }
      res.setHeader("access-control-expose-headers", "mcp-session-id");
      const { StreamableHTTPServerTransport, createMcpServer } = await loadMcp();
      const server = createMcpServer(mcpAccess);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }

    if (url.pathname.startsWith("/api/") || url.pathname === "/health") {
      const handled = await handleApi(req, res, url);
      if (handled === false) json(res, 404, { error: `No route for ${req.method} ${url.pathname}` });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end("Method Not Allowed");
      return;
    }
    await serveStatic(req, res, url);
  } catch (error) {
    const status = error.status ?? (error instanceof URIError ? 400 : 500);
    if (status >= 500) console.error(JSON.stringify({ requestId, method: req.method, path: url?.pathname, error: error.message }));
    if (!res.headersSent) json(res, status, { error: status >= 500 ? "Internal server error" : error.message, requestId });
    else res.end();
  }
}
// Upgrades bypass the HTTP request handler, so repeat its host/origin and access checks.
const liveSockets = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, perMessageDeflate: false });
async function handleUpgrade(req, socket, head) {
  const onError = () => socket.destroy();
  socket.on("error", onError);
  try {
    if (!ready) throw Object.assign(new Error("Server starting"), { status: 503 });
    const url = checkRequest(req, { host: bindHost, port });
    if (url.pathname !== "/api/events") throw Object.assign(new Error("Not found"), { status: 404 });
    if (shuttingDown) throw Object.assign(new Error("Server shutting down"), { status: 503 });
    const index = await store.listWorkspace();
    const access = accessFor(req, index);
    if (url.searchParams.get("board")) requireBoard(index, access, url.searchParams.get("board"));
    const clientId = url.searchParams.get("client");
    if (clientId?.length > 128) throw Object.assign(new Error("Invalid client identity"), { status: 400 });
    if ([...clients].some((client) => client.id === clientId && client.identity !== accessIdentity(access))) {
      throw Object.assign(new Error("Client identity is already in use"), { status: 409 });
    }
    if (socket.destroyed) return;
    liveSockets.handleUpgrade(req, socket, head, (ws) => {
      openLiveSocket(req, ws, url);
    });
  } catch (error) {
    const status = error.status ?? 400;
    if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Bad Request"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
}

// --------------------------------------------------------------- listening

// Every open connection, including those of a listener that sharing has replaced.
const sockets = new Set();

function createListener() {
  const server = createServer(handleRequest);
  server.on("upgrade", handleUpgrade);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.headersTimeout = 15000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 5000;
  return server;
}
let httpServer = createListener();

/**
 * Listen on another address without restarting. Connections from this computer
 * stay open; going back to this computer only drops everyone else at once.
 */
async function rebind(address) {
  if (address === bindHost || (isWildcard(address) && isWildcard(bindHost)) || shuttingDown) return;
  const previous = bindHost;
  httpServer.close(); // stops accepting; open connections carry on
  httpServer = createListener();
  try { await listen(address); }
  catch (error) {
    httpServer = createListener();
    await listen(previous);
    throw new Error(error.code === "EADDRINUSE" ? `Another program is using port ${port} on this network.` : `Could not change sharing (${error.code}).`);
  }
  bindHost = address;
  if (!isWildcard(address)) {
    for (const socket of sockets) if (!isLoopbackAddress(socket.remoteAddress)) socket.destroy();
  }
}

/** Drop whoever came through an address that is no longer shared. */
function disconnectHost(hostname) {
  for (const client of clients) {
    if (client.req.headers.host?.split(":")[0].toLowerCase() === hostname) client.ws.terminate();
  }
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    sharing.close();
    const closed = new Promise((resolve) => httpServer.close(resolve));
    for (const client of clients) client.ws.close(1001, "Server shutting down");
    const liveClosed = new Promise((resolve) => liveSockets.close(resolve));
    httpServer.closeIdleConnections();
    const deadline = setTimeout(() => {
      for (const ws of liveSockets.clients) ws.terminate();
      for (const socket of sockets) socket.destroy();
    }, 5000);
    deadline.unref();
    await Promise.all([closed, liveClosed]);
    clearTimeout(deadline);
    await store.close();
    process.exit(0);
  } catch (error) { console.error("Shutdown failed:", error); process.exit(1); }
}

function listen(address) {
  return new Promise((done, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, address, () => { httpServer.off("error", reject); done(); });
  });
}

async function start() {
  if (port === null) throw new Error(invalidPort(process.env.PORT));
  // Both checks come first, so a busy port leaves the disk untouched.
  if (await portTaken(port, host)) throw Object.assign(new Error("Port in use"), { code: "EADDRINUSE" });
  await listen(host);

  const index = await store.init();
  liveIndex = index;
  const [, detected] = await Promise.all([
    (async () => {
      await initAuth();
      if (hosted) await connections.initConnections();
    })(),
    detectRuntimes(),
    ai.refreshProviders(),
  ]);
  runtimes = detected;
  ready = true;
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("exit", () => sharing.close());
  if (process.channel) process.on("message", (message) => { if (message === "shutdown") shutdown(); });

  const aiState = ai.status({ local: !hosted });
  const url = hosted ? publicUrl.replace(/\/+$/, "") : `http://${displayHost(host)}:${port}`;
  const tunnelUrl = process.env.QUANTA_TUNNEL_URL;
  const shareUrls = hosted ? [] : tunnelUrl ? [tunnelUrl] : lanUrls();
  const shared = !hosted && (Boolean(tunnelUrl) || host === "0.0.0.0" || host === "::" || shareUrls.length > 0);
  const next = nextSteps({ url, sharing: shared, hosted });
  if (process.stdout.isTTY) next.push("Press Ctrl+C to stop.");
  console.log(summaryLines({
    url, sharing: shared, shareUrls, data: dataPath, boards: index.boards.length, runtimes, next,
    assistant: aiState.available ? `${aiState.provider} / ${aiState.model || "CLI default"}` : "off (open Assistant for provider setup)",
  }).join("\n"));
}

try {
  await start();
} catch (error) {
  console.error(`quanta: ${port === null ? invalidPort(process.env.PORT) : startupError(error, { port, host, data: dataPath })}`);
  // Let the process drain instead of exiting mid-close; the timer is a backstop.
  process.exitCode = 1;
  httpServer.close();
  httpServer.closeAllConnections();
  await store.close().catch(() => {});
  setTimeout(() => process.exit(1), 2000).unref();
}
