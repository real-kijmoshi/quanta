// Share dialog, QR encoder, joining screens and read-only label.
// Run with: node tests/share-ui-test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setMaxListeners } from "node:events";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// ------------------------------------------------------------------ tiny DOM

class Node {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.attrs = {};
    this.dataset = {};
    this.listeners = new Map();
    this.parentElement = null;
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = "";
    this.className = "";
    this.text = "";
    this._html = "";
    this.selected = false;
    this.open = false;
    this.style = { setProperty() {} };
    const classes = () => this.className.split(/\s+/).filter(Boolean);
    this.classList = {
      add: (name) => { this.className = [...new Set([...classes(), name])].join(" "); },
      remove: (name) => { this.className = classes().filter((item) => item !== name).join(" "); },
      contains: (name) => classes().includes(name),
      toggle: (name, on) => this.classList[(on ?? !classes().includes(name)) ? "add" : "remove"](name),
    };
  }
  get id() { return this.attrs.id ?? ""; }
  set id(value) { this.attrs.id = String(value); }
  get type() { return this.attrs.type ?? ""; }
  get tabIndex() { return "tabindex" in this.attrs ? Number(this.attrs.tabindex) : 0; }
  get isConnected() { return this === this.ownerDocument.body || Boolean(this.parentElement?.isConnected); }
  get textContent() {
    if (this.children.length) return this.children.map((child) => child.textContent).join("");
    return this.text;
  }
  set textContent(value) {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.text = String(value);
    this._html = "";
  }
  get innerHTML() { return this._html; }
  set innerHTML(value) {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.text = "";
    this._html = String(value);
  }
  setAttribute(key, value) {
    const text = String(value);
    this.attrs[key] = text;
    if (key === "class") this.className = text;
    else if (key === "value") this.value = text;
    else if (key === "hidden") this.hidden = true;
    else if (key === "disabled") this.disabled = true;
    else if (key === "checked") this.checked = true;
  }
  getAttribute(key) {
    if (key === "class") return this.className || null;
    if (key === "id") return this.id || null;
    return key in this.attrs ? this.attrs[key] : null;
  }
  removeAttribute(key) {
    delete this.attrs[key];
    if (key === "hidden") this.hidden = false;
    if (key === "disabled") this.disabled = false;
    if (key === "checked") this.checked = false;
  }
  append(...items) {
    for (const item of items) {
      if (item == null) continue;
      const child = typeof item === "string" ? Object.assign(new Node("#text", this.ownerDocument), { text: item }) : item;
      child.remove?.();
      child.parentElement = this;
      this.children.push(child);
    }
  }
  replaceChildren(...items) {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.text = "";
    this._html = "";
    this.append(...items);
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    this.parentElement = null;
  }
  matches(selector) {
    return selector.split(",").map((part) => part.trim()).filter(Boolean).some((part) => matchChain(this, part));
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.tagName !== "#TEXT" && child.matches?.(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  contains(node) {
    for (let child = node; child; child = child.parentElement) if (child === this) return true;
    return false;
  }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) if (node.matches?.(selector)) return node;
    return null;
  }
  addEventListener(type, handler) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]); }
  dispatchEvent(event) { this.dispatch(event.type, event); return true; }
  dispatch(type, extra = {}) {
    const event = {
      type,
      target: this,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      ...extra,
    };
    for (const handler of this.listeners.get(type) ?? []) handler.call(this, event);
    return event;
  }
  focus() { this.ownerDocument.activeElement = this; }
  select() { this.selected = true; }
  click() { this.dispatch("click"); }
  showModal() { this.open = true; }
  close() { if (!this.open) return; this.open = false; this.dispatch("close"); }
}

function hasBooleanAttr(node, name) {
  if (name === "open") return Boolean(node.open);
  if (name === "hidden") return Boolean(node.hidden);
  if (name === "disabled") return Boolean(node.disabled);
  if (name === "checked") return Boolean(node.checked);
  return name in node.attrs;
}

function matchSimple(node, part) {
  if (!node || node.tagName === "#TEXT") return false;
  const tag = /^([a-zA-Z0-9-]+|\*)?/.exec(part)?.[1] ?? "";
  if (tag && tag !== "*" && node.tagName !== tag.toUpperCase()) return false;
  let rest = part.slice(tag.length);
  while (rest) {
    let match;
    if ((match = /^#([\w-]+)/.exec(rest))) {
      if (node.id !== match[1]) return false;
      rest = rest.slice(match[0].length);
    } else if ((match = /^\.([\w-]+)/.exec(rest))) {
      if (!node.classList.contains(match[1])) return false;
      rest = rest.slice(match[0].length);
    } else if ((match = /^\[([^\]]+)\]/.exec(rest))) {
      const body = match[1];
      const parsed = /^([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?$/.exec(body);
      if (!parsed) return false;
      const [, name, doubleQuoted, singleQuoted, bare] = parsed;
      const expected = doubleQuoted ?? singleQuoted ?? bare;
      if (expected === undefined) {
        if (!hasBooleanAttr(node, name)) return false;
      } else {
        const actual = name === "class" ? node.className : name === "id" ? node.id : name in node.attrs ? node.attrs[name] : "";
        if (String(actual) !== expected) return false;
      }
      rest = rest.slice(match[0].length);
    } else return false;
  }
  return true;
}

function splitSelector(selector) {
  const parts = [];
  let current = "";
  let depth = 0;
  let quote = null;
  for (const char of selector.trim()) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === "[") {
      depth += 1;
      current += char;
    } else if (char === "]") {
      depth -= 1;
      current += char;
    } else if (/\s/.test(char) && depth === 0) {
      if (current) parts.push(current);
      current = "";
    } else current += char;
  }
  if (current) parts.push(current);
  return parts;
}

function matchChain(node, selector) {
  const parts = splitSelector(selector);
  if (!matchSimple(node, parts[parts.length - 1])) return false;
  let current = node.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (current && !matchSimple(current, parts[i])) current = current.parentElement;
    if (!current) return false;
    current = current.parentElement;
  }
  return true;
}

class Document {
  constructor() {
    this.body = new Node("body", this);
    this.documentElement = new Node("html", this);
    this.activeElement = this.body;
    this.execResult = false;
  }
  createElement(tag) { return new Node(tag, this); }
  querySelector(selector) { return this.body.querySelector(selector); }
  querySelectorAll(selector) { return this.body.querySelectorAll(selector); }
  execCommand() { return this.execResult; }
}

// -------------------------------------------------------------- test harness

const core = await import("../packages/client/src/core.js");
try { setMaxListeners(200, core.bus); } catch { core.bus.setMaxListeners?.(200); }
const dialogs = await import("../packages/client/src/dialog.js");
const { encodeQR, qrSvg } = await import("../packages/client/src/qr.js");

const source = (name) => readFileSync(new URL(`../packages/client/src/${name}`, import.meta.url), "utf8")
  .replace(/^import .*;\r?\n/gm, "")
  .replace(/^export /gm, "");

function installGlobals(doc, storage, navigatorValue) {
  globalThis.document = doc;
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: navigatorValue });
}

function resetCore() {
  core.app.me = null;
  core.app.peers.clear();
  core.app.online = true;
  core.app.following = null;
  core.app.selection.clear();
}

const settle = async (count = 10) => {
  for (let i = 0; i < count; i++) await new Promise(setImmediate);
};

async function until(predicate, message, limit = 800) {
  for (let i = 0; i < limit; i++) {
    if (predicate()) return;
    await new Promise(setImmediate);
  }
  throw new Error(message ?? "Timed out");
}

const buttons = (root, text) => root.querySelectorAll("button").filter((node) => node.textContent.trim() === text);
const button = (root, text) => buttons(root, text)[0];
const click = (node) => {
  assert.ok(node, "expected a control to click");
  node.dispatch("click");
};
const press = (node, key, shiftKey = false) => node.dispatch("keydown", { key, shiftKey });

function makeLocalServer({ mode = "local", lanError = null, threshold = null } = {}) {
  const state = {
    mode,
    busy: null,
    phase: null,
    error: null,
    reason: null,
    canControl: true,
    canRemember: true,
    remembered: false,
    tunnelUrl: "https://fake.trycloudflare.com",
    lanUrl: "http://192.168.1.20:4173",
    lanError,
    lists: new Map(),
    callLog: [],
    posts: [],
    deletes: [],
    nextId: 0,
    health: null,
  };
  const status = () => ({
    mode: state.mode,
    busy: state.busy,
    phase: state.phase,
    error: state.error,
    reason: state.reason,
    canControl: state.canControl,
    canRemember: state.canRemember,
    remembered: state.remembered,
    url: state.mode === "tunnel" ? state.tunnelUrl : state.mode === "lan" ? state.lanUrl : null,
  });
  const makeInvite = (key, body, hosted) => {
    state.nextId += 1;
    const stored = {
      id: `inv-${state.nextId}`,
      name: body.name || (hosted ? body.email : "Guest"),
      role: body.role || "edit",
      createdAt: Date.now(),
      ...(hosted ? { email: body.email } : {}),
    };
    if (!state.lists.has(key)) state.lists.set(key, []);
    state.lists.get(key).push(stored);
    return { ...stored, token: `token-${state.nextId}` };
  };
  const api = async (path, options = {}) => {
    const method = options.method ?? "GET";
    state.callLog.push({ path, method, options });
    if (path === "/api/sharing") {
      if (method === "POST") {
        assert.equal(options.headers?.["x-quanta-request"], "sharing", "sharing changes carry the app header");
        assert.equal(options.headers?.["content-type"], "application/json");
        const body = options.body ?? {};
        state.posts.push({ ...body });
        if (body.mode === "tunnel") {
          state.busy = "tunnel";
          state.phase = "Preparing the link";
          state.error = null;
          return status();
        }
        if (body.mode === "local") {
          state.mode = "local";
          state.busy = null;
          state.phase = null;
          state.error = null;
          return status();
        }
        if (body.mode === "lan") {
          if (state.lanError) {
            state.mode = "local";
            state.busy = null;
            state.phase = null;
            state.error = state.lanError;
            return status();
          }
          state.mode = "lan";
          state.busy = null;
          state.phase = null;
          state.error = null;
          return status();
        }
        throw new Error(`unexpected mode ${body.mode}`);
      }
      return status();
    }
    let match;
    if ((match = /^\/api\/boards\/([^/]+)\/invitations(?:\/([^/]+))?$/.exec(path))) {
      const key = `/api/boards/${decodeURIComponent(match[1])}/invitations`;
      if (method === "GET") return { invitations: (state.lists.get(key) ?? []).map(({ token, ...rest }) => rest) };
      if (method === "POST") return makeInvite(key, options.body ?? {}, false);
      if (method === "DELETE") {
        state.deletes.push(path);
        state.lists.set(key, (state.lists.get(key) ?? []).filter((invite) => invite.id !== decodeURIComponent(match[2])));
        return { ok: true };
      }
    }
    if ((match = /^\/api\/folders\/([^/]+)\/invitations(?:\/([^/]+))?$/.exec(path))) {
      const key = `/api/folders/${decodeURIComponent(match[1])}/invitations`;
      if (method === "GET") return { invitations: (state.lists.get(key) ?? []).map(({ token, ...rest }) => rest) };
      if (method === "POST") return makeInvite(key, options.body ?? {}, true);
      if (method === "DELETE") {
        state.deletes.push(path);
        state.lists.set(key, (state.lists.get(key) ?? []).filter((invite) => invite.id !== decodeURIComponent(match[2])));
        return { ok: true };
      }
    }
    throw new Error(`unexpected api call ${method} ${path}`);
  };
  const fetch = async (url) => {
    if (url !== "/health") throw new Error(`unexpected fetch ${url}`);
    const info = state.health ?? {
      shared: state.mode === "lan" || state.mode === "tunnel",
      lan: state.mode === "lan" ? [state.lanUrl] : [],
      tunnelUrl: state.mode === "tunnel" ? state.tunnelUrl : null,
      publicUrl: null,
    };
    return { ok: true, json: async () => info };
  };
  return {
    api, fetch, status, state,
    setPhase(phase) { state.phase = phase; },
    finishTunnel({ error = null } = {}) {
      state.busy = null;
      state.phase = null;
      if (error) {
        state.mode = "local";
        state.error = error;
      } else {
        state.mode = "tunnel";
        state.error = null;
      }
    },
    seed(key, invite) {
      if (!state.lists.has(key)) state.lists.set(key, []);
      state.lists.get(key).push(invite);
    },
  };
}

function makeShareContext({
  server,
  hostname = "localhost",
  origin = hostname === "localhost" ? "http://localhost:5000" : `http://${hostname}:4173`,
  state: overrides = {},
  account = { enabled: false, user: null, publicUrl: null },
  navigator: navigatorValue = { platform: "Win32", clipboard: { writeText: async () => { throw new Error("blocked"); } } },
  execResult = false,
  createFolder = async () => { throw new Error("createFolder should not be called"); },
  moveBoard = async () => { throw new Error("moveBoard should not be called"); },
  demo = false,
  extra = {},
} = {}) {
  const doc = new Document();
  doc.execResult = execResult;
  const storage = new Map();
  installGlobals(doc, storage, navigatorValue);
  resetCore();
  const state = {
    serverless: false,
    status: "saved",
    board: { id: "b1", name: "Mechanics", folderId: "p" },
    workspace: {
      access: { owner: true },
      folders: [{ id: "p", name: "Physics", parentId: null }],
      boards: [{ id: "b1", name: "Mechanics", folderId: "p" }],
    },
    ...overrides,
  };
  if (overrides.workspace) state.workspace = overrides.workspace;
  if (overrides.board) state.board = overrides.board;
  const fake = server ?? makeLocalServer();
  const context = vm.createContext({
    ...core, ...dialogs, qrSvg,
    document: doc,
    state,
    account,
    demo,
    api: fake.api,
    fetch: fake.fetch,
    createFolder,
    moveBoard,
    navigator: navigatorValue,
    location: { hostname, origin, pathname: "/", href: `${origin}/` },
    URL,
    URLSearchParams,
    TextEncoder,
    setTimeout: (fn) => setImmediate(fn),
    clearTimeout,
    console,
    ...extra,
  });
  vm.runInContext(source("share.js"), context, { filename: "share.js" });
  return { context, doc, state, storage, server: fake, openShare: async (options) => { const box = await context.openShare(options); await settle(); return box; } };
}

function makeScreensContext({ hostname = "localhost", state: stateOverrides = {}, api, extra = {} } = {}) {
  const doc = new Document();
  doc.execResult = false;
  const storage = new Map();
  const location = {
    hostname,
    origin: `http://${hostname}:5000`,
    pathname: "/",
    href: `http://${hostname}:5000/?board=b1`,
    reloads: 0,
    reload() { this.reloads += 1; },
  };
  installGlobals(doc, storage, { platform: "Win32", clipboard: { writeText: async () => { throw new Error("blocked"); } } });
  resetCore();
  const state = {
    serverless: false,
    status: "saved",
    board: { id: "b1", name: "Mechanics", folderId: null },
    workspace: { access: { owner: true, readOnly: false }, folders: [], boards: [] },
    ...stateOverrides,
  };
  if (stateOverrides.workspace) state.workspace = stateOverrides.workspace;
  const context = vm.createContext({
    ...core, ...dialogs,
    document: doc,
    state,
    location,
    api: api ?? (async () => ({ ok: true })),
    loadWorkspace: async () => {},
    openBoard: async () => ({}),
    restoreView() {},
    URL,
    URLSearchParams,
    TextEncoder,
    setTimeout: (fn) => setImmediate(fn),
    clearTimeout,
    console,
    ...extra,
  });
  vm.runInContext(source("screens.js"), context, { filename: "screens.js" });
  return { context, doc, state, storage, location };
}

// ---------------------------------------------------------------- QR encoder

{
  const rows = (matrix) => matrix.map((row) => row.map((value) => (value ? 1 : 0)).join(""));
  const digest = (matrix) => createHash("sha256").update(rows(matrix).join("\n")).digest("hex");
  const knownV1 = [
    "111111101010001111111", "100000101010001000001", "101110101111101011101",
    "101110100000101011101", "101110101010101011101", "100000100101101000001",
    "111111101010101111111", "000000000111100000000", "100111111100110010111",
    "111101010110101011110", "110000101010011010111", "110111010001000000110",
    "111001110100001001011", "000000001011100000101", "111111101100111111100",
    "100000101111110111100", "101110101111101101011", "101110101101100000000",
    "101110100100001011011", "100000100110011001111", "111111101111000011000",
  ];
  const knownV2 = [
    "1111111010100111001111111", "1000001000000001001000001", "1011101010010100001011101",
    "1011101001011001001011101", "1011101001110001101011101", "1000001010011110101000001",
    "1111111010101010101111111", "0000000001110100000000000", "1010001100110101100100101",
    "0010000101011001101001011", "0100011000000111000011101", "1100010010011011101001000",
    "0010111001000110101000001", "0110100101000111011100011", "1111111010010001101001101",
    "0011000100100100100111000", "1101001001111101111110010", "0000000011001001100010001",
    "1111111011001110101010001", "1000001000111011100010000", "1011101000000111111110011",
    "1011101001100111110010110", "1011101011110001110111011", "1000001001100101110110000",
    "1111111010011100101001001",
  ];
  const v1 = encodeQR("Quanta");
  assert.equal(v1.version, 1);
  assert.equal(v1.size, 21);
  assert.equal(v1.mask, 6);
  assert.deepEqual(rows(v1.matrix), knownV1);
  const v2 = encodeQR("https://q.test/a");
  assert.equal(v2.version, 2);
  assert.equal(v2.size, 25);
  assert.equal(v2.mask, 1);
  assert.deepEqual(rows(v2.matrix), knownV2);

  const knownDigests = {
    1: "15aa063cb5b5df1c83f3eadf63f1f9525dd84d001097ce93acf952bbd3a731d6",
    2: "5e57fec4b922a22fbab1742d56eaf18e408a60835790c414f5d615fcf2e655dd",
    3: "57fa040f50c19c5f155e2d4aa26f4724f6eb720b58a3a261a77619436947aea1",
    4: "429f80148ea805f17dac5b4da1d8af4205e4bd8a3acb6293e9e1822223ebcce4",
    5: "d2ff122be1811d1daaa7d60f159c61ab5031902c9274d06234400e1c042b042c",
    6: "76126015f263a8fe57ce006c30a4fa06557af20652850dcecd3a11f52985abcf",
    7: "189d849cf182c3fcc35f533c9a632f7952ad8fec987aa80bc42af5f92e299060",
    8: "8fedee7d6f8aee121adb880ed4a329d173551b1c9069a006ef66fd36ab43db4f",
    9: "e89622e203cebd403cdec31d90b1c64d394d0be16a88469e618e2718e25ff312",
    10: "89da0a895a564a26de7bedbc532839b15900cc69fb2c2162bd175b1fd1565d83",
  };
  const samples = {
    1: "Quanta",
    2: "https://q.test/a",
    3: "H".repeat(35),
    4: "https://example.com/?board=b1#invite=abc123",
    5: "B".repeat(75),
    6: "C".repeat(100),
    7: "D".repeat(120),
    8: "E".repeat(150),
    9: "F".repeat(170),
    10: "G".repeat(200),
  };
  for (let version = 1; version <= 10; version++) {
    const code = encodeQR(samples[version]);
    assert.equal(code.version, version);
    assert.equal(code.size, 17 + 4 * version);
    assert.equal(digest(code.matrix), knownDigests[version], `version ${version} matches its known matrix`);
  }

  const boundaries = [
    [14, 1], [15, 2], [26, 2], [27, 3], [42, 3], [43, 4], [62, 4], [63, 5],
    [84, 5], [85, 6], [106, 6], [107, 7], [122, 7], [123, 8], [152, 8],
    [153, 9], [180, 9], [181, 10], [213, 10],
  ];
  for (const [bytes, version] of boundaries) assert.equal(encodeQR("x".repeat(bytes)).version, version, `${bytes} bytes -> version ${version}`);
  assert.throws(() => encodeQR("x".repeat(214)), /too long/i);
  assert.equal(encodeQR("é".repeat(8)).version, 2, "UTF-8 bytes decide the version");

  const svg = qrSvg("Quanta");
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /viewBox="0 0 29 29"/, "4-module quiet zone on each side");
  assert.match(svg, /<rect width="29" height="29" fill="#fff" stroke="none"\/>/);
  assert.match(svg, /<path d="M[^"]+" fill="#000" stroke="none"\/>/);
  assert.match(svg, /aria-hidden="true"/);
}

// ---------------------------------------------------- owner: tunnel + link + QR

{
  const server = makeLocalServer();
  const records = { copied: [] };
  const navigatorValue = {
    platform: "Win32",
    clipboard: { writeText: async (text) => { records.copied.push(text); } },
  };
  const f = makeShareContext({ server, navigator: navigatorValue });
  const box = await f.openShare();
  assert.equal(box.open, true);
  assert.match(box.textContent, /Anyone with the link/);
  assert.match(box.textContent, /Can edit/);
  assert.match(box.textContent, /Can view/);
  assert.match(box.textContent, /Where it works/);
  assert.match(box.textContent, /Anywhere \(internet\)/);
  assert.match(box.textContent, /Only on my network/);
  assert.match(box.textContent, /Works while this computer is on and Quanta is running/);
  assert.match(box.textContent, /may need a new internet link after a restart/);
  assert.match(box.textContent, /Only you are here right now/);
  assert.match(box.textContent, /No links yet/);
  assert.equal(f.doc.activeElement, button(box, "Copy link"), "primary action takes focus");
  assert.equal(button(box, "Share…"), undefined, "no share sheet button without navigator.share");

  const roleInputs = box.querySelectorAll("input").filter((node) => node.type === "radio");
  assert.deepEqual(roleInputs.map((node) => node.value), ["edit", "view"]);
  assert.equal(roleInputs[0].checked, true);
  roleInputs[0].checked = false;
  roleInputs[1].checked = true;

  const nameToggle = button(box, "Name this link");
  assert.ok(nameToggle);
  assert.equal(nameToggle.getAttribute("aria-expanded"), "false");
  click(nameToggle);
  assert.equal(nameToggle.getAttribute("aria-expanded"), "true");
  const nameInput = box.querySelector(".share-name-field input");
  assert.ok(nameInput);
  nameInput.value = "For Sam";

  click(button(box, "Copy link"));
  await until(() => /Turning on the internet link/.test(box.textContent), "tunnel progress appears inline");
  assert.match(box.textContent, /Preparing the link/);
  assert.ok(button(box, "Cancel"), "Cancel is always available");
  server.setPhase("Downloading cloudflared (first time only)");
  await until(() => /Downloading cloudflared \(first time only\)/.test(box.textContent), "download phase is shown");
  server.setPhase("Asking Cloudflare for a link");
  await until(() => /Asking Cloudflare for a link/.test(box.textContent), "cloudflare phase is shown");
  server.finishTunnel();
  await until(() => box.querySelector(".share-link-input")?.value.includes("#invite="), "finished link appears");

  const linkInput = box.querySelector(".share-link-input");
  const expected = "https://fake.trycloudflare.com/?board=b1#invite=token-1";
  assert.equal(linkInput.value, expected);
  assert.equal(linkInput.getAttribute("aria-label"), "Invitation link");
  assert.ok(!linkInput.value.includes("localhost"), "never a localhost link");
  assert.equal(new URL(linkInput.value).searchParams.get("invite"), null, "token stays out of the query");
  assert.ok(new URL(linkInput.value).hash.includes("invite="));
  assert.equal(records.copied.at(-1), expected);
  assert.match(box.querySelector(".share-copy-status").textContent, /Link copied/);
  assert.equal(box.querySelector(".share-qr").hidden, false);
  assert.match(box.querySelector(".share-qr").innerHTML, /^<svg /, "QR is rendered for the link");
  assert.equal(box.querySelector(".share-qr").getAttribute("role"), "img");
  assert.match(box.querySelector(".share-qr").getAttribute("aria-label"), /QR code/);
  assert.equal(button(box, "Share…"), undefined);

  const invitePosts = server.state.callLog.filter((call) => call.path === "/api/boards/b1/invitations" && call.method === "POST");
  assert.equal(invitePosts.length, 1);
  assert.equal(JSON.stringify(invitePosts[0].options.body), JSON.stringify({ role: "view", name: "For Sam" }));
  assert.equal(JSON.stringify(server.state.posts[0]), JSON.stringify({ mode: "tunnel" }));
  const row = box.querySelector(".share-link-item");
  assert.ok(row);
  assert.match(row.textContent, /For Sam/);
  assert.match(row.textContent, /Can view/);
  assert.match(row.textContent, /made just now/);
  assert.ok(button(row, "Revoke"));
  assert.equal(box.querySelector(".share-progress").hidden, true);
  assert.equal(button(box, "Copy link").getAttribute("aria-disabled"), "false");
  assert.equal(server.state.mode, "tunnel");
  assert.equal(box.querySelectorAll('button').find((node) => node.textContent === "Anywhere (internet)").getAttribute("aria-pressed"), "true");

  // Reopening keeps the link and copies it without creating another one.
  dialogs.closeModal(box);
  const again = await f.openShare();
  const restoredInput = again.querySelector(".share-link-input");
  assert.equal(restoredInput.value, expected);
  assert.equal(again.querySelector(".share-qr").hidden, false);
  click(button(again, "Copy link"));
  await settle();
  assert.equal(server.state.callLog.filter((call) => call.path === "/api/boards/b1/invitations" && call.method === "POST").length, 1);
  assert.equal(records.copied.at(-1), expected);

  // Changing the role creates a second link; revoking removes its row and link.
  const radios = again.querySelectorAll("input").filter((node) => node.type === "radio");
  radios[1].checked = false;
  radios[0].checked = true;
  click(button(again, "Copy link"));
  await until(() => again.querySelector(".share-link-input")?.value.includes("token-2"), "second link appears");
  const rows = again.querySelectorAll(".share-link-item");
  assert.equal(rows.length, 2);
  assert.match(rows[1].textContent, /Can edit/);
  click(button(rows[1], "Revoke"));
  await until(() => !again.querySelector(".share-link-input").value, "revoked current link disappears");
  assert.equal(server.state.deletes.at(-1), "/api/boards/b1/invitations/inv-2");
  assert.match(again.querySelector(".share-links-list").textContent, /Can view/);
  assert.doesNotMatch(again.querySelector(".share-links-list").textContent, /Can edit/);
  assert.equal(f.doc.activeElement, again.querySelector(".share-link-item .share-revoke") ?? button(again, "Copy link"));
  dialogs.closeModal(again);
}

// ------------------------------------- "Copy link" in menus lets a friend in

{
  const server = makeLocalServer({ mode: "tunnel" });
  const copied = [];
  const navigatorValue = { platform: "Win32", clipboard: { writeText: async (text) => { copied.push(text); } } };
  const f = makeShareContext({ server, navigator: navigatorValue });
  await f.context.copyBoardLink("b1");
  await f.context.copyBoardLink("b1");
  assert.equal(copied[0], "https://fake.trycloudflare.com/?board=b1#invite=token-1");
  assert.equal(copied[1], copied[0], "copying again does not pile up links");
  for (const key of server.state.lists.keys()) server.state.lists.set(key, []);
  await f.context.copyBoardLink("b1");
  assert.match(copied[2], /#invite=token-2$/, "a revoked link is replaced");

  // A guest cannot invite, so theirs stays the plain address.
  const guest = makeShareContext({
    server: makeLocalServer({ mode: "tunnel" }),
    navigator: navigatorValue,
    hostname: "fake.trycloudflare.com",
    origin: "https://fake.trycloudflare.com",
    state: { workspace: { access: { owner: false }, folders: [], boards: [{ id: "b1", name: "Mechanics", folderId: null }] } },
  });
  await guest.context.copyBoardLink("b1");
  assert.equal(copied[3], "https://fake.trycloudflare.com/?board=b1");
}

// ------------------------------------------------- owner: share sheet + cancel

{
  const server = makeLocalServer();
  const shares = [];
  const f = makeShareContext({
    server,
    navigator: {
      platform: "Win32",
      clipboard: { writeText: async () => {} },
      share: async (data) => { shares.push(data); },
    },
  });
  const box = await f.openShare();
  click(button(box, "Copy link"));
  await until(() => /Turning on the internet link/.test(box.textContent));
  click(button(box, "Cancel"));
  await until(() => server.state.posts.some((post) => post.mode === "local"), "cancel stops the tunnel");
  await settle();
  assert.equal(server.state.callLog.filter((call) => call.path === "/api/boards/b1/invitations" && call.method === "POST").length, 0, "cancelling creates no link");
  assert.equal(box.querySelector(".share-progress").hidden, true);
  assert.equal(box.querySelector(".share-link-input").value, "");
  assert.equal(f.doc.activeElement, button(box, "Copy link"));

  click(button(box, "Copy link"));
  await until(() => server.state.busy === "tunnel");
  server.finishTunnel();
  await until(() => box.querySelector(".share-link-input")?.value.includes("#invite="));
  const shareButton = button(box, "Share…");
  assert.ok(shareButton, "share sheet button appears when navigator.share exists");
  click(shareButton);
  await settle();
  assert.equal(shares.length, 1);
  assert.equal(shares[0].url, box.querySelector(".share-link-input").value);
  assert.match(shares[0].title, /Mechanics/);
  dialogs.closeModal(box);
}

// -------------------------------------------- owner: tunnel error + clipboard

{
  const server = makeLocalServer();
  const f = makeShareContext({ server, execResult: false });
  const box = await f.openShare();
  click(button(box, "Copy link"));
  await until(() => server.state.busy === "tunnel");
  server.finishTunnel({ error: "Could not share over the internet. Install cloudflared manually." });
  await until(() => /Could not share over the internet/.test(box.textContent), "tunnel failure is shown inline");
  assert.equal(server.state.callLog.filter((call) => call.path === "/api/boards/b1/invitations" && call.method === "POST").length, 0);
  assert.equal(button(box, "Copy link").getAttribute("aria-disabled"), "false");
  dialogs.closeModal(box);
}

{
  // The clipboard write happens long after the click and is refused: keep the
  // finished link visible and selected with a Copy button instead of failing.
  const server = makeLocalServer();
  server.state.lists.set("/api/boards/b1/invitations", []);
  const f = makeShareContext({
    server,
    hostname: "192.168.1.20",
    origin: "http://192.168.1.20:4173",
    navigator: { platform: "Win32", clipboard: { writeText: async () => { throw new Error("not allowed"); } } },
    execResult: false,
  });
  const box = await f.openShare();
  click(button(box, "Copy link"));
  await until(() => box.querySelector(".share-link-input")?.value.includes("#invite="), "link is shown even when copying is blocked");
  const field = box.querySelector(".share-link-input");
  assert.equal(field.selected, true, "link is selected for manual copy");
  assert.equal(f.doc.activeElement, field, "focus lands on the selected link");
  assert.match(box.querySelector(".share-copy-status").textContent, /Press Ctrl\+C/);
  assert.equal(box.querySelector(".share-copy-status").dataset.kind, "manual");
  assert.ok(button(box, "Copy"), "Copy button is available");
  assert.equal(box.querySelector(".form-error").textContent, "", "blocked clipboard is not an error");
  assert.match(field.value, /^http:\/\/192\.168\.1\.20:4173\/\?board=b1#invite=/);
  dialogs.closeModal(box);
}

// ------------------------------------------ owner: where it works + stop

{
  const server = makeLocalServer({ mode: "lan" });
  const copied = [];
  const f = makeShareContext({
    server,
    navigator: { platform: "Win32", clipboard: { writeText: async (text) => { copied.push(text); } } },
  });
  const box = await f.openShare();
  const anywhere = button(box, "Anywhere (internet)");
  const lan = button(box, "Only on my network");
  const stop = button(box, "Stop sharing");
  assert.equal(lan.getAttribute("aria-pressed"), "true");
  assert.equal(anywhere.getAttribute("aria-pressed"), "false");
  assert.equal(stop.hidden, false);
  click(button(box, "Copy link"));
  await until(() => box.querySelector(".share-link-input")?.value.includes("#invite="));
  assert.match(box.querySelector(".share-link-input").value, /^http:\/\/192\.168\.1\.20:4173\/\?board=b1#invite=token-1$/);
  assert.equal(server.state.callLog.some((call) => call.path === "/api/sharing" && call.method === "POST" && call.options.body.mode === "tunnel"), false, "a network link does not start a tunnel");

  click(anywhere);
  await until(() => server.state.busy === "tunnel");
  assert.equal(button(box, "Cancel").hidden ?? false, false);
  server.finishTunnel();
  await until(() => box.querySelector(".share-link-input")?.value.startsWith("https://fake.trycloudflare.com/"), "link follows the new address");
  assert.equal(anywhere.getAttribute("aria-pressed"), "true");
  assert.match(box.querySelector(".share-link-input").value, /#invite=token-1$/, "same invitation, new address");

  click(button(box, "Stop sharing"));
  await until(() => server.state.mode === "local");
  await settle();
  assert.equal(box.querySelector(".share-link-input").value, "");
  assert.equal(stop.hidden, true);
  assert.equal(anywhere.getAttribute("aria-pressed"), "false");
  assert.equal(lan.getAttribute("aria-pressed"), "false");
  assert.match(box.querySelector(".share-links-list").textContent, /Guest/, "existing links stay listed");

  server.state.lanError = "No network connection found. Join Wi-Fi or plug in a cable, then try again.";
  click(lan);
  await until(() => /No network connection found/.test(box.textContent));
  assert.equal(server.state.posts.at(-1).mode, "lan");
  dialogs.closeModal(box);
}

// ------------------------------------------------------ owner: folder share

{
  const server = makeLocalServer({ mode: "lan" });
  const copied = [];
  const f = makeShareContext({
    server,
    navigator: { platform: "Win32", clipboard: { writeText: async (text) => { copied.push(text); } } },
  });
  const box = await f.openShare({ folderId: "p" });
  assert.match(box.textContent, /Share “Physics”/);
  const boxes = box.querySelectorAll("input").filter((node) => node.type === "radio");
  // First two radios are the role choice, the next two are the hosted scope choice.
  boxes[0].checked = false;
  boxes[1].checked = true;
  click(button(box, "Name this link"));
  box.querySelector(".share-name-field input").value = "Physics team";
  click(button(box, "Copy link"));
  await until(() => box.querySelector(".share-link-input")?.value.includes("#invite="));
  assert.equal(box.querySelector(".share-link-input").value, "http://192.168.1.20:4173/#invite=token-1");
  const post = server.state.callLog.find((call) => call.path === "/api/folders/p/invitations" && call.method === "POST");
  assert.ok(post);
  assert.equal(JSON.stringify(post.options.body), JSON.stringify({ role: "view", name: "Physics team" }));
  assert.equal(server.state.callLog.some((call) => /\/api\/boards\//.test(call.path)), false);
  assert.match(box.querySelector(".share-links-list").textContent, /Physics team/);
  assert.equal(box.querySelector(".share-qr").hidden, false);
  click(button(box.querySelector(".share-link-item"), "Revoke"));
  await until(() => /No links yet/.test(box.textContent));
  assert.equal(server.state.deletes[0], "/api/folders/p/invitations/inv-1");
  assert.equal(box.querySelector(".share-link-input").value, "");
  assert.equal(copied.length, 1);
  dialogs.closeModal(box);
}

// ------------------------------------------------------------ guest dialog

{
  const doc = new Document();
  const storage = new Map();
  installGlobals(doc, storage, { platform: "Win32" }); // no Clipboard API on plain-HTTP LAN
  doc.execResult = true;
  resetCore();
  const opener = doc.createElement("button");
  opener.textContent = "Share";
  doc.body.append(opener);
  opener.focus();
  const server = makeLocalServer({ mode: "local" });
  const state = {
    serverless: false,
    status: "saved",
    board: { id: "b1", name: "Mechanics", folderId: "p" },
    workspace: { access: { owner: false, name: "Sam", readOnly: true }, folders: [], boards: [{ id: "b1", name: "Mechanics" }] },
  };
  core.app.peers.set("peer-1", { id: "peer-1", name: "Ada", color: "#5a67eb" });
  const context = vm.createContext({
    ...core, ...dialogs, qrSvg,
    document: doc, state, account: { enabled: false, user: null },
    demo: false, api: server.api, fetch: server.fetch,
    createFolder() { throw new Error("not called"); }, moveBoard() { throw new Error("not called"); },
    navigator: { platform: "Win32" },
    location: { hostname: "192.168.1.20", origin: "http://192.168.1.20:4173", pathname: "/" },
    URL, URLSearchParams, TextEncoder, setTimeout: (fn) => setImmediate(fn), clearTimeout, console,
  });
  vm.runInContext(source("share.js"), context, { filename: "share.js" });
  const box = await context.openShare();
  await settle();
  assert.equal(box.open, true);
  assert.match(box.textContent, /On this board now/);
  assert.match(box.textContent, /Ada/);
  assert.match(box.textContent, /2 people are on this board/);
  assert.match(box.textContent, /Board address/);
  assert.doesNotMatch(box.textContent, /Anyone with the link/);
  assert.doesNotMatch(box.textContent, /Where it works/);
  assert.equal(box.querySelector(".share-primary"), null, "guests do not mint links");
  assert.equal(box.querySelector(".share-links-list"), null);
  const field = box.querySelector('input[aria-label="Board address"]');
  assert.equal(field.value, "http://192.168.1.20:4173/?board=b1");
  assert.ok(!field.value.includes("invite"), "guest address has no token");
  assert.equal(box.querySelector(".share-qr").hidden, true);
  click(button(box, "Copy"));
  await settle();
  assert.match(box.querySelector(".share-copy-status").textContent, /Address copied/);
  press(box, "Escape");
  assert.equal(box.open, false);
  assert.equal(doc.activeElement, opener, "focus returns to the opener");
  core.app.peers.clear();
}

{
  // A guest who opened Quanta on localhost still gets the LAN address, never localhost.
  const server = makeLocalServer({ mode: "lan" });
  const f = makeShareContext({
    server,
    state: { workspace: { access: { owner: false, name: "Sam", readOnly: true }, folders: [], boards: [{ id: "b1", name: "Mechanics" }] } },
  });
  const box = await f.openShare();
  const field = box.querySelector('input[aria-label="Board address"]');
  assert.equal(field.value, "http://192.168.1.20:4173/?board=b1");
  dialogs.closeModal(box);
}

// ---------------------------------------------------------- hosted owner flow

{
  const server = makeLocalServer({ mode: "local" });
  server.seed("/api/folders/p/invitations", {
    id: "inv-m",
    name: "Bob",
    role: "edit",
    email: "bob@example.com",
    createdAt: Date.now() - 120000,
    member: { name: "Bob", email: "bob@example.com" },
  });
  const copied = [];
  const f = makeShareContext({
    server,
    account: { enabled: true, user: { name: "Owner", email: "owner@example.com" }, publicUrl: "https://hosted.example" },
    navigator: { platform: "Win32", clipboard: { writeText: async (text) => { copied.push(text); } } },
  });
  const box = await f.openShare({ folderId: "p" });
  assert.match(box.textContent, /Invite people by email/);
  assert.doesNotMatch(box.textContent, /Anyone with the link/);
  const email = box.querySelector('input[type="email"]');
  assert.ok(email);
  const roleRadios = box.querySelectorAll("input").filter((node) => node.type === "radio" && ["edit", "view"].includes(node.value));
  roleRadios[0].checked = false;
  roleRadios[1].checked = true;
  email.value = "alice@example.com";
  click(button(box, "Name this link"));
  box.querySelector(".share-name-field input").value = "Alice";
  click(button(box, "Create invite link"));
  await until(() => box.querySelector(".share-link-input")?.value.includes("#invite="), "hosted invitation link appears");
  assert.equal(box.querySelector(".share-link-input").value, "https://hosted.example/#invite=token-1");
  assert.equal(copied.at(-1), "https://hosted.example/#invite=token-1");
  const post = server.state.callLog.find((call) => call.path === "/api/folders/p/invitations" && call.method === "POST");
  assert.ok(post);
  assert.equal(JSON.stringify(post.options.body), JSON.stringify({ email: "alice@example.com", role: "view", name: "Alice" }));
  assert.equal(server.state.callLog.some((call) => /\/api\/boards\//.test(call.path)), false, "hosted mode uses folder invitations");
  assert.equal(box.querySelector(".share-qr").hidden, false);
  assert.match(box.textContent, /works once, with their email address, for 7 days/);
  const rows = box.querySelectorAll(".share-link-item");
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /Bob/);
  assert.match(rows[0].textContent, /bob@example\.com/);
  assert.match(rows[0].textContent, /Can edit/);
  assert.ok(button(rows[0], "Remove"), "accepted members can be removed");
  assert.match(rows[1].textContent, /alice@example\.com/);
  assert.match(rows[1].textContent, /Can view/);
  assert.match(rows[1].textContent, /Not accepted yet/);
  assert.ok(button(rows[1], "Revoke"));
  click(button(rows[0], "Remove"));
  await until(() => box.querySelectorAll(".share-link-item").length === 1);
  assert.equal(server.state.deletes.at(-1), "/api/folders/p/invitations/inv-m");
  dialogs.closeModal(box);
}

{
  // Hosted board sharing still invites to a folder (a folder of its own when needed).
  const server = makeLocalServer({ mode: "local" });
  const calls = [];
  const f = makeShareContext({
    server,
    account: { enabled: true, user: { name: "Owner", email: "owner@example.com" }, publicUrl: "https://hosted.example" },
    navigator: { platform: "Win32", clipboard: { writeText: async () => {} } },
    state: {
      workspace: {
        access: { owner: true },
        folders: [{ id: "p", name: "Physics", parentId: null }],
        boards: [{ id: "b1", name: "Mechanics", folderId: "p" }, { id: "b2", name: "Optics", folderId: "p" }],
      },
    },
    createFolder: async (name, parentId) => { calls.push(["createFolder", name, parentId]); return { id: "f-new", name, parentId }; },
    moveBoard: async (id, folderId) => { calls.push(["moveBoard", id, folderId]); },
  });
  const box = await f.openShare();
  assert.match(box.textContent, /This board only/);
  assert.match(box.textContent, /Folder “Physics”/);
  box.querySelector('input[type="email"]').value = "sam@example.com";
  click(button(box, "Create invite link"));
  await until(() => box.querySelector(".share-link-input")?.value.includes("#invite="), "hosted board link appears");
  assert.deepEqual(calls, [["createFolder", "Mechanics", "p"], ["moveBoard", "b1", "f-new"]]);
  const post = server.state.callLog.find((call) => call.method === "POST" && call.path === "/api/folders/f-new/invitations");
  assert.ok(post);
  assert.equal(post.options.body.email, "sam@example.com");
  assert.equal(box.querySelector(".share-link-input").value, "https://hosted.example/?board=b1#invite=token-1");
  assert.equal(server.state.callLog.some((call) => /\/api\/boards\/b1\/invitations/.test(call.path)), false);
  assert.match(box.querySelector(".share-links-list").textContent, /sam@example\.com/);
  dialogs.closeModal(box);
}

// ------------------------------------------------------- presence and offline

{
  const server = makeLocalServer({ mode: "lan" });
  const f = makeShareContext({ server, navigator: { platform: "Win32", clipboard: { writeText: async () => {} } } });
  const box = await f.openShare();
  assert.match(box.querySelector(".share-people").textContent, /you\)/);
  core.app.peers.set("p", { id: "p", name: "Ada", color: "#4c6ef5" });
  core.emit("peers");
  assert.match(box.querySelector(".share-people").textContent, /Ada/);
  assert.match(box.textContent, /2 people are on this board/);
  f.state.status = "offline";
  core.emit("status", "offline");
  assert.doesNotMatch(box.querySelector(".share-people").textContent, /Ada/);
  assert.match(box.textContent, /Reconnecting/);
  f.state.status = "saved";
  core.app.peers.clear();
  core.emit("peers");
  assert.match(box.textContent, /Only you are here right now/);
  dialogs.closeModal(box);
}

// -------------------------------------------------------------- join screens

{
  const { context, doc, storage } = makeScreensContext();
  const app = doc.createElement("div");
  app.id = "app";
  app.append(doc.createElement("span"));
  const opener = doc.createElement("button");
  opener.textContent = "Open board";
  doc.body.append(app, opener);
  opener.focus();
  core.app.me = { id: "c1", name: "Sam", color: "#5a67eb" };

  const box = context.promptJoinName({ prefill: "Sam" });
  assert.equal(box.open, true);
  assert.equal(app.hidden, false, "the board stays visible behind the name prompt");
  assert.match(box.textContent, /What should we call you/);
  const inputs = box.querySelectorAll("input");
  assert.equal(inputs.length, 1, "only a name is asked for");
  assert.equal(inputs[0].type, "text");
  assert.equal(inputs[0].value, "Sam", "the name is prefilled");
  assert.doesNotMatch(box.textContent, /colour|color/i);
  assert.ok(button(box, "Skip"));
  assert.ok(button(box, "Continue"));
  assert.equal(doc.activeElement, inputs[0]);
  click(button(box, "Skip"));
  assert.equal(box.open, false);
  assert.equal(doc.activeElement, opener, "focus returns on skip");
  assert.equal(storage.get("quanta:identity:named"), "true");
  assert.equal(core.identity().name, "Sam", "skipping keeps the name");

  const second = context.promptJoinName({ prefill: "Sam" });
  const form = second.querySelector("form");
  const input = second.querySelector("input");
  input.value = "Robin";
  form.dispatch("submit");
  assert.equal(second.open, false);
  assert.equal(core.identity().name, "Robin");
  assert.equal(doc.activeElement, opener, "focus returns after continue");

  const third = context.promptJoinName({ prefill: "" });
  const thirdForm = third.querySelector("form");
  thirdForm.dispatch("submit");
  assert.equal(third.open, true, "an empty name asks again or to skip");
  assert.match(third.querySelector(".form-error").textContent, /Enter a name/);
  assert.equal(third.querySelector("input").getAttribute("aria-invalid"), "true");
  third.querySelector("button").dispatch("click");
  press(third, "Escape");
  assert.equal(third.open, false);
}

{
  const { context, doc, location } = makeScreensContext();
  const app = doc.createElement("div");
  app.id = "app";
  doc.body.append(app);
  const check = (kind, heading, actionText) => {
    const node = context.showJoinError(kind);
    assert.equal(node.getAttribute("role"), "alert");
    assert.equal(node.getAttribute("data-kind"), kind);
    assert.match(node.textContent, new RegExp(heading));
    const action = node.querySelector("button");
    assert.equal(node.querySelectorAll("button").length, 1, `${kind} has exactly one action`);
    assert.equal(action.textContent, actionText);
    assert.equal(doc.activeElement, action);
    assert.equal(app.hidden, true);
    return action;
  };
  let action = check("revoked", "This link is no longer active", "Open Quanta");
  click(action);
  assert.equal(location.href, "/");
  action = check("expired", "This link is no longer active", "Open Quanta");
  const before = location.reloads;
  click(check("server-off", "Quanta isn't answering", "Try again"));
  assert.equal(location.reloads, before + 1);
  click(check("disconnected", "The connection was lost", "Try again"));
  assert.equal(location.reloads, before + 2);

  let called = 0;
  context.showJoinError("revoked", { onAction: () => { called += 1; } });
  click(doc.querySelector(".access-screen button"));
  assert.equal(called, 1);
}

{
  const requests = [];
  const { context, doc, location, storage } = makeScreensContext({
    api: async (path, options) => { requests.push({ path, options }); return { ok: true }; },
  });
  context.showAccessScreen();
  const localScreen = doc.querySelector(".access-screen");
  assert.equal(localScreen.querySelectorAll("button").length, 1);
  assert.match(localScreen.textContent, /This space is by invitation/);
  const returnBtn = localScreen.querySelector("button");
  click(returnBtn);
  await settle();
  assert.equal(requests[0].path, "/api/access");
  assert.equal(requests[0].options.method, "DELETE");
  assert.equal(location.reloads, 1);
  assert.ok(storage);

  const remote = makeScreensContext({ hostname: "192.168.1.20" });
  remote.context.showAccessScreen();
  const remoteScreen = remote.doc.querySelector(".access-screen");
  assert.equal(remoteScreen.querySelectorAll("button").length, 1);
  assert.equal(remoteScreen.querySelector("button").textContent, "Try again");
  click(remoteScreen.querySelector("button"));
  assert.equal(remote.location.reloads, 1);
}

{
  const { context, doc, state } = makeScreensContext();
  const titleGroup = doc.createElement("div");
  titleGroup.className = "title-group";
  doc.body.append(titleGroup);
  state.workspace.access.readOnly = false;
  const label = context.mountViewOnlyLabel();
  assert.equal(label.textContent, "View only");
  assert.equal(label.hidden, true);
  state.workspace.access.readOnly = true;
  core.emit("workspace", state.workspace);
  assert.equal(label.hidden, false, "view-only guests see the label");
  state.workspace.access.readOnly = false;
  core.emit("board:opened", { id: "b1" });
  assert.equal(label.hidden, true);
}

{
  // showMissingBoard still resolves with a board id or null.
  const { context, doc } = makeScreensContext();
  const pending = context.showMissingBoard([{ id: "b1", name: "Roadmap" }]);
  const notice = doc.querySelector(".missing-board");
  assert.equal(notice.open, true);
  press(notice, "Escape");
  assert.equal(await pending, null);
  const chosen = context.showMissingBoard([{ id: "b1", name: "Roadmap" }]);
  const item = doc.querySelector(".missing-board").querySelectorAll("button").find((node) => node.textContent === "Roadmap");
  click(item);
  assert.equal(await chosen, "b1");
}

// ------------------------------------------------------------ static wiring

{
  const html = readFileSync(new URL("../packages/client/index.html", import.meta.url), "utf8");
  assert.match(html, /styles\/chrome\.css[\s\S]*styles\/share\.css[\s\S]*styles\/mobile\.css/, "share.css is mounted in order");
  const main = readFileSync(new URL("../packages/client/src/main.js", import.meta.url), "utf8");
  assert.match(main, /promptJoinName/);
  assert.match(main, /showJoinError/);
  assert.match(main, /mountViewOnlyLabel/);
  assert.match(main, /history\.replaceState\([^)]*\);\s*await api\("\/api\/access"/s, "invite token is cleared from the address bar before joining");
  const css = readFileSync(new URL("../packages/client/styles/share.css", import.meta.url), "utf8");
  assert.match(css, /var\(--ink\)/);
  assert.match(css, /@media \(max-width: 420px\)/);
  assert.match(css, /@media \(pointer: coarse\)/);
  assert.match(css, /\[data-kind="manual"\]/);
}

console.log("PASS: QR matrices, share dialog (tunnel, cancel, errors, clipboard fallback, links, folder, guest, hosted), presence, join prompt, error screens and view-only label");
