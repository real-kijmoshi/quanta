// The minimap: a small picture of the whole board in the bottom-right corner.
// It shows cards, frames, where there is ink and where other people are looking.
// Click or drag on it to move your view. It can be collapsed.
import { $, app, el, on, prefs, setPrefs } from "./core.js";
import { objectList, state, strokeList } from "./doc.js";
import { strokeBounds } from "./stroke.js";
import { centerOn, panBy, shellRect, viewportWorldRect } from "./view.js";
import { minimapLayout, pictureToBoard } from "./minimap-math.js";

const W = 200;
const H = 132;
const MAX_INK_STROKES = 20000;

let root = null;
let canvas = null;
let ctx = null;
let viewBox = null;
let peerLayer = null;
let toggle = null;
let open = false;
let layout = null; // how the board maps onto the picture right now
let frozen = null; // layout held still while dragging, so the picture does not slide under the pointer
let palette = null;
let contentDirty = true;
let cache = null; // objects, ink boxes and their bounds, rebuilt only when the board changes
let frame = 0;
let contentTimer = 0;

export function mountMinimap() {
  const shell = $("#canvasShell");
  open = prefs("minimap:open", false) === true;
  canvas = el("canvas", { class: "mm-canvas", "aria-hidden": "true" });
  viewBox = el("div", { class: "mm-view" });
  peerLayer = el("div", { class: "mm-peers" });
  toggle = $("#minimapBtn");
  const body = el("div", { class: "mm-body", id: "minimapBody", tabindex: "0", role: "group", "aria-label": "Minimap. Click or drag to move your view, or use the arrow keys." }, [canvas, peerLayer, viewBox]);
  root = el("div", { class: "minimap", hidden: true }, [body]);
  shell.append(root);
  const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  toggle.addEventListener("click", () => setOpen(!open));
  on("minimap:toggle", () => setOpen(!open));
  body.addEventListener("pointerdown", beginDrag);
  body.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[event.key];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    const box = shellRect();
    panBy(step[0] * box.width * 0.15, step[1] * box.height * 0.15);
  });
  // Typing in the minimap must not trigger tool shortcuts.
  body.addEventListener("keydown", (event) => event.stopPropagation());

  on("view", () => schedule(false));
  on("doc:changed", () => {
    contentDirty = true;
    scheduleContent();
  });
  on("board:opened", () => {
    contentDirty = true;
    schedule(true);
  });
  on("peer:update", () => schedule(false));
  on("peers", () => schedule(false));
  on("peer:left", () => schedule(false));
  on("theme", () => {
    palette = null;
    contentDirty = true;
    schedule(true);
  });
  setOpen(open, false);
}

function setOpen(value, remember = true) {
  open = value;
  if (remember) setPrefs("minimap:open", value);
  root.hidden = !open;
  toggle.setAttribute("aria-expanded", String(open));
  const label = open ? "Hide minimap" : "Show minimap";
  toggle.title = label;
  toggle.setAttribute("aria-label", label);
  toggle.classList.toggle("active", open);
  if (open) schedule(true);
}

// Content changes in bursts while someone drags; the picture can lag a little.
function scheduleContent() {
  if (!open || contentTimer) return;
  contentTimer = setTimeout(() => {
    contentTimer = 0;
    schedule(true);
  }, 120);
}

function schedule(full) {
  if (!open) return;
  if (full) contentDirty = true;
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    render();
  });
}

// ------------------------------------------------------------------- content

function inkBoxes() {
  const strokes = strokeList();
  const boxes = [];
  if (strokes.length > MAX_INK_STROKES) {
    // Too many to place one by one: show only where the ink is overall.
    let x = Infinity;
    let y = Infinity;
    let r = -Infinity;
    let b = -Infinity;
    for (const s of strokes) {
      const box = strokeBounds(s);
      if (!box || !Number.isFinite(box.x)) continue;
      x = Math.min(x, box.x);
      y = Math.min(y, box.y);
      r = Math.max(r, box.r);
      b = Math.max(b, box.b);
    }
    return Number.isFinite(x) ? [{ x, y, r, b }] : [];
  }
  for (const s of strokes) {
    const box = strokeBounds(s); // cached per stroke
    if (box && Number.isFinite(box.x)) boxes.push(box);
  }
  return boxes;
}

function colors() {
  if (palette) return palette;
  const css = getComputedStyle($("#canvasShell"));
  const read = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
  palette = {
    note: { yellow: read("--note-yellow", "#ffe79a"), blue: read("--note-blue", "#bcd7ff"), green: read("--note-green", "#c7efc9"), pink: read("--note-pink", "#ffd0e0"), purple: read("--note-purple", "#e4d7fb") },
    card: read("--line-strong", "#b9bdc4"),
    frame: read("--line-strong", "#b9bdc4"),
    ink: read("--ink", "#1f2328"),
  };
  return palette;
}

function contentRect(objects, ink) {
  let x = Infinity;
  let y = Infinity;
  let r = -Infinity;
  let b = -Infinity;
  const take = (bx, by, br, bb) => {
    if (bx < x) x = bx;
    if (by < y) y = by;
    if (br > r) r = br;
    if (bb > b) b = bb;
  };
  for (const o of objects) take(o.x, o.y, o.x + o.w, o.y + o.h);
  for (const box of ink) take(box.x, box.y, box.r, box.b);
  return Number.isFinite(x) ? { x, y, w: r - x, h: b - y } : null;
}

function peerViews() {
  const out = [];
  for (const peer of app.peers.values()) {
    const v = peer.view;
    if (!v || !Number.isFinite(v.cx)) continue;
    out.push({ id: peer.id, color: peer.color, name: peer.name, x: v.cx - v.w / 2, y: v.cy - v.h / 2, w: v.w, h: v.h });
  }
  return out;
}

// --------------------------------------------------------------------- render

function render() {
  if (!open || !state.board) return;
  const vp = viewportWorldRect();
  const viewport = { x: vp.x, y: vp.y, w: vp.r - vp.x, h: vp.b - vp.y };
  const peers = peerViews();
  const changed = contentDirty || !cache;
  if (changed) {
    const objects = objectList();
    const ink = inkBoxes();
    cache = { objects, ink, content: contentRect(objects, ink) };
  }
  const next = frozen ?? minimapLayout(cache.content, [viewport, ...peers], W, H);
  const moved = !layout || layout.key !== next.key;
  layout = next;
  if (moved || changed) {
    contentDirty = false;
    drawContent(cache.objects, cache.ink);
  }
  place(viewBox, viewport);
  drawPeers(peers);
}

function place(node, rect) {
  const { scale, ox, oy } = layout;
  node.style.transform = `translate(${(ox + (rect.x - layout.x) * scale).toFixed(1)}px, ${(oy + (rect.y - layout.y) * scale).toFixed(1)}px)`;
  node.style.width = `${Math.max(2, rect.w * scale).toFixed(1)}px`;
  node.style.height = `${Math.max(2, rect.h * scale).toFixed(1)}px`;
}

function drawPeers(peers) {
  const known = new Map([...peerLayer.children].map((node) => [node.dataset.id, node]));
  for (const peer of peers) {
    let node = known.get(peer.id);
    if (!node) {
      node = el("div", { class: "mm-peer", dataset: { id: peer.id }, title: peer.name });
      peerLayer.append(node);
    }
    known.delete(peer.id);
    node.style.setProperty("--peer", peer.color);
    place(node, peer);
  }
  for (const node of known.values()) node.remove();
}

function drawContent(objects, ink) {
  const c = colors();
  const { scale, ox, oy } = layout;
  ctx.clearRect(0, 0, W, H);
  const sx = (x) => ox + (x - layout.x) * scale;
  const sy = (y) => oy + (y - layout.y) * scale;
  // Frames first, so cards sit on top of them.
  ctx.lineWidth = 1;
  ctx.strokeStyle = c.frame;
  ctx.globalAlpha = 0.9;
  for (const o of objects) if (o.type === "frame") ctx.strokeRect(sx(o.x) + 0.5, sy(o.y) + 0.5, Math.max(1, o.w * scale), Math.max(1, o.h * scale));
  // Ink as coarse cells: cheap, and it shows where the writing is.
  if (ink.length) {
    ctx.globalAlpha = 0.45;
    ctx.fillStyle = c.ink;
    const cell = 3;
    const cols = Math.ceil(W / cell);
    const seen = new Set();
    for (const box of ink) {
      const x0 = Math.max(0, Math.floor(sx(box.x) / cell));
      const x1 = Math.min(cols, Math.floor(sx(box.r) / cell));
      const y0 = Math.max(0, Math.floor(sy(box.y) / cell));
      const y1 = Math.min(Math.ceil(H / cell), Math.floor(sy(box.b) / cell));
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const key = cy * cols + cx;
          if (seen.has(key)) continue;
          seen.add(key);
          ctx.fillRect(cx * cell, cy * cell, cell, cell);
        }
      }
    }
  }
  ctx.globalAlpha = 1;
  let last = "";
  for (const o of objects) {
    if (o.type === "frame" || o.type === "arrow" || o.type === "comment") continue;
    const fill = o.type === "note" ? c.note[o.props?.color ?? "yellow"] ?? c.note.yellow : c.card;
    if (fill !== last) {
      ctx.fillStyle = fill;
      last = fill;
    }
    ctx.fillRect(sx(o.x), sy(o.y), Math.max(1.5, o.w * scale), Math.max(1.5, o.h * scale));
  }
}

// ------------------------------------------------------------------ pointing

function beginDrag(event) {
  if (event.button !== 0 || !layout) return;
  event.preventDefault();
  event.stopPropagation();
  const body = event.currentTarget;
  body.setPointerCapture?.(event.pointerId);
  frozen = layout;
  const rect = body.getBoundingClientRect(); // measured once; moves below read nothing
  const fixed = layout;
  const move = (e) => {
    const p = pictureToBoard(fixed, e.clientX - rect.left, e.clientY - rect.top);
    centerOn(p.x, p.y);
  };
  const end = () => {
    body.removeEventListener("pointermove", move);
    body.removeEventListener("pointerup", end);
    body.removeEventListener("pointercancel", end);
    frozen = null;
    schedule(true);
  };
  body.addEventListener("pointermove", move);
  body.addEventListener("pointerup", end);
  body.addEventListener("pointercancel", end);
  move(event);
}
