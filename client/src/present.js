// Presentation mode: frames become slides, shown on the real board.
import { $, app, emit, on, toast } from "./core.js";
import { objectList, state } from "./doc.js";
import { trapTab } from "./dialog.js";
import { clearSelection } from "./objects.js";
import { applyView, centerOn, refreshShellRect, shellRect, view } from "./view.js";

let frames = [];
let index = 0;
let active = false;
let beforePresentation;

let swipe = null;

function setLaser(enabled) {
  swipe = null;
  $("#laserToggle").setAttribute("aria-pressed", String(enabled));
  $("#slideSurface").classList.toggle("laser", enabled);
  $("#laserDot").hidden = true;
}

export function mountPresent() {
  const surface = $("#slideSurface");
  const dot = $("#laserDot");
  const laser = $("#laserToggle");
  const toggleLaser = () => setLaser(!surface.classList.contains("laser"));
  // After a fast swipe Chromium may deliver a touch release without a click.
  // Handle that release once and leave keyboard and mouse activation native.
  laser.onpointerup = event => {
    if (event.pointerType === "touch" && event.isPrimary &&
        laser.contains(document.elementFromPoint(event.clientX, event.clientY))) toggleLaser();
  };
  laser.onclick = event => {
    if (event.pointerType !== "touch" && !event.sourceCapabilities?.firesTouchEvents) toggleLaser();
  };
  const point = event => {
    if (!surface.classList.contains("laser")) return;
    dot.hidden = false;
    dot.style.transform = `translate3d(${event.clientX}px, ${event.clientY}px, 0)`;
  };
  surface.onpointerdown = event => {
    if (!event.isPrimary) { swipe = null; return; }
    if (surface.classList.contains("laser")) return point(event);
    if (event.pointerType === "touch") {
      surface.setPointerCapture(event.pointerId);
      swipe = { id: event.pointerId, x: event.clientX, y: event.clientY };
    }
  };
  surface.onpointermove = point;
  surface.onpointerleave = () => { dot.hidden = true; };
  surface.onpointercancel = () => { swipe = null; dot.hidden = true; };
  surface.onpointerup = event => {
    if (event.pointerType !== "mouse") dot.hidden = true;
    if (swipe?.id !== event.pointerId) return;
    const dx = event.clientX - swipe.x, dy = event.clientY - swipe.y;
    swipe = null;
    if (Math.abs(dx) > Math.max(50, Math.abs(dy) * 1.5)) show(index - Math.sign(dx));
  };
  $("#presentPrev").addEventListener("click", () => show(index - 1));
  $("#presentNext").addEventListener("click", () => show(index + 1));
  $("#presentLabel").onchange = event => show(event.target.selectedIndex);
  window.addEventListener("resize", () => { if (active) show(index); });
  on("present:stop", stopPresentation);
  on("board:opened", stopPresentation);
  document.addEventListener("keydown", (event) => {
    if (!active || event.ctrlKey || event.metaKey || event.altKey) return;
    if (trapTab(event, $("#presentOverlay"))) return;
    if (event.key.toLowerCase() === "l" && !event.repeat && !event.target.matches("select")) {
      laser.click();
      return;
    }
    if (event.target.matches("select") && event.key !== "Escape") return;
    if (event.key === " " && event.target.matches("button")) return;
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      show(event.key === "Home" ? 0 : frames.length - 1);
      return;
    }
    if (event.key === "ArrowRight" || event.key === "PageDown" || event.key === " ") {
      event.preventDefault();
      show(index + 1);
    } else if (event.key === "ArrowLeft" || event.key === "PageUp") {
      event.preventDefault();
      show(index - 1);
    } else if (event.key === "Escape") {
      stopPresentation();
    }
  });
}

function slideFrames() {
  return objectList()
    .filter((o) => o.type === "frame")
    .sort((a, b) => a.y - b.y || a.x - b.x);
}

export function startPresentation() {
  frames = slideFrames();
  if (!frames.length) {
    toast("Add a frame (G) to make slides — each frame is one slide", "warn");
    return false;
  }
  if (!active) beforePresentation = { id: state.board.id, camera: { ...view } };
  active = true;
  $("#app").inert = true;
  clearSelection();
  if (app.following) {
    app.following = null;
    emit("follow", null);
  }
  $("#presentLabel").replaceChildren(...frames.map((frame, i) =>
    new Option(`${i + 1}. ${frame.text?.trim() || "Untitled frame"}`, String(i))));
  document.body.classList.add("presenting");
  $("#presentOverlay").hidden = false;
  $("#presentTitle").textContent = state.board?.name ?? "";
  refreshShellRect();
  $("#presentOverlay").tabIndex = -1;
  $("#presentOverlay").focus({ preventScroll: true });
  show(0);
  return true;
}

export function stopPresentation() {
  if (!active) return;
  active = false;
  setLaser(false);
  $("#app").inert = false;
  document.body.classList.remove("presenting");
  $("#presentOverlay").hidden = true;
  refreshShellRect();
  if (state.board?.id === beforePresentation.id) {
    Object.assign(view, beforePresentation.camera);
    applyView();
    $("#canvasShell").focus({ preventScroll: true });
  }
  beforePresentation = null;
  emit("mode", app.mode);
}

function show(next) {
  if (!frames.length) return;
  index = (next + frames.length) % frames.length;
  $("#laserDot").hidden = true;
  const frame = frames[index];
  const box = shellRect();
  const top = Math.max(box.top, $("#presentOverlay header").getBoundingClientRect().bottom);
  const bottom = Math.min(box.bottom, $("#presentOverlay footer").getBoundingClientRect().top);
  const zoom = Math.max(0.05, Math.min(2.5, (box.width - 32) / Math.max(1, frame.w),
    (bottom - top - 32) / Math.max(1, frame.h)));
  const dy = (box.top + box.bottom - top - bottom) / 2;
  centerOn(frame.x + frame.w / 2, frame.y + frame.h / 2 + dy / zoom, zoom);
  $("#presentCount").textContent = `${index + 1} / ${frames.length}`;
  $("#presentLabel").selectedIndex = index;
  $("#slideProgress").style.transform = `scaleX(${(index + 1) / frames.length})`;
}

export const isPresenting = () => active;
