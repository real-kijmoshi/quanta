// Viewport: pan, zoom, world/screen conversion, the board background, and
// following a collaborator's view.
import { $, app, clamp, emit, on, prefs, setPrefs } from "./core.js";
import { boardSettings, objectList, sendPresence, state, strokeList } from "./doc.js";
import { dotPattern } from "./grid.js";

export const view = { x: 0, y: 0, zoom: 1 };

const MIN_ZOOM = 0.05;
const MAX_ZOOM = 8;
const INSET_TOP = 68;
const INSET_BOTTOM = 84;
const INSET_SIDE = 24;

let shell = null;
let world = null;
let grid = null;
let saveTimer = null;
let backgroundKey = "";
let movingTimer = null;
let viewFrame = 0;
let persistView = false;

export function mountView() {
  shell = $("#canvasShell");
  world = $("#world");
  grid = $("#canvasGrid");
  on("theme", () => {
    dotColor = undefined;
    applyView({ quiet: true });
  });
  window.addEventListener("resize", () => {
    cachedRect = null;
    emit("view");
  });
  new ResizeObserver(() => {
    cachedRect = null;
  }).observe(shell);
  window.addEventListener("scroll", () => (cachedRect = null), true);
  on("settings", () => applyView({ quiet: true }));
  on("peer:update", (peer) => {
    if (app.following === peer.id && peer.view) followView(peer.view);
  });
  on("peer:left", (id) => {
    if (app.following === id) {
      app.following = null;
      emit("follow", null);
    }
  });
}

// Read on every pointer move; measuring after a style write would force a
// layout each time, so the rectangle is cached until the shell resizes.
let cachedRect = null;
export const shellRect = () => (cachedRect ??= shell.getBoundingClientRect());

export function usableRect() {
  const box = shellRect();
  const side = Math.min(INSET_SIDE, box.width / 4);
  const dock = box.width > 760 ? document.body?.dataset?.dock : "";
  const top = Math.min(INSET_TOP + (dock === "top" ? 70 : 0), box.height / 4);
  const stacked = shell.classList?.contains("bars-stacked");
  const bottomInset = stacked ? 140 : box.width <= 760 ? 132 : INSET_BOTTOM;
  const bottom = Math.max(top + 1, box.height - Math.min(bottomInset, box.height / 4));
  // Open panels and a side toolbar cover the edges of a wide canvas
  // (--boards-space, --panel-space and data-dock); on tablets they lie on the board.
  const boards = box.width > 760 && document.body?.classList?.contains("boards-open");
  const left = side + (boards ? 328 : 0) + (dock === "left" ? 64 : 0);
  const open = box.width > 760 ? document.querySelector?.(".panel:not([hidden])") : null;
  const right = Math.max(left + 1, box.width - side - (open ? open.offsetWidth + 12 : 0) - (dock === "right" ? 64 : 0));
  return { left, top, right, bottom, width: right - left, height: bottom - top, cx: (left + right) / 2, cy: (top + bottom) / 2 };
}

/**
 * Put a bar beside what it acts on: above or below it, whichever hides less of
 * the board, and always clear of the islands and open panels. The side is chosen
 * when `fresh` is set and then kept, so the bar does not jump while the board moves.
 * `box` is in screen pixels; `skip` holds the ids of the cards the bar belongs to.
 */
export function placeBar(bar, box, { fresh = false, skip = new Set(), gap = 14 } = {}) {
  const area = usableRect();
  const room = shellRect().width;
  const free = Math.round(area.width + 32);
  // Measured only when it may have changed: measuring lays out the whole board.
  if (fresh || bar._free !== free) {
    bar.style.maxWidth = room > 760 ? `${Math.min(720, free)}px` : "";
    Object.assign(bar, { _free: free, _w: bar.offsetWidth, _h: bar.offsetHeight });
  }
  // Its content can wrap or change later; then it is placed again.
  bar._again = () => placeBar(bar, box, { skip, gap });
  if (!bar._watch && globalThis.ResizeObserver) {
    bar._watch = new ResizeObserver(() => {
      if (!bar.offsetWidth || (bar.offsetWidth === bar._w && bar.offsetHeight === bar._h)) return;
      Object.assign(bar, { _w: bar.offsetWidth, _h: bar.offsetHeight });
      bar._again();
    });
    bar._watch.observe(bar);
  }
  const { _w: w, _h: h } = bar;
  const half = w / 2;
  const low = area.left - 16 + half;
  const high = area.right + 16 - half;
  const x = low > high ? Math.max(half + 8, Math.min(area.cx, high)) : Math.max(low, Math.min(box.left + box.width / 2, high));
  const above = box.top - gap - h;
  const below = box.top + box.height + gap;
  const fits = { above: above >= area.top - 4, below: below + h <= area.bottom + 4 };
  let side = bar.dataset.side ?? "above";
  if (fresh && fits.above && fits.below) side = hiddenBy(x - half, below, w, h, skip) < hiddenBy(x - half, above, w, h, skip) * 0.7 ? "below" : "above";
  if (!fits[side]) side = fits.above || !fits.below ? "above" : "below";
  bar.dataset.side = side;
  bar.style.left = `${Math.round(x)}px`;
  bar.style.top = `${Math.round(side === "below" ? below : Math.max(area.top - 4, above))}px`;
}

/** How much of the cards a rectangle on screen would cover, in square pixels. */
function hiddenBy(left, top, w, h, skip) {
  let sum = 0;
  for (const o of objectList()) {
    if (skip.has(o.id) || o.type === "arrow" || o.type === "frame") continue;
    const x = o.x * view.zoom + view.x;
    const y = o.y * view.zoom + view.y;
    sum += Math.max(0, Math.min(left + w, x + o.w * view.zoom) - Math.max(left, x)) * Math.max(0, Math.min(top + h, y + o.h * view.zoom) - Math.max(top, y));
  }
  return sum;
}

const BACKGROUNDS = {
  dots: { base: 24, layers: (s) => [`radial-gradient(circle, var(--grid-dot) ${Math.max(0.8, s / 22)}px, transparent ${Math.max(1, s / 20)}px)`] },
  grid: { base: 24, layers: () => ["linear-gradient(var(--grid-line) 1px, transparent 1px)", "linear-gradient(90deg, var(--grid-line) 1px, transparent 1px)"] },
  graph: {
    base: 20,
    major: 5,
    layers: () => [
      "linear-gradient(var(--grid-major) 1px, transparent 1px)",
      "linear-gradient(90deg, var(--grid-major) 1px, transparent 1px)",
      "linear-gradient(var(--grid-line) 1px, transparent 1px)",
      "linear-gradient(90deg, var(--grid-line) 1px, transparent 1px)",
    ],
  },
  lines: { base: 32, layers: () => ["linear-gradient(transparent calc(100% - 1px), var(--grid-rule) 1px)"] },
  blank: { base: 24, layers: () => [] },
};

let dotColor;

function applyBackground() {
  const kind = boardSettings().background;
  if (kind === "dots") {
    // Read once per theme, not per frame: computed style would force a recalc.
    dotColor ??= getComputedStyle(grid).getPropertyValue("--grid-dot").trim() || undefined;
    const key = `dots:${view.zoom}:${dotColor}`;
    if (key !== backgroundKey) {
      backgroundKey = key;
      const pattern = dotPattern(view.zoom, dotColor);
      grid._dotPattern = pattern;
      grid.style.backgroundImage = pattern.image;
      grid.style.backgroundSize = `${pattern.size}px ${pattern.size}px`;
      grid.dataset.kind = kind;
    }
    const { step, size } = grid._dotPattern;
    grid.style.backgroundPosition = `${view.x % size - step / 2}px ${view.y % size - step / 2}px`;
    return;
  }
  const spec = BACKGROUNDS[kind] ?? BACKGROUNDS.dots;
  // Fade fine grids out when zoomed far out, so the board never turns grey.
  let step = spec.base * view.zoom;
  while (step < 9) step *= spec.major ?? 4;
  const layers = spec.layers(step);
  // Panning only moves the pattern; rebuild the gradients only when it changes.
  const key = `${kind}:${step}`;
  if (key !== backgroundKey) {
    backgroundKey = key;
    grid.style.backgroundImage = layers.join(", ");
    const sizes = spec.major
      ? [`${step * spec.major}px ${step * spec.major}px`, `${step * spec.major}px ${step * spec.major}px`, `${step}px ${step}px`, `${step}px ${step}px`]
      : layers.map(() => `${step}px ${step}px`);
    grid.style.backgroundSize = sizes.join(", ");
    grid.dataset.kind = kind;
  }
  const origin = (size) => `${view.x % size}px ${view.y % size}px`;
  grid.style.backgroundPosition = spec.major
    ? [origin(step * spec.major), origin(step * spec.major), origin(step), origin(step)].join(", ")
    : layers.map(() => origin(step)).join(", ");
}

export function applyView({ quiet = false } = {}) {
  // Input updates the camera immediately; DOM, ink, overlays, and presence
  // consume only the latest camera once per display frame.
  persistView ||= !quiet;
  if (!viewFrame) viewFrame = requestAnimationFrame(renderView);
}

function renderView() {
  viewFrame = 0;
  const quiet = !persistView;
  persistView = false;
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
  shell.classList.add("moving");
  clearTimeout(movingTimer);
  movingTimer = setTimeout(() => shell.classList.remove("moving"), 180);
  applyBackground();
  if (state.board && !quiet) {
    clearTimeout(saveTimer);
    const id = state.board.id;
    saveTimer = setTimeout(() => setPrefs(`view:${id}`, { ...view }), 300);
    const box = shellRect();
    sendPresence({
      view: {
        cx: Math.round((box.width / 2 - view.x) / view.zoom),
        cy: Math.round((box.height / 2 - view.y) / view.zoom),
        w: Math.round(box.width / view.zoom),
        h: Math.round(box.height / view.zoom),
      },
    });
  }
  emit("view");
}

/** Match a collaborator's viewport (centre and visible width). */
export function followView(remote) {
  if (!remote || ![remote.cx, remote.cy, remote.w, remote.h].every(Number.isFinite) || remote.w <= 0 || remote.h <= 0) return;
  const box = shellRect();
  const zoom = clamp(Math.min(box.width / remote.w, box.height / remote.h), MIN_ZOOM, MAX_ZOOM);
  view.zoom = zoom;
  view.x = box.width / 2 - remote.cx * zoom;
  view.y = box.height / 2 - remote.cy * zoom;
  applyView({ quiet: true });
}

export function screenToWorld(clientX, clientY) {
  const rect = shellRect();
  return {
    x: (clientX - rect.left - view.x) / view.zoom,
    y: (clientY - rect.top - view.y) / view.zoom,
  };
}

export function worldToScreen(x, y) {
  const rect = shellRect();
  return { x: x * view.zoom + view.x + rect.left, y: y * view.zoom + view.y + rect.top };
}

export function panBy(dx, dy) {
  view.x += dx;
  view.y += dy;
  applyView();
}

export function zoomAt(nextZoom, clientX, clientY) {
  const rect = shellRect();
  const cx = clientX - rect.left;
  const cy = clientY - rect.top;
  const wx = (cx - view.x) / view.zoom;
  const wy = (cy - view.y) / view.zoom;
  view.zoom = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
  view.x = cx - wx * view.zoom;
  view.y = cy - wy * view.zoom;
  applyView();
}

/**
 * Whether a scroll that begins with this event comes from a mouse wheel rather
 * than fingers on a trackpad. Browsers do not say; a wheel turns in whole notches
 * of 120 units of the old wheelDelta, and a swipe starts with a pixel or two.
 */
export function isWheelNotch({ deltaMode, deltaX, wheelDeltaY = 0 }) {
  if (deltaMode === 1) return true;
  const units = Math.abs(wheelDeltaY);
  return !deltaX && units >= 120 && units % 120 === 0;
}

/** How long after its first event a scroll can still turn out to be a swipe. */
const WHEEL_DOUBT = 100;

let wheelKind = "";
let wheelAt = -Infinity;
let wheelStart = null; // the camera before a wheel turn, and how far it has scrolled since

/** Fingers on a trackpad move the board and pinch to zoom; a mouse wheel zooms. */
export function wheelView(event) {
  // One swipe stays what it began as, whatever its later events look like.
  if (event.timeStamp - wheelAt > 250) {
    wheelKind = isWheelNotch(event) ? "mouse" : "trackpad";
    wheelStart = { at: event.timeStamp, x: view.x, y: view.y, zoom: view.zoom, scrolled: 0 };
  } else if (wheelKind === "mouse" && !event.shiftKey && event.timeStamp - wheelStart.at < WHEEL_DOUBT && !isWheelNotch(event)) {
    // A swipe that happened to start on a whole notch: undo the zoom and pan instead.
    wheelKind = "trackpad";
    stopViewAnimation();
    view.x = wheelStart.x;
    view.y = wheelStart.y - wheelStart.scrolled;
    view.zoom = wheelStart.zoom;
  }
  wheelAt = event.timeStamp;
  wheelStart.scrolled += event.deltaY;
  if (wheelKind === "mouse") return smoothZoom(Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.0025)), event.clientX, event.clientY);
  stopViewAnimation();
  // A pinch arrives as a wheel with Ctrl held, in small steps.
  if (event.ctrlKey || event.metaKey) zoomAt(view.zoom * Math.exp(-clamp(event.deltaY, -50, 50) * 0.01), event.clientX, event.clientY);
  else panBy(-event.deltaX, -event.deltaY);
}

/** Safari on a Mac sends its own pinch events instead. Touch screens pinch with pointers. */
export function mountSafariPinch() {
  let from = 1;
  const handle = (event) => {
    event.preventDefault();
    if (navigator.maxTouchPoints > 0) return;
    if (event.type === "gesturestart") {
      stopViewAnimation();
      from = view.zoom;
    } else zoomAt(from * event.scale, event.clientX, event.clientY);
  };
  shell.addEventListener("gesturestart", handle);
  shell.addEventListener("gesturechange", handle);
}

export function zoomBy(factor) {
  const rect = shellRect();
  glideTo({ zoom: clamp(view.zoom * factor, MIN_ZOOM, MAX_ZOOM), cx: rect.width / 2, cy: rect.height / 2 });
}

export function setZoom(level) {
  const rect = shellRect();
  glideTo({ zoom: clamp(level, MIN_ZOOM, MAX_ZOOM), cx: rect.width / 2, cy: rect.height / 2 });
}

// --------------------------------------------------------------- smooth moves

let glide = null; // an eased move of the camera in progress
let wheel = null; // wheel zoom easing towards its target

const reducedMotion = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

/** Stop any easing; direct manipulation (panning, pinching, dragging) takes over the camera. */
export function stopViewAnimation() {
  if (glide) cancelAnimationFrame(glide.frame);
  if (wheel) cancelAnimationFrame(wheel.frame);
  glide = null;
  wheel = null;
}

/**
 * Ease the camera to a zoom while keeping the board point now at the screen
 * point (cx, cy) in place, or, given a centre {x, y} in board coordinates, onto
 * the middle of the screen.
 */
export function glideTo({ zoom, cx, cy, centre = null }, ms = 200) {
  stopViewAnimation();
  const box = shellRect();
  const area = usableRect();
  const ax = centre ? area.cx : box.width / 2;
  const ay = centre ? area.cy : box.height / 2;
  const from = { zoom: view.zoom, wx: (ax - view.x) / view.zoom, wy: (ay - view.y) / view.zoom };
  let to;
  if (centre) to = { zoom, wx: centre.x, wy: centre.y };
  else {
    // The board point under (cx, cy) stays under it; derive where the middle ends up.
    const px = (cx - view.x) / view.zoom;
    const py = (cy - view.y) / view.zoom;
    to = { zoom, wx: px + (box.width / 2 - cx) / zoom, wy: py + (box.height / 2 - cy) / zoom };
  }
  const set = (z, wx, wy) => {
    view.zoom = z;
    view.x = ax - wx * z;
    view.y = ay - wy * z;
    applyView();
  };
  if (reducedMotion() || ms <= 0) return set(to.zoom, to.wx, to.wy);
  const start = performance.now();
  glide = { frame: 0 };
  const step = (now) => {
    const t = Math.min(1, (now - start) / ms);
    const e = 1 - (1 - t) ** 3;
    // Zoom in log space so each frame feels like the same amount of zooming.
    const z = from.zoom * (to.zoom / from.zoom) ** e;
    set(z, from.wx + (to.wx - from.wx) * e, from.wy + (to.wy - from.wy) * e);
    if (t < 1) glide.frame = requestAnimationFrame(step);
    else glide = null;
  };
  glide.frame = requestAnimationFrame(step);
}

/** Wheel zoom: each notch moves a target, and the camera eases towards it around the pointer. No momentum. */
export function smoothZoom(factor, clientX, clientY) {
  if (glide) stopViewAnimation();
  const target = clamp((wheel?.target ?? view.zoom) * factor, MIN_ZOOM, MAX_ZOOM);
  if (reducedMotion()) return zoomAt(target, clientX, clientY);
  if (!wheel) wheel = { frame: 0, target };
  wheel.target = target;
  wheel.x = clientX;
  wheel.y = clientY;
  if (wheel.frame) return;
  const tick = () => {
    const w = wheel;
    if (!w) return;
    const next = view.zoom + (w.target - view.zoom) * 0.38;
    const done = Math.abs(Math.log(w.target / next)) < 0.002;
    zoomAt(done ? w.target : next, w.x, w.y);
    if (done) wheel = null;
    else w.frame = requestAnimationFrame(tick);
  };
  wheel.frame = requestAnimationFrame(tick);
}

export function contentBounds() {
  const boxes = objectList().map((o) => ({ x: o.x, y: o.y, r: o.x + o.w, b: o.y + o.h }));
  for (const stroke of strokeList()) {
    if (!stroke.points?.length) continue;
    let x = Infinity;
    let y = Infinity;
    let r = -Infinity;
    let b = -Infinity;
    for (const p of stroke.points) {
      x = Math.min(x, p[0]);
      y = Math.min(y, p[1]);
      r = Math.max(r, p[0]);
      b = Math.max(b, p[1]);
    }
    boxes.push({ x, y, r, b });
  }
  if (!boxes.length) return null;
  return {
    x: Math.min(...boxes.map((b) => b.x)),
    y: Math.min(...boxes.map((b) => b.y)),
    r: Math.max(...boxes.map((b) => b.r)),
    b: Math.max(...boxes.map((b) => b.b)),
  };
}

function fitTarget(rect, padding, maxZoom) {
  const area = usableRect();
  const width = Math.max(1, rect.r - rect.x);
  const height = Math.max(1, rect.b - rect.y);
  const pad = Math.min(padding, area.width / 8, area.height / 8);
  const zoom = clamp(Math.min((area.width - pad * 2) / width, (area.height - pad * 2) / height), MIN_ZOOM, maxZoom);
  return { zoom, centre: { x: (rect.x + rect.r) / 2, y: (rect.y + rect.b) / 2 } };
}

export function fitRect(rect, padding = 80, maxZoom = 1.4, { animate = false } = {}) {
  if (!rect) return;
  const target = fitTarget(rect, padding, maxZoom);
  if (animate) return glideTo(target, 260);
  stopViewAnimation();
  const area = usableRect();
  view.zoom = target.zoom;
  view.x = area.cx - target.centre.x * target.zoom;
  view.y = area.cy - target.centre.y * target.zoom;
  applyView();
}

/**
 * Bring a box in board coordinates into the clear part of the screen with the
 * smallest move that does it, zooming out only when it is too big to fit.
 */
export function reveal({ x, y, w, h }, { shrink = true } = {}) {
  const area = usableRect();
  const pad = Math.min(16, area.width / 16);
  const zoom = shrink ? Math.min(view.zoom, fitTarget({ x, y, r: x + w, b: y + h }, pad, MAX_ZOOM).zoom) : view.zoom;
  const shift = (from, size, low, high) => Math.max(low + pad - from, Math.min(0, high - pad - from - size));
  // Zoom around the box itself, then slide it the rest of the way in.
  const left = view.x + (x + w / 2) * view.zoom - (w * zoom) / 2;
  const top = view.y + (y + h / 2) * view.zoom - (h * zoom) / 2;
  const dx = shift(left, w * zoom, area.left, area.right);
  const dy = shift(top, h * zoom, area.top, area.bottom);
  if (zoom === view.zoom && !dx && !dy) return;
  const centre = {
    x: x + w / 2 + (area.cx - left - dx - (w * zoom) / 2) / zoom,
    y: y + h / 2 + (area.cy - top - dy - (h * zoom) / 2) / zoom,
  };
  glideTo({ zoom, centre }, 220);
}

/** Slide a box back into sight that something has just covered, a panel for example. The zoom stays. */
export function uncover(box) {
  const { width, height } = shellRect();
  const left = view.x + box.x * view.zoom;
  const top = view.y + box.y * view.zoom;
  if (left > width || top > height || left + box.w * view.zoom < 0 || top + box.h * view.zoom < 0) return;
  reveal(box, { shrink: false });
}

export function fitBoard({ animate = false } = {}) {
  const bounds = contentBounds();
  if (!bounds) {
    stopViewAnimation();
    const area = usableRect();
    view.zoom = 1;
    view.x = area.left + 24;
    view.y = area.top + 24;
    applyView();
    return;
  }
  fitRect(bounds, 80, 1.4, { animate });
}

export function centerOn(x, y, zoom = view.zoom) {
  stopViewAnimation();
  const area = usableRect();
  view.zoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
  view.x = area.cx - x * view.zoom;
  view.y = area.cy - y * view.zoom;
  applyView();
}

export function restoreView(boardId) {
  const saved = prefs(`view:${boardId}`);
  if (saved && Number.isFinite(saved.zoom)) {
    Object.assign(view, saved);
    applyView();
  } else {
    openingView();
  }
}

// A whole board squeezed onto the screen can be too small to read. The first
// view then starts readable at the board's top-left corner instead; fit
// (Shift+1) still shows everything.
const READABLE_ZOOM = 0.75;
function openingView() {
  const bounds = contentBounds();
  const area = usableRect();
  // A big screen shows a map worth looking at sooner than a phone does.
  const enough = area.width > 640 ? 0.45 : READABLE_ZOOM;
  if (!bounds || fitTarget(bounds, 80, 1.4).zoom >= enough) {
    fitBoard();
    return;
  }
  stopViewAnimation();
  view.zoom = READABLE_ZOOM;
  view.x = Math.round(area.left + 8 - bounds.x * READABLE_ZOOM);
  view.y = Math.round(area.top + 8 - bounds.y * READABLE_ZOOM);
  applyView();
}

export const viewportWorldRect = () => {
  const box = shellRect();
  return {
    x: -view.x / view.zoom,
    y: -view.y / view.zoom,
    r: (box.width - view.x) / view.zoom,
    b: (box.height - view.y) / view.zoom,
  };
};
