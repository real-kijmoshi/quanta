// Presentation mode: frames become slides, shown on the real board.
import { $, app, emit, on, toast } from "./core.js";
import { objectList, state } from "./doc.js";
import { clearSelection } from "./objects.js";
import { applyView, fitRect, refreshShellRect, view } from "./view.js";

let frames = [];
let index = 0;
let active = false;
let beforePresentation;

export function mountPresent() {
  $("#presentPrev").addEventListener("click", () => show(index - 1));
  $("#presentNext").addEventListener("click", () => show(index + 1));
  $("#presentLabel").onchange = event => show(event.target.selectedIndex);
  window.addEventListener("resize", () => { if (active) show(index); });
  on("present:stop", stopPresentation);
  on("board:opened", stopPresentation);
  document.addEventListener("keydown", (event) => {
    if (!active || event.ctrlKey || event.metaKey || event.altKey) return;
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
  const frame = frames[index];
  fitRect({ x: frame.x, y: frame.y, r: frame.x + frame.w, b: frame.y + frame.h }, 48, 2.5);
  $("#presentCount").textContent = `${index + 1} / ${frames.length}`;
  $("#presentLabel").selectedIndex = index;
  $("#slideProgress").style.transform = `scaleX(${(index + 1) / frames.length})`;
}

export const isPresenting = () => active;
