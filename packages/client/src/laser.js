import { el, on } from "./core.js";
import { view } from "./view.js";

const TRAIL_MS = 700;
const SAMPLE_MS = 55;
const MAX_POINTS = 200;

export function validLaserData(data) {
  const points = data?.points;
  if (!Array.isArray(points) || !points.length || points.length > 24) return null;
  const clean = [];
  for (const point of points) {
    if (!Array.isArray(point) || point.length < 2) return null;
    const x = Number(point[0]);
    const y = Number(point[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1e6 || Math.abs(y) > 1e6) return null;
    clean.push([x, y]);
  }
  return clean;
}

export function laserPointBatch(points, max = 2) {
  if (!Array.isArray(points)) return null;
  const batch = [];
  for (const point of points) {
    if (!Array.isArray(point) || point.length < 2) continue;
    const x = Number(point[0]);
    const y = Number(point[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    batch.push([Math.round(x * 10) / 10, Math.round(y * 10) / 10]);
    if (batch.length >= max) break;
  }
  return batch.length ? batch : null;
}

export function mountLaser(ctx) {
  const canvas = el("canvas", { class: "laser-canvas", id: "laserCanvas", "aria-hidden": "true" });
  ctx.shell.append(canvas);
  const paint = canvas.getContext("2d");
  const trails = new Map();
  let frame = 0;
  let drawing = false;
  let pointer = null;
  let lastSample = 0;
  let pending = [];
  let flushTimer = null;

  function kick() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  function draw() {
    frame = 0;
    const now = performance.now();
    const dpr = canvas._dpr || 1;
    paint.setTransform(dpr, 0, 0, dpr, 0, 0);
    paint.clearRect(0, 0, canvas.width / dpr, canvas.height / dpr);
    paint.lineCap = "round";
    paint.lineJoin = "round";
    let alive = false;
    for (const [key, trail] of trails) {
      trail.points = trail.points.filter((point) => now - point.t < TRAIL_MS);
      if (!trail.points.length) {
        trails.delete(key);
        continue;
      }
      alive = true;
      paint.strokeStyle = trail.color;
      paint.fillStyle = trail.color;
      paint.shadowColor = trail.color;
      paint.shadowBlur = 8;
      for (let index = 1; index < trail.points.length; index += 1) {
        const a = trail.points[index - 1];
        const b = trail.points[index];
        const alpha = Math.max(0, 1 - (now - b.t) / TRAIL_MS);
        paint.globalAlpha = alpha;
        paint.lineWidth = 3 + alpha * 2;
        paint.beginPath();
        paint.moveTo(a.x * view.zoom + view.x, a.y * view.zoom + view.y);
        paint.lineTo(b.x * view.zoom + view.x, b.y * view.zoom + view.y);
        paint.stroke();
      }
      if (trail.points.length === 1) {
        const only = trail.points[0];
        paint.globalAlpha = Math.max(0, 1 - (now - only.t) / TRAIL_MS);
        paint.beginPath();
        paint.arc(only.x * view.zoom + view.x, only.y * view.zoom + view.y, 2.5, 0, Math.PI * 2);
        paint.fill();
      }
    }
    paint.globalAlpha = 1;
    paint.shadowBlur = 0;
    if (alive || drawing) kick();
  }

  function resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const width = ctx.shell.clientWidth;
    const height = ctx.shell.clientHeight;
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    canvas._dpr = dpr;
    kick();
  }

  function interactive(target) {
    return Boolean(target?.closest?.("button, a, input, select, textarea, [contenteditable='true'], .obj.editing, .obj-toolbar, .lasso-bar, .plot-sliders, [data-session-ui], .session-top, .follow-banner, .toolbar, .ink-bar, .zoom-bar, .history-bar, .minimap, .island, .panel"));
  }

  function addPoint(clientX, clientY, now = performance.now()) {
    const point = ctx.screenToWorld(clientX, clientY);
    const trail = trails.get("self") ?? { color: ctx.me.color, points: [] };
    trail.points.push({ x: point.x, y: point.y, t: now });
    if (trail.points.length > MAX_POINTS) trail.points.splice(0, trail.points.length - MAX_POINTS);
    trails.set("self", trail);
    pending.push([point.x, point.y]);
    kick();
  }

  function flush() {
    if (!pending.length) {
      if (flushTimer && !drawing) {
        clearInterval(flushTimer);
        flushTimer = null;
      }
      return;
    }
    // After the stroke ends the rest goes in one go: it is already fading.
    const size = drawing ? 2 : 24;
    const batch = laserPointBatch(pending.splice(0, size), size);
    if (batch) ctx.send("laser", { points: batch });
  }

  function down(event) {
    if (ctx.mode() !== "laser" || event.button !== 0 || event.isPrimary === false) return;
    if (!ctx.shell.contains(event.target) || interactive(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    drawing = true;
    pointer = event.pointerId;
    lastSample = performance.now();
    addPoint(event.clientX, event.clientY, lastSample);
    try { ctx.shell.setPointerCapture(event.pointerId); } catch {}
    if (!flushTimer) flushTimer = setInterval(flush, 100);
  }

  function move(event) {
    if (!drawing || event.pointerId !== pointer) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const now = performance.now();
    if (now - lastSample < SAMPLE_MS) return;
    lastSample = now;
    addPoint(event.clientX, event.clientY, now);
  }

  function up(event) {
    if (!drawing || event.pointerId !== pointer) return;
    drawing = false;
    pointer = null;
    flush();
    if (flushTimer && !pending.length) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
    kick();
  }

  const syncCursor = () => ctx.shell.classList.toggle("laser-mode", ctx.mode() === "laser");

  window.addEventListener("pointerdown", down, true);
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", up, true);
  window.addEventListener("blur", () => {
    drawing = false;
    pointer = null;
  });
  on("mode", syncCursor);
  on("board:opened", () => trails.clear());
  syncCursor();

  ctx.onSignal("laser", (signal) => {
    const points = validLaserData(signal.data);
    if (!points) return;
    const key = signal.from;
    const trail = trails.get(key) ?? { color: ctx.peerColor(signal.from), points: [] };
    const now = performance.now();
    for (const [x, y] of points) trail.points.push({ x, y, t: now });
    if (trail.points.length > MAX_POINTS) trail.points.splice(0, trail.points.length - MAX_POINTS);
    trails.set(key, trail);
    kick();
  });

  new ResizeObserver(resize).observe(ctx.shell);
  resize();
}
