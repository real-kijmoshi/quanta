// Shared app state, a tiny event bus, and DOM helpers.

export const bus = new EventTarget();

/** The website's in-browser demo: no server, boards live in this browser. */
export const demo = Boolean(globalThis.document?.querySelector('meta[name="quanta-demo"]'));

export function emit(type, detail) {
  bus.dispatchEvent(new CustomEvent(type, { detail }));
}

export function on(type, handler) {
  const wrapped = (event) => handler(event.detail);
  bus.addEventListener(type, wrapped);
  return () => bus.removeEventListener(type, wrapped);
}

export const app = {
  mode: "select",
  lastCreateMode: "note",
  selection: new Set(),
  editing: null,
  peers: new Map(),
  runtimes: { javascript: true },
  ai: { available: false, model: "" },
  online: true,
  spacePan: false,
  me: null,
};

export const $ = (selector, scope = document) => scope.querySelector(selector);
export const $$ = (selector, scope = document) => [...scope.querySelectorAll(selector)];

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "html") node.innerHTML = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of [].concat(children)) {
    if (child == null) continue;
    node.append(child);
  }
  return node;
}

export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** A board name as a file name. */
export const slug = (text) =>
  String(text || "board")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "board";

export const uid = (prefix = "o") =>
  `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export function debounce(fn, ms) {
  let timer = null;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  wrapped.flush = (...args) => {
    clearTimeout(timer);
    fn(...args);
  };
  return wrapped;
}

export const storageKey = (key) => `quanta:${globalThis.quantaAccountId ? `account:${globalThis.quantaAccountId}:` : ""}${key}`;

export function prefs(key, fallback = null) {
  try {
    const raw = localStorage.getItem(storageKey(key));
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function setPrefs(key, value) {
  try {
    localStorage.setItem(storageKey(key), JSON.stringify(value));
  } catch {
    /* private mode */
  }
}

export const PEER_COLORS = ["#5a67eb", "#e5533d", "#d08a00", "#1f9d60", "#a24bd6", "#0e8fa8", "#e8417d", "#5c6b7a"];

/** The name of someone who has not chosen one. Others see it, so never "You". */
export const UNNAMED = "Guest";

export function identity() {
  if (app.me) return app.me;
  const saved = prefs("identity");
  app.me = {
    ...saved,
    // A profile is shared across tabs; a live connection must never be.
    id: uid("c"),
    // Earlier versions saved "You", which read as "You (you)" to its owner.
    name: saved?.name && saved.name !== "You" ? saved.name : UNNAMED,
    color: saved?.color ?? PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)],
  };
  setPrefs("identity", app.me);
  return app.me;
}

export function setIdentity(patch) {
  app.me = { ...identity(), ...patch };
  setPrefs("identity", app.me);
  emit("identity", app.me);
  return app.me;
}

export function initials(name) {
  return String(name || "?")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("") || "?";
}

let toastTimer = null;
/** `hold` keeps it up until the next message, for work that takes a while. */
export function toast(message, kind = "", { hold = false } = {}) {
  const node = $("#toast");
  if (!node) return;
  // A popover sits in the top layer, so messages show above open dialogs.
  try { node.hidePopover?.(); node.showPopover?.(); } catch { /* older browsers */ }
  node.setAttribute?.("role", kind === "bad" ? "alert" : "status");
  node.textContent = message;
  node.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  if (hold) return;
  // Longer messages and failures stay long enough to read.
  const time = Math.min(8000, Math.max(2800, String(message).length * 60)) + (kind === "bad" ? 2000 : 0);
  toastTimer = setTimeout(() => {
    node.className = "toast";
  }, time);
}

export function download(filename, text, type = "application/json") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = el("a", { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return selectionCopy(text);
  }
}

// Plain-HTTP network addresses have no Clipboard API.
function selectionCopy(text) {
  const page = globalThis.document;
  if (!page?.execCommand) return false;
  const previous = page.activeElement;
  const field = page.createElement("textarea");
  field.value = text;
  field.className = "copy-buffer";
  field.setAttribute("readonly", "");
  field.setAttribute("aria-hidden", "true");
  // Anything outside an open modal dialog is inert and cannot be selected.
  const open = page.querySelectorAll("dialog[open]");
  (open[open.length - 1] ?? page.body).append(field);
  field.focus();
  field.select();
  let copied = false;
  try { copied = page.execCommand("copy"); } catch { /* the caller offers Ctrl+C */ }
  field.remove();
  previous?.focus?.();
  return copied;
}

/** Text on a person's colour: dark or light, whichever reads better. */
export function peerInk(color) {
  const hex = /^#([0-9a-f]{6})$/i.exec(color ?? "")?.[1];
  if (!hex) return "#fff";
  const [r, g, b] = [0, 2, 4].map((i) => {
    const value = parseInt(hex.slice(i, i + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (luminance + 0.05) >= 4.5 ? "#fff" : "#15171a";
}

/**
 * Inline custom properties for anything drawn in a person's colour. The colour comes from
 * that person's browser: anything but a plain one could bring its own style rules along.
 */
export function peerStyle(color) {
  const plain = /^#[0-9a-f]{6}$/i.test(color ?? "") ? color : PEER_COLORS[0];
  return `--peer:${plain};--peer-ink:${peerInk(plain)}`;
}

export const PEER_NAMES = ["Indigo", "Coral", "Amber", "Green", "Violet", "Teal", "Pink", "Slate"];
export const colorName = (color) => PEER_NAMES[PEER_COLORS.indexOf(color)] ?? "Custom";

export function relativeTime(ts) {
  if (!ts) return "";
  const seconds = Math.round((Date.now() - ts) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

const mac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");

/** Shortcut text as this computer writes it: "Ctrl+Shift+N" reads "⇧⌘N" on a Mac. */
export function shortcut(text, onMac = mac) {
  if (!onMac) return text;
  return text
    .replace(/Ctrl(?:\+Shift\+| ⇧ )/g, "⇧⌘")
    .replace(/Ctrl(?:\+| (?=\S$))/g, "⌘")
    .replaceAll("Ctrl", "⌘")
    .replaceAll("⌘Enter", "⌘↵");
}

/** Shortcuts written in the page itself. */
export function localizeShortcuts(root = document) {
  if (!mac) return;
  for (const node of root.querySelectorAll('[title*="Ctrl"]')) node.title = shortcut(node.title);
  for (const node of root.querySelectorAll("kbd")) {
    if (node.textContent.includes("Ctrl")) node.textContent = shortcut(node.textContent);
  }
}
