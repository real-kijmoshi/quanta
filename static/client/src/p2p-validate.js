// Checks everything a peer sends before it reaches a board or the screen.
// In the server edition the server validated every write (server/validation.mjs);
// in P2P each invited browser sends JSON straight to the others, so the same
// rules run here, plus the ones a server no longer enforces for us: safe URLs,
// colours and names, live-ink sizes, and clocks set far into the future.
// server/validation.mjs is mirrored, not imported: the static app only ships
// client/ and shared/, and that file throws HTTP-style errors.

export const LIMITS = Object.freeze({
  depth: 32,                    // JSON nesting, as the server edition
  keys: 512,                    // keys in one JSON object (entity maps are counted separately)
  array: 10000,                 // items in any other array
  string: 512 * 1024,           // characters in a text field (card text, code output)
  url: 12 * 1024 * 1024,        // a data: URL; the server edition accepted 12 MiB request bodies
  link: 4096,                   // an https: or blob: URL
  name: 40,                     // a person's name, as the server edition's presence
  boardName: 120,               // a board name, as the server edition's store
  color: 24,
  short: 64,                    // small enumerations: tool, lang, kind, style
  entities: 10000,              // objects + strokes + deletions in one ops message (server maxEntities)
  boardEntities: 200000,        // objects + strokes + deletions in one board
  strokePoints: 100000,         // as the server edition
  inkPoints: 2048,              // live ink points in one presence message (what sendPresence sends)
  selection: 64,               // ids in a presence selection, as the server edition
  images: 8,                    // figures on one code card (run.js keeps 8)
  audioClips: 64,
  thread: 2000,                 // messages in one comment thread
  coordinate: 1e9,              // |x|, |y|, w, h of anything on a board
  futureMs: 5 * 60 * 1000, // a timestamp this far ahead would win every merge forever
});

export const OBJECT_TYPES = Object.freeze(["note", "text", "code", "math", "plot", "shape", "frame", "image", "comment", "portal", "arrow"]);
const MESSAGE_TYPES = new Set(["hello", "ops", "presence", "rename", "bye", "ack", "resync"]);
const FORBIDDEN = new Set(["__proto__", "prototype", "constructor"]);
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const PEER_ID = /^[A-Za-z0-9_-]{4,64}$/;
const COLOR = /^(?:#[0-9a-f]{3,8}|[a-z]{1,20})$/i;
const SHORT = /^[A-Za-z0-9_+#.-]{1,64}$/;
const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\r\n]*$/;
const DATA_AUDIO = /^data:audio\/(?:webm|ogg|mp4|mpeg|wav|x-wav|aac)(?:;codecs=[A-Za-z0-9.,"-]{1,40})?;base64,[A-Za-z0-9+/=\r\n]*$/;
// Control and bidirectional-override characters let a name pose as someone else's.
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

class Invalid extends Error {}
const fail = (why) => { throw new Invalid(why); };
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const validId = (id) => typeof id === "string" && ID.test(id) && !FORBIDDEN.has(id);
const short = (value) => (typeof value === "string" && SHORT.test(value) ? value : undefined);

/**
 * A deep copy of plain JSON, or a thrown Invalid. Rejects what the server
 * edition rejected (unsafe keys, deep nesting, non-finite numbers) and bounds
 * every string and array, so nothing later has to trust shapes it was handed.
 */
function json(value, depth = 0, limit = LIMITS.string) {
  if (depth > LIMITS.depth) fail("too deep");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : fail("number");
  if (typeof value === "string") return value.length <= limit ? value : fail("string too long");
  if (Array.isArray(value)) {
    if (value.length > LIMITS.array) fail("array too long");
    return value.map((item) => json(item, depth + 1, limit));
  }
  if (typeof value !== "object") fail("not JSON");
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) fail("not a plain object");
  const keys = Object.keys(value);
  if (keys.length > LIMITS.keys) fail("too many keys");
  const out = {};
  for (const key of keys) {
    if (FORBIDDEN.has(key)) fail("unsafe key");
    out[key] = json(value[key], depth + 1, limit);
  }
  return out;
}

/** Display text: a string with control and bidi characters removed, trimmed and capped. */
export function cleanName(value, max = LIMITS.name, fallback = "Guest") {
  if (typeof value !== "string") return fallback;
  const text = value.replace(UNSAFE_TEXT, "").trim().slice(0, max);
  return text || fallback;
}

/** A colour that is safe inside CSS and SVG attributes, or undefined. */
export function safeColor(value) {
  return typeof value === "string" && value.length <= LIMITS.color && COLOR.test(value) ? value : undefined;
}

/**
 * A URL safe to put in src, or "" when it is not. Allowed: https:, blob: URLs
 * of our own origin, and base64 data: images (png, jpeg, gif, webp: never SVG,
 * which can carry script) or, with { audio: true }, data: audio.
 */
export function safeUrl(value, { audio = false, origin = globalThis.location?.origin, base = globalThis.location?.href } = {}) {
  if (typeof value !== "string" || !value) return "";
  if (value.startsWith("data:")) {
    if (value.length > LIMITS.url) return "";
    return DATA_IMAGE.test(value) || (audio && DATA_AUDIO.test(value)) ? value : "";
  }
  if (value.length > LIMITS.link) return "";
  let url;
  // A relative path (the demo's figures) resolves against this app, so it is
  // judged by where it lands; javascript: and friends never resolve to https:.
  try { url = new URL(value, base); } catch { return ""; }
  if (url.username || url.password) return "";
  if (url.protocol === "https:") return value;
  // Our own static files, also over http://localhost while developing.
  if (url.protocol === "http:" && origin && origin !== "null" && url.origin === origin) return value;
  // blob:https://host/uuid. Another origin's blob cannot load here anyway; ours
  // is something this device made itself.
  if (url.protocol === "blob:" && origin && origin !== "null" && value.startsWith(`blob:${origin}/`)) return value;
  return "";
}

function timestamp(value, now) {
  return Number.isSafeInteger(value) && value >= 0 && value <= now + LIMITS.futureMs ? value : undefined;
}

// ----------------------------------------------------------------- entities

function peerImage(value) {
  if (typeof value !== "string" || value.length > 5592440) return false;
  return /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

function cleanProps(type, raw) {
  if (raw == null) return {};
  if (!record(raw)) fail("props");
  const props = json(raw, 2, LIMITS.url);
  for (const [key, value] of Object.entries(props)) {
    // Only URL-bearing fields may hold data: URLs; everything else is text-sized.
    if (key !== "src" && key !== "output" && key !== "audioClips" && typeof value === "string" && value.length > LIMITS.string) fail("prop too long");
  }
  if ("color" in props) props.color = safeColor(props.color);
  if (props.color === undefined) delete props.color;
  if ("src" in props && !peerImage(props.src)) delete props.src;
  for (const key of ["boardId", "from", "to"]) if (key in props && props[key] !== null && !validId(props[key])) delete props[key];
  for (const key of ["lang", "kind", "head", "style", "paper"]) if (key in props && short(props[key]) === undefined) delete props[key];
  if ("width" in props && !(finite(props.width) && props.width > 0 && props.width <= 64)) delete props.width;
  if ("output" in props) props.output = cleanOutput(props.output);
  if ("thread" in props) props.thread = cleanThread(props.thread);
  if ("audioClips" in props) props.audioClips = cleanClips(props.audioClips);
  return props;
}

function cleanOutput(output) {
  if (!record(output)) return null;
  const images = Array.isArray(output.images) ? output.images.slice(0, LIMITS.images).filter(peerImage) : [];
  if (typeof output.text === "string" && output.text.length > LIMITS.string) output.text = output.text.slice(0, LIMITS.string);
  return { ...output, images };
}

function cleanThread(thread) {
  if (!Array.isArray(thread)) return [];
  return thread.slice(0, LIMITS.thread).filter(record).map((message) => {
    const out = { ...message, author: cleanName(message.author, LIMITS.name, "Someone") };
    const color = safeColor(message.color);
    if (color) out.color = color;
    else delete out.color;
    return out;
  });
}

function cleanClips(clips) {
  if (!Array.isArray(clips)) return [];
  return clips.slice(0, LIMITS.audioClips).filter(record).map((clip) => ({ ...clip, src: safeUrl(clip.src, { audio: true }) })).filter((clip) => clip.src);
}

function geometry(entity) {
  for (const key of ["x", "y", "w", "h"]) {
    if (!finite(entity[key]) || Math.abs(entity[key]) > LIMITS.coordinate) fail(`object ${key}`);
  }
  if (entity.w < 0 || entity.h < 0) fail("negative size");
}

function cleanObject(id, raw, now) {
  if (!record(raw) || raw.id !== id) fail("object id");
  if (!OBJECT_TYPES.includes(raw.type)) fail("object type");
  const updatedAt = timestamp(raw.updatedAt, now);
  if (updatedAt === undefined) fail("object updatedAt");
  geometry(raw);
  const { props, ...rest } = raw;
  const obj = json(rest, 2);
  if (obj.text != null && (typeof obj.text !== "string" || new TextEncoder().encode(obj.text).length > 65536)) fail("object text");
  if (obj.z != null && !finite(obj.z)) fail("object z");
  if ("author" in obj) obj.author = cleanName(obj.author, LIMITS.name, "Someone");
  if ("createdAt" in obj && timestamp(obj.createdAt, now) === undefined) delete obj.createdAt;
  obj.props = cleanProps(raw.type, props);
  return obj;
}

function cleanPoints(points, max) {
  if (!Array.isArray(points) || points.length > max) fail("stroke points");
  return points.map((point) => {
    if (!Array.isArray(point) || point.length < 2 || point.length > 3 || !point.every(finite)) fail("stroke point");
    if (Math.abs(point[0]) > LIMITS.coordinate || Math.abs(point[1]) > LIMITS.coordinate) fail("stroke point range");
    return point.slice();
  });
}

function cleanStroke(id, raw, now) {
  if (!record(raw) || raw.id !== id) fail("stroke id");
  if (timestamp(raw.updatedAt, now) === undefined) fail("stroke updatedAt");
  if (!finite(raw.size) || raw.size <= 0 || raw.size > 1000) fail("stroke size");
  const { points, ...rest } = raw;
  const stroke = json(rest, 2);
  stroke.points = cleanPoints(points, LIMITS.strokePoints);
  stroke.color = safeColor(stroke.color) ?? "#1f2328";
  if ("tool" in stroke && short(stroke.tool) === undefined) stroke.tool = "pen";
  if ("style" in stroke && short(stroke.style) === undefined) delete stroke.style;
  return stroke;
}

/**
 * Cleans { objects, strokes, deleted, settings } maps. A bad entity is dropped,
 * not the whole message, so one broken card does not stop a board syncing.
 */
function cleanChanges(raw, maxEntities, now) {
  if (!record(raw)) fail("changes");
  const out = {};
  let count = 0;
  for (const kind of ["objects", "strokes", "deleted"]) {
    if (raw[kind] == null) continue;
    if (!record(raw[kind])) fail(kind);
    const entries = Object.entries(raw[kind]);
    if (kind === "objects" && entries.length > 2000) fail("too many objects");
    count += entries.length;
    if (count > maxEntities) fail("too many changes");
    out[kind] = {};
    for (const [id, value] of entries) {
      if (!validId(id)) continue;
      if (kind === "deleted") {
        const at = timestamp(value, now);
        if (at !== undefined) out.deleted[id] = at;
        continue;
      }
      try { out[kind][id] = kind === "objects" ? cleanObject(id, value, now) : cleanStroke(id, value, now); }
      catch (error) { if (!(error instanceof Invalid)) throw error; }
    }
  }
  for (const id of Object.keys(out.objects ?? {})) {
    if (out.strokes?.[id]) fail("duplicate entity id");
  }
  if (raw.settings != null) {
    if (!record(raw.settings)) fail("settings");
    out.settings = json(raw.settings, 2, LIMITS.short * 16);
    if ("updatedAt" in out.settings && timestamp(out.settings.updatedAt, now) === undefined) fail("settings timestamp");
  }
  return out;
}

// ------------------------------------------------------------------ boards

/** A whole board from a peer, cleaned, or null when it cannot be used at all. */
export function sanitizeBoard(doc, { now = Date.now() } = {}) {
  try {
    if (!record(doc) || !validId(doc.id)) return null;
    if (new TextEncoder().encode(JSON.stringify(doc)).length > 30 * 1024 * 1024) return null;
    const changes = cleanChanges(doc, LIMITS.boardEntities, now);
    const board = {
      id: doc.id,
      name: cleanName(doc.name, LIMITS.boardName, "Shared board"),
      objects: changes.objects ?? {},
      strokes: changes.strokes ?? {},
      deleted: changes.deleted ?? {},
      settings: changes.settings ?? { background: "dots" },
    };
    if (doc.kind === "notebook" || doc.kind === "board") board.kind = doc.kind;
    for (const key of ["createdAt", "updatedAt", "renamedAt"]) {
      const at = timestamp(doc[key], now);
      if (at !== undefined) board[key] = at;
    }
    if (Number.isSafeInteger(doc.rev) && doc.rev >= 0) board.rev = doc.rev;
    return board;
  } catch (error) {
    if (error instanceof Invalid) return null;
    throw error;
  }
}

// ---------------------------------------------------------------- messages

function cleanInk(raw) {
  if (!record(raw) || !validId(raw.id)) return undefined;
  if (raw.done === true) return { id: raw.id, done: true };
  if (!Number.isSafeInteger(raw.from) || raw.from < 0 || raw.from > LIMITS.strokePoints) return undefined;
  if (!finite(raw.size) || raw.size <= 0 || raw.size > 1000) return undefined;
  const ink = {
    id: raw.id,
    tool: short(raw.tool) ?? "pen",
    color: safeColor(raw.color) ?? "#1f2328",
    size: raw.size,
    from: raw.from,
    points: cleanPoints(raw.points ?? [], LIMITS.inkPoints),
  };
  if (short(raw.style)) ink.style = raw.style;
  if (finite(raw.captureZoom) && raw.captureZoom > 0) ink.captureZoom = raw.captureZoom;
  if (typeof raw.sim === "boolean") ink.sim = raw.sim;
  if (raw.shape != null) ink.shape = json(raw.shape, 3, LIMITS.short * 16);
  return ink;
}

function cleanPresence(message) {
  const out = { name: cleanName(message.name), color: safeColor(message.color) ?? "#5a67eb" };
  if (message.id != null) {
    if (typeof message.id !== "string" || !PEER_ID.test(message.id)) fail("presence id");
    out.id = message.id;
  }
  for (const key of ["x", "y"]) if (finite(message[key]) && Math.abs(message[key]) <= LIMITS.coordinate) out[key] = message[key];
  if (record(message.view)) {
    const view = {};
    for (const key of ["cx", "cy", "w", "h"]) if (finite(message.view[key]) && Math.abs(message.view[key]) <= LIMITS.coordinate) view[key] = message.view[key];
    out.view = view;
  }
  if (Array.isArray(message.sel)) out.sel = message.sel.slice(0, LIMITS.selection).filter(validId);
  if (message.editing === null || validId(message.editing)) out.editing = message.editing;
  if ("ink" in message) {
    const ink = cleanInk(message.ink);
    if (ink) out.ink = ink;
  }
  return out;
}

/**
 * A message from a peer (section 4), cleaned, or null when it must be ignored:
 * an unknown type, another board, or a shape no honest peer sends. Fields a
 * type does not define are dropped.
 */
export function validateMessage(message, { boardId, now = Date.now() } = {}) {
  try {
    if (!record(message) || !MESSAGE_TYPES.has(message.type)) return null;
    if (!validId(message.boardId) || (boardId != null && message.boardId !== boardId)) return null;
    const base = { type: message.type, boardId: message.boardId };
    if (Number.isSafeInteger(message.seq) && message.seq >= 0) base.seq = message.seq;
    if (message.type === "ack") return base.seq ? base : null;
    if (message.type === "bye" || message.type === "resync") return base;
    if (message.type === "rename") {
      const at = timestamp(message.at, now);
      if (typeof message.name !== "string" || at === undefined) return null;
      return { ...base, name: cleanName(message.name, LIMITS.boardName, "Shared board"), at };
    }
    if (message.type === "presence") return { ...base, ...cleanPresence(message) };
    if (message.type === "ops") {
      if (!record(message.ops)) return null;
      return { ...base, ops: cleanChanges(message.ops, LIMITS.entities, now) };
    }
    // hello: the board is null while the sender is a guest still waiting for it.
    if (message.version !== 1) return null;
    let board = null;
    if (message.board != null) {
      board = sanitizeBoard(message.board, { now });
      if (!board || board.id !== message.boardId) return null;
    }
    return { ...base, name: cleanName(message.name), color: safeColor(message.color) ?? "#5a67eb", board, version: message.version };
  } catch (error) {
    if (error instanceof Invalid) return null;
    throw error;
  }
}
