// Chrome: topbar, tool bars, ink options, pages, sharing, comments,
// command palette, clipboard, drag and drop, and keyboard shortcuts.
import {
  $,
  $$,
  app,
  colorName,
  copyText,
  demo,
  download,
  el,
  emit,
  identity,
  initials,
  localizeShortcuts,
  on,
  PEER_COLORS,
  peerInk,
  peerStyle,
  prefs,
  relativeTime,
  setIdentity,
  setPrefs,
  shortcut,
  slug,
  toast,
  uid,
  UNNAMED,
} from "./core.js";
import {
  addObject,
  boardSettings,
  canEdit,
  canRedo,
  canUndo,
  createBoard,
  deleteBoard,
  deletedBoards,
  restoreBoard,
  duplicateObjects,
  flushSave,
  importBoard,
  object,
  objectList,
  redo,
  refuseEdit,
  removeObjects,
  renameBoard,
  setBoardSettings,
  state,
  transact,
  undo,
  updateObject,
} from "./doc.js";
import {
  clearAllInk,
  clearInkSelection,
  deleteInkSelection,
  duplicateInkSelection,
  HIGHLIGHT_COLORS,
  INK_COLORS,
  inkSelection,
  applyInkPreset, currentInkPreset, recentInkKey, recentInkPresets,
  inkSettings,
  setInk,
} from "./ink.js";
import { activeTheme, displayInk, setTheme } from "./theme.js";
import { clearSelection, createObjectAt, moveSelection, PAPERS, select, selectAll, selectionBounds, startEdit, stopEdit, updateSelectionUI } from "./objects.js";
import { setMode, toggleStickyTool } from "./canvas.js";
import { addFrame, frames, goToFrame, importPdf, insertImage, printFrames } from "./frames.js";
import { DIRECT_COMMANDS } from "./direct.js";
import { regroupCopies } from "./arrange.js";
import { runCodeObject } from "./run.js";
import { startPresentation } from "./present.js";
import { closeMenu, closeModal, createDialog, openModal, trapTab } from "./dialog.js";
import { account } from "./account.js";
import { icon } from "./icons.js";
import { mountSidebar, switchBoard, toggleStar } from "./sidebar.js";
import { copyBoardLink, openShare } from "./share.js";
import { openDefaultBoard } from "./screens.js";
import { handleLibraryKeys } from "./library.js";

export { switchBoard };
import { centerOn, followView, fitBoard, screenToWorld, setZoom, shellRect, view, zoomBy } from "./view.js";

const TOOL_KEYS = {
  v: "select",
  h: "hand",
  p: "pen",
  m: "highlighter",
  e: "eraser",
  l: "lasso",
  n: "note",
  t: "text",
  r: "shape",
  a: "arrow",
  g: "frame",
  f: "math",
  y: "plot",
  c: "code",
  k: "comment",
  o: "portal",
  w: "window",
  z: "laser",
};

let clipboard = [];

export function mountUi() {
  let cacheWarningShown = false;
  on("cache:failed", () => {
    if (cacheWarningShown) return;
    cacheWarningShown = true;
    toast("Local recovery storage is unavailable. Keep the server running and export a board copy.", "warn");
  });
  on("notes:paste-cards", () => runCommand("paste-flashcards"));
  on("rename:failed", ({ name, message }) => toast(`Couldn’t rename to “${name}”: ${message}`, "bad"));
  on("recovery:pending", () => toast("Recovered local edits. They will sync when the server is available."));
  localizeShortcuts();
  mountSidebar();
  mountTopbar();
  mountTools();
  mountZoom();
  mountComments();
  mountFrames();
  mountPalette();
  mountOverlays();
  mountKeys();
  mountClipboard();
  mountDrop();

  on("board:opened", () => {
    renderTopbar();
    renderComments();
    renderFrames();
  });
  on("board:renamed", renderTopbar);
  on("status", renderStatus);
  on("peers", renderPeers);
  on("peer:update", scheduleCursors);
  on("peer:left", scheduleCursors);
  on("follow", renderFollow);
  on("view", () => {
    const zoom = `${Math.round(view.zoom * 100)}%`;
    $("#zoomLabel").textContent = zoom;
    $("#zoomLabel").setAttribute("aria-label", `Zoom ${zoom}, reset to 100%`);
    scheduleCursors();
  });
  on("history", renderHistoryButtons);
  let framesTimer = null;
  on("doc:changed", () => {
    renderHistoryButtons();
    clearTimeout(framesTimer);
    framesTimer = setTimeout(() => {
      renderComments();
      if (!$("#framesPanel").hidden) renderFrames();
    }, 200);
  });
  on("settings", renderBackgroundChoices);
  on("workspace", renderAccess);
  on("board:opened", renderAccess);
  on("mode", renderToolState);
  on("ink:recent", renderInkBar);
  on("ink:settings", () => { if (!adjustingWidth) renderInkBar(); });
  on("theme", renderInkBar);
  on("ink:snapped", (shape) => toast(`Snapped to ${shape}`));
  on("identity", renderMe);
  on("comment:new", (id) => {
    openPanel("commentsPanel");
    renderComments();
    setTimeout(() => $(`#commentList [data-thread="${id}"] textarea`)?.focus(), 0);
  });
  on("board:gone", () => {
    toast("This board was deleted or is no longer shared with you", "warn");
    openDefaultBoard().catch((error) => toast(error.message, "bad"));
  });
  const who = (peer) => (peer.name && peer.name !== UNNAMED && peer.name !== "You" ? peer.name : "Someone");
  on("peer:joined", (peer) => toast(`${who(peer)} joined this board`));
  on("peer:departed", (peer) => toast(`${who(peer)} left this board`));

  renderMe();
  renderToolState();
  renderHistoryButtons();
  renderBackgroundChoices();
}

/** A view-only guest sees the board without the editing controls. */
function renderAccess() {
  const viewOnly = !canEdit();
  document.body.classList.toggle("read-only", viewOnly);
  $("#boardName").readOnly = viewOnly;
}

/** A name only matters once somebody else is here, so nobody is asked before that. */
export function promptName() {
  if (demo || prefs("identity:named")) return;
  let told = false;
  on("peers", () => {
    if (told || !app.peers.size || prefs("identity:named")) return;
    told = true;
    toast(`Someone joined. They see you as ${identity().name}. Click your initial at the top right to add your name.`);
  });
}

// --------------------------------------------------------------------- topbar

function mountTopbar() {
  const name = $("#boardName");
  name.addEventListener("change", () => {
    if (refuseEdit()) { name.value = state.board.name; return; }
    renameBoard(state.board.id, name.value.trim() || "Untitled board").catch((error) => toast(error.message, "bad"));
  });
  name.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") name.blur();
  });

  $("#commentsBtn").addEventListener("click", () => togglePanel("commentsPanel"));
  $("#framesBtn").addEventListener("click", () => togglePanel("framesPanel"));
  $("#aiBtn").addEventListener("click", () => togglePanel("aiPanel"));
  $("#presentBtn").addEventListener("click", () => startPresentation());
  $("#shareBtn").addEventListener("click", () => openShare());
  $("#helpBtn").addEventListener("click", () => toggleOverlay("helpOverlay"));
  $("#moreBtn").addEventListener("click", (event) => {
    event.stopPropagation();
    const menu = $("#moreMenu");
    const open = menu.hidden;
    closeMenus();
    menu.hidden = !open;
    $("#moreBtn").setAttribute("aria-expanded", String(open));
    if (open) menu.querySelector("button:not([hidden])")?.focus({ preventScroll: true });
  });
  // The menu moves to <body> on phones, so it listens for itself.
  $("#moreMenu").addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeMenus();
    $("#moreBtn").focus();
  });
  $("#moreMenu").addEventListener("click", (event) => {
    const bg = event.target.closest("[data-bg]");
    if (bg) {
      setBoardSettings({ background: bg.dataset.bg });
      return;
    }
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action) {
      closeMenus();
      const run = {
        comments: () => togglePanel("commentsPanel"),
        ai: () => togglePanel("aiPanel"),
        present: () => startPresentation(),
        session: () => togglePanel("sessionPanel"),
        team: () => togglePanel("teamPanel"),
        star: () => state.board && toggleStar(state.board.id),
      }[action];
      run?.();
      return;
    }
    const command = event.target.closest("[data-command]")?.dataset.command;
    if (command) {
      closeMenus();
      runCommand(command);
      return;
    }
    // Buttons with their own click handlers (Frames, Overview, Links) just
    // close the menu after they run.
    if (event.target.closest("button")) closeMenus();
  });
  document.addEventListener("pointerdown", (event) => {
    if (!event.target.closest(".menu, #moreBtn")) closeMenus();
  });

  $("#meBtn").addEventListener("click", () => openNameSheet());

  $$("[data-close]").forEach((button) =>
    button.addEventListener("click", () => {
      const target = $(`#${button.dataset.close}`);
      if (target.tagName === "DIALOG") return closeModal(target);
      if (target.contains(document.activeElement)) panelOpener(target.id)?.focus();
      target.hidden = true;
      target.classList.remove("open");
      if (button.dataset.close === "presentOverlay") emit("present:stop");
    }),
  );

  $("#importInput").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (file) await importBoardFile(file);
    event.target.value = "";
  });
  $("#pdfInput").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) await importPdf(file);
  });
  $("#imageInput").addEventListener("change", async (event) => {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    const box = shellRect();
    let offset = 0;
    for (const file of files) {
      await insertImage(file, screenToWorld(box.left + box.width / 2 + offset, box.top + box.height / 2 + offset));
      offset += 30;
    }
  });
}

async function importBoardFile(file) {
  try {
    const doc = JSON.parse(await file.text());
    const board = await importBoard(doc.name ? `${doc.name}` : file.name.replace(/\.(quanta\.)?json$/i, ""), doc);
    await switchBoard(board.id);
    fitBoard();
    toast(`Imported ${Object.keys(doc.objects ?? {}).length} cards and ${Object.keys(doc.strokes ?? {}).length} strokes`);
  } catch (error) {
    toast(`Could not read that file: ${error.message}`, "bad");
  }
}

function renderBackgroundChoices() {
  const current = boardSettings().background;
  $("#bgChoices").replaceChildren(
    ...[
      ["dots", "Dots"],
      ["grid", "Grid"],
      ["graph", "Graph"],
      ["lines", "Lines"],
      ["blank", "Blank"],
    ].map(([value, label]) => el("button", { class: `bg-choice${current === value ? " on" : ""}`, dataset: { bg: value, kind: value }, title: label, text: label })),
  );
}

function renderTopbar() {
  const name = $("#boardName");
  if (document.activeElement !== name) name.value = state.board?.name ?? "";
  document.title = `${state.board?.name ?? "Board"} — Quanta`;
  renderStatus(state.status);
  renderPeers();
}

function renderStatus(status) {
  const node = $("#saveStatus");
  const local = demo ? "Saved in this browser" : state.serverless ? "Local only" : "Offline. Changes will sync";
  const map = {
    saving: ["Saving…", "saving", "sync"],
    saved: ["Saved", "ok", "check"],
    offline: [local, "warn", state.serverless ? "device" : "offline"],
    error: ["Save failed. Retrying", "bad", "alert"],
    unsaved: ["Not saved. Export a copy", "bad", "alert"],
    "rename-failed": ["Rename not saved", "bad", "alert"],
  };
  const [text, kind, glyph] = map[status] ?? ["", "", null];
  node.replaceChildren(...(glyph ? [icon(glyph), el("span", { class: "status-text", text })] : []));
  node.dataset.kind = kind;
  node.title = text;
  const server = $("#serverState");
  server.textContent = demo ? "Demo" : state.serverless ? "Server offline" : "";
  server.title = state.serverless
    ? "Running without the server: boards save to this browser only."
    : app.runtimes.python
      ? "Python cards run on this machine."
      : "Python cards run in your browser (Pyodide).";
}

function renderPeers() {
  const stack = $("#peerStack");
  const peers = [...app.peers.values()];
  stack.replaceChildren(
    ...peers.slice(0, 6).map((peer) =>
      el("button", {
        class: `peer-chip${app.following === peer.id ? " following" : ""}`,
        type: "button",
        style: peerStyle(peer.color),
        title: app.following === peer.id ? `Following ${peer.name} — click to stop` : `${peer.name} — click to follow their view`,
        "aria-label": `${app.following === peer.id ? "Stop following" : "Follow"} ${peer.name}`,
        text: initials(peer.name),
        onclick: () => toggleFollow(peer.id),
      }),
    ),
    ...(peers.length > 6 ? [el("span", { class: "peer-more", text: `+${peers.length - 6}` })] : []),
  );
  stack.hidden = !peers.length;
  renderCursors();
}

export function toggleFollow(id) {
  app.following = app.following === id ? null : id;
  emit("follow", app.following);
  const peer = app.peers.get(id);
  if (app.following && peer?.view) {
    followView(peer.view);
  }
}

function renderFollow() {
  const banner = $("#followBanner");
  const peer = app.following ? app.peers.get(app.following) : null;
  banner.hidden = !peer;
  if (peer) {
    banner.style.setProperty("--peer", peer.color);
    banner.style.setProperty("--peer-ink", peerInk(peer.color));
    banner.replaceChildren(el("span", { text: `Following ${peer.name}` }), el("button", { text: "Stop", onclick: () => toggleFollow(peer.id) }));
  }
  $("#canvasShell").classList.toggle("following", Boolean(peer));
  if (peer) $("#canvasShell").style.setProperty("--peer", peer.color);
  renderPeers();
}

// Cursor elements are kept and moved, not rebuilt, since updates arrive many
// times a second per collaborator.
const cursorNodes = new Map();
let cursorFrame = null;
function scheduleCursors() {
  if (cursorFrame !== null) return;
  cursorFrame = requestAnimationFrame(() => { cursorFrame = null; renderCursors(); });
}

function renderCursors() {
  const layer = $("#peerCursors");
  const now = Date.now();
  const live = new Set();
  for (const peer of app.peers.values()) {
    if (peer.x == null || now - (peer.at ?? now) >= 60000) continue;
    live.add(peer.id);
    let node = cursorNodes.get(peer.id);
    if (!node) {
      node = el("div", { class: "peer-cursor" }, [el("svg", { viewBox: "0 0 18 22", html: '<path d="M1 1l15 8-7 2-3 8z"/>' }), el("span")]);
      cursorNodes.set(peer.id, node);
      layer.append(node);
    }
    if (node._name !== peer.name) node.lastChild.textContent = node._name = peer.name;
    if (node._color !== peer.color) {
      node.style.setProperty("--peer", (node._color = peer.color));
      node.style.setProperty("--peer-ink", peerInk(peer.color));
    }
    node.style.transform = `translate(${peer.x * view.zoom + view.x}px, ${peer.y * view.zoom + view.y}px)`;
  }
  for (const [id, node] of cursorNodes) {
    if (live.has(id)) continue;
    node.remove();
    cursorNodes.delete(id);
  }
}

function renderMe() {
  const me = identity();
  const chip = $("#meBtn");
  chip.textContent = initials(me.name);
  chip.setAttribute("style", peerStyle(me.color));
  chip.setAttribute("aria-label", `${me.name}. Change your name or colour`);
  chip.title = `${me.name} — click to change your name or colour`;
}

function openNameSheet() {
  const me = identity();
  const sheet = $("#nameOverlay");
  const input = $("#nameInput");
  const error = $("#nameError");
  input.value = me.name === UNNAMED ? "" : me.name;
  input.removeAttribute("aria-invalid");
  error.textContent = "";
  let color = me.color;
  const dots = PEER_COLORS.map((c) =>
    el("button", {
      class: "color-dot",
      type: "button",
      style: peerStyle(c),
      title: colorName(c),
      "aria-label": colorName(c),
      onclick: () => {
        color = c;
        paint();
      },
    }),
  );
  const paint = () => dots.forEach((dot, i) => {
    dot.classList.toggle("on", PEER_COLORS[i] === color);
    dot.setAttribute("aria-pressed", String(PEER_COLORS[i] === color));
  });
  paint();
  $("#colorRow").replaceChildren(...dots);
  $("#nameForm").onsubmit = (event) => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) {
      error.textContent = "Enter a name, or choose Skip.";
      input.setAttribute("aria-invalid", "true");
      input.focus();
      return;
    }
    setIdentity({ name: name.slice(0, 32), color });
    closeModal(sheet);
  };
  $("#nameSkip").onclick = () => closeModal(sheet);
  // However it closes, the question has been answered once.
  openModal(sheet, { focus: input, onClose: () => setPrefs("identity:named", true) });
}

// ---------------------------------------------------------------------- tools

function mountTools() {
  $("#toolbar").addEventListener("click", (event) => {
    const button = event.target.closest(".tool");
    if (!button) return;
    if (button.id === "insertToolBtn") {
      const panel = $("#insertPanel");
      if (panel && !panel.hidden) {
        panel.hidden = true;
        panel.classList.remove("open");
      } else emit("library:open");
      return;
    }
    if (button.id === "stickyToolBtn") {
      const locked = toggleStickyTool();
      toast(locked ? "Tool stays active after each use" : "Tool returns to Select after each use");
      renderToolState();
      return;
    }
    if (button.dataset.tool === app.mode && ["pen", "highlighter"].includes(app.mode)) {
      togglePalette();
      return;
    }
    setMode(button.dataset.tool);
  });
  $("#inkBar").addEventListener("pointerdown", (event) => event.stopPropagation());
}

function renderToolState() {
  $$("#toolbar .tool[data-tool], #stickyToolBtn").forEach((button) => {
    const active = button.dataset.tool === app.mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-pressed", String(button.id === "stickyToolBtn" ? Boolean(app.stickyTool) : active));
  });
  $("#stickyToolBtn").classList.toggle("on", Boolean(app.stickyTool));
  const inking = ["pen", "highlighter", "eraser", "lasso"].includes(app.mode);
  $("#inkBar").hidden = !inking;
  if (inking) renderInkBar();
  updateSelectionUI();
}

function segmented(options, current, onPick) {
  return el(
    "div",
    { class: "seg" },
    options.map(([value, label, title]) =>
      el("button", { class: value === current ? "on" : "", "aria-pressed": String(value === current), title: title ?? label, text: label, onclick: () => onPick(value), type: "button" }),
    ),
  );
}

const inkName = (color) => ["Black", "Blue", "Red", "Green", "Purple", "Orange", "Teal", "Pink"][INK_COLORS.indexOf(color)] ?? "Custom";
const highlightName = (color) => ["Yellow", "Green", "Blue", "Pink", "Orange"][HIGHLIGHT_COLORS.indexOf(color)] ?? "Custom";

// Steadies a shaky hand: points are pulled toward the pen's path, never rewritten later.
function stabilizeSelect() {
  const select = el("select", { class: "ink-select", "aria-label": "Pen stabilization", title: "Smooths small hand tremors while you draw" },
    [[0, "Stabilize: off"], [0.35, "Stabilize: light"], [0.75, "Stabilize: strong"]].map(([value, text]) => el("option", { value, text })));
  select.value = String(inkSettings.stabilization || 0);
  select.onchange = () => setInk({ stabilization: Number(select.value) });
  return select;
}

function inkToolSwitch(tool, label, key, svg) {
  return el("button", { class: "ink-action", type: "button", title: `${label} (${key})`, onclick: () => setMode(tool) }, [
    el("span", { class: "icon", html: svg }),
    el("span", { text: label }),
  ]);
}

function inkWidths(current, sizes, color, pick) {
  return el("div", { class: "ink-widths", role: "group", "aria-label": "Quick widths" },
    sizes.map(size => el("button", {
      type: "button", title: `${size} px`, "aria-label": `${size} px`,
      "aria-pressed": String(current === size), onclick: () => pick(size),
      style: `--sample: ${size}px; --sample-color: ${color}`,
    })));
}

let adjustingWidth = false;
let penPage = "Ink";
let compactPalette = false;

function togglePalette() {
  compactPalette = !compactPalette;
  renderInkBar();
  $("#inkBar .palette-toggle")?.focus({ preventScroll: true });
}

function inkQuickTools() {
  const activeKey = recentInkKey(currentInkPreset(app.mode));
  const buttons = recentInkPresets().map(preset => {
    const marker = preset.tool === "highlighter";
    const colorName = (marker ? highlightName : inkName)(preset.color);
    const penName = { fountain: "fountain pen", brush: "brush" }[preset.style] ?? "pen";
    const label = `${colorName} ${marker ? "highlighter" : penName}, ${preset.size} px`;
    const key = recentInkKey(preset);
    return el("button", {
      class: "ink-preset", type: "button", title: label, "aria-label": label,
      dataset: { quickInk: key },
      "aria-pressed": String(app.mode === preset.tool && activeKey === key),
      style: `--quick-ink:${marker ? preset.color : displayInk(preset.color)}`,
      onclick: () => {
        applyInkPreset(preset);
        if (app.mode !== preset.tool) setMode(preset.tool);
      },
    }, [$(`#toolbar [data-tool="${marker ? "highlighter" : "pen"}"] svg`).cloneNode(true)]);
  });
  buttons.push(el("button", {
    class: "ink-preset", type: "button", title: "Eraser (E)", "aria-label": "Eraser",
    dataset: { quickInk: "eraser" }, "aria-pressed": String(app.mode === "eraser"),
    onclick: () => setMode("eraser"),
  }, [icon("eraser")]));
  return el("div", { class: "ink-quick-tools", role: "group", "aria-label": "Quick drawing tools" }, buttons);
}

function renderInkBar() {
  const bar = $("#inkBar");
  if (bar.hidden) return;
  const mode = app.mode;
  const parts = [];
  if (mode === "pen") {
    const pages = ["Ink", "Brush", "Options"];
    const tabs = segmented(pages.map(page => [page, page]), penPage, page => {
      penPage = page;
      renderInkBar();
      bar.querySelector(".pen-pages .on").focus({ preventScroll: true });
    });
    tabs.classList.add("pen-pages");
    parts.push(tabs);
    if (penPage === "Ink") parts.push(
      el(
        "div",
        { class: "ink-colors" },
        INK_COLORS.map((color) =>
          el("button", { class: `ink-color${color === inkSettings.color ? " active" : ""}`, style: `--ink:${displayInk(color)}`, title: inkName(color), "aria-label": `${inkName(color)} ink`, "aria-pressed": String(color === inkSettings.color), onclick: () => setInk({ color }), type: "button" }),
        ),
      ),
      customColor(inkSettings.color, (color) => setInk({ color })),
      el("i", { class: "tool-sep" }),
      inkWidths(inkSettings.size, [1.5, 3.5, 7], displayInk(inkSettings.color), size => setInk({ size })),
      sizeSlider(inkSettings.size, 0.6, 16, (size) => setInk({ size }), displayInk(inkSettings.color)),
    );
    if (penPage === "Brush") parts.push(
      segmented(
        [
          ["ballpoint", "Pen", "Even, smooth line"],
          ["fountain", "Fountain", "Tapered; varies with stylus pressure"],
          ["brush", "Brush", "Very expressive, varies with speed"],
        ],
        inkSettings.style,
        (style) => setInk({ style }),
      ),
      stabilizeSelect(),
    );
    if (penPage === "Options") parts.push(
      el("div", { class: "ink-quick" }, [
        inkToolSwitch("highlighter", "Marker", "M", '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 15 9-9 4 4-9 9H5zM13 7l4 4M3 21h10"/></svg>'),
        inkToolSwitch("lasso", "Lasso", "L", '<svg viewBox="0 0 24 24" aria-hidden="true" stroke-dasharray="3 2"><path d="M20 10c0 4-4 7-9 7s-8-2-8-6 4-7 9-7 8 2 8 6z"/><path d="M11 17c0 3 1 4 3 4 1.5 0 2.5-.7 2.5-1.8S15.5 17.5 14 18"/></svg>'),
      ]),
      toggle("Snap shapes", inkSettings.snap, (snap) => setInk({ snap }), "Draw a shape and hold still to straighten it"),
      toggle("Stylus only", !inkSettings.fingerDraws, (stylusOnly) => setInk({ fingerDraws: !stylusOnly }), "Fingers pan and only a stylus draws (palm rejection)"),
      el("span", { class: "ink-hint", text: "Shift + drag for a straight line" }),
    );
  } else if (mode === "highlighter") {
    parts.push(
      el(
        "div",
        { class: "ink-colors" },
        HIGHLIGHT_COLORS.map((color) =>
          el("button", {
            class: `ink-color${color === inkSettings.highlightColor ? " active" : ""}`,
            style: `--ink:${color}`,
            title: highlightName(color),
            "aria-label": `${highlightName(color)} marker`,
            "aria-pressed": String(color === inkSettings.highlightColor),
            onclick: () => setInk({ highlightColor: color }),
            type: "button",
          }),
        ),
      ),
      customColor(inkSettings.highlightColor, (highlightColor) => setInk({ highlightColor })),
      el("i", { class: "tool-sep" }),
      inkWidths(inkSettings.highlightSize, [3, 5, 10], inkSettings.highlightColor, highlightSize => setInk({ highlightSize })),
      sizeSlider(inkSettings.highlightSize, 2, 14, (highlightSize) => setInk({ highlightSize }), inkSettings.highlightColor),
      el("i", { class: "tool-sep" }),
      toggle("Snap lines", inkSettings.snap, (snap) => setInk({ snap }), "Hold at the end of a stroke to straighten it"),
    );
  } else if (mode === "eraser") {
    parts.push(
      segmented(
        [
          ["stroke", "Whole stroke", "Remove entire strokes you touch"],
          ["precise", "Precise", "Erase only what's under the eraser"],
        ],
        inkSettings.eraser,
        (eraser) => setInk({ eraser }),
      ),
      el("i", { class: "tool-sep" }),
      sizeSlider(inkSettings.eraserSize, 4, 60, (eraserSize) => setInk({ eraserSize }), "#9aa0a6"),
      el("i", { class: "tool-sep" }),
      el("button", { class: "ink-action danger", text: "Clear all ink", onclick: () => runCommand("clear-ink"), type: "button" }),
    );
  } else if (mode === "lasso") {
    parts.push(el("span", { class: "ink-hint", text: "Circle ink or cards · drag inside to move · corner to resize · Del deletes" }));
  }
  const drawable = mode === "pen" || mode === "highlighter";
  bar.classList.toggle("condensed", drawable && compactPalette);
  if (drawable) {
    const marker = mode === "highlighter";
    const color = marker ? inkSettings.highlightColor : displayInk(inkSettings.color);
    const size = marker ? inkSettings.highlightSize : inkSettings.size;
    const label = compactPalette ? "Show drawing controls" : "Minimize drawing controls";
    const button = el("button", {
      type: "button", class: "palette-toggle", title: label, "aria-label": label,
      "aria-expanded": String(!compactPalette), onclick: togglePalette,
    }, [
      compactPalette ? el("i", { style: `background:${color}` }) : null,
      compactPalette ? el("span", { text: `${marker ? "Marker" : "Pen"} · ${size} px` }) : null,
      el("span", { class: "icon", html: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>' }),
    ]);
    if (compactPalette) parts.splice(0, parts.length, button);
    else if (!marker) parts[0].append(button);
    else parts.unshift(button);
  }
  if (drawable || mode === "eraser") parts.unshift(inkQuickTools());
  const quickInk = document.activeElement?.dataset.quickInk;
  const focused = bar.contains(document.activeElement)
    ? [...bar.querySelectorAll("button,input,select")].indexOf(document.activeElement) : -1;
  bar.dataset.mode = mode;
  bar.dataset.page = penPage;
  bar.replaceChildren(...parts);
  if (quickInk && focused >= 0) {
    const matching = [...bar.querySelectorAll(".ink-preset")].find(button => button.dataset.quickInk === quickInk);
    (matching ?? bar.querySelector(".ink-preset[aria-pressed='true']"))?.focus({ preventScroll: true });
  } else if (focused >= 0) bar.querySelectorAll("button,input,select")[focused]?.focus({ preventScroll: true });
}

function customColor(value, onPick) {
  const input = el("input", { type: "color", value: /^#[0-9a-f]{6}$/i.test(value) ? value : "#1f2328", title: "Custom colour", "aria-label": "Custom colour" });
  input.addEventListener("input", () => onPick(input.value));
  return el("label", { class: "custom-color", title: "Custom colour" }, [input]);
}

function sizeSlider(value, min, max, onChange, color) {
  const preview = el("i", { class: "size-preview", style: `--ink:${color}` });
  const readout = el("span", { class: "size-value", text: `${Number(value).toFixed(1)} px` });
  const setPreview = (v) => {
    const px = Math.max(2, Math.min(22, v * (app.mode === "highlighter" ? 2 : 1.2)));
    preview.style.width = preview.style.height = `${px}px`;
  };
  setPreview(value);
  const input = el("input", { type: "range", min: String(min), max: String(max), step: "0.1", value: String(value), title: "Stroke size", "aria-label": "Stroke size" });
  input.addEventListener("input", () => {
    setPreview(Number(input.value));
    readout.textContent = `${Number(input.value).toFixed(1)} px`;
    // Replacing a captured range control interrupts the drag.
    for (const button of $("#inkBar").querySelectorAll(".ink-widths button")) {
      button.setAttribute("aria-pressed", String(parseFloat(button.title) === Number(input.value)));
    }
    adjustingWidth = true;
    try { onChange(Number(input.value)); }
    finally { adjustingWidth = false; }
  });
  return el("label", { class: "size-slider" }, [el("span", { class: "size-dot" }, [preview]), input, readout]);
}

function toggle(label, value, onChange, title) {
  const input = el("input", { type: "checkbox", checked: value ? true : null });
  input.addEventListener("change", () => onChange(input.checked));
  return el("label", { class: "ink-toggle", title }, [input, el("span", { text: label })]);
}

function mountZoom() {
  $("#zoomIn").addEventListener("click", () => zoomBy(1.2));
  $("#zoomOut").addEventListener("click", () => zoomBy(1 / 1.2));
  $("#zoomLabel").addEventListener("click", () => setZoom(1));
  $("#fitBtn").addEventListener("click", () => fitBoard({ animate: true }));
  $("#undoBtn").addEventListener("click", () => undo());
  $("#redoBtn").addEventListener("click", () => redo());
}

function renderHistoryButtons() {
  // aria-disabled keeps both buttons reachable with Tab.
  $("#undoBtn").setAttribute("aria-disabled", String(!canUndo()));
  $("#redoBtn").setAttribute("aria-disabled", String(!canRedo()));
}

// -------------------------------------------------------------------- frames

let framePaper = prefs("pagePaper", "ruled");

function mountFrames() {
  $("#addFrameBtn").addEventListener("click", () => {
    const frame = addFrame(framePaper);
    renderFrames();
    select([frame.id]);
  });
  $("#importPdfBtn").addEventListener("click", () => $("#pdfInput").click());
  $("#frameList").addEventListener("click", (event) => {
    const row = event.target.closest("[data-frame]");
    if (!row) return;
    const frame = object(row.dataset.frame);
    if (frame) goToFrame(frame);
  });
  on("panel:open", (id) => {
    if (id === "framesPanel") renderFrames();
  });
  renderPaperPicker();
}

function renderPaperPicker() {
  $("#paperPicker").replaceChildren(
    el("span", { class: "hint", text: "New frame paper" }),
    el(
      "div",
      { class: "paper-options" },
      PAPERS.map(([value, label]) =>
        el("button", {
          class: `paper-swatch${value === framePaper ? " on" : ""}`,
          dataset: { paper: value },
          title: label,
          onclick: () => {
            framePaper = value;
            setPrefs("pagePaper", value);
            renderPaperPicker();
          },
        }, [el("i"), el("span", { text: label })]),
      ),
    ),
  );
}

function renderFrames() {
  const list = $("#frameList");
  if (!list || !state.board) return;
  const all = frames();
  if (!all.length) {
    list.replaceChildren(el("p", { class: "side-empty", text: "No frames yet. Add a frame with paper for writing, or import a PDF to annotate it." }));
    return;
  }
  list.replaceChildren(
    ...all.map((frame, index) => {
      const inside = objectList().filter((o) => o.id !== frame.id && o.type !== "frame" && o.x >= frame.x && o.y >= frame.y && o.x <= frame.x + frame.w && o.y <= frame.y + frame.h);
      const pdf = inside.find((o) => o.type === "image" && o.props?.pdfPage);
      return el("button", { class: "page-row", dataset: { frame: frame.id } }, [
        el("span", { class: "page-thumb", dataset: { paper: frame.props?.paper ?? "none", kind: frame.props?.page ? "page" : "frame" } }, pdf ? [el("img", { src: pdf.props.src, alt: "", loading: "lazy" })] : []),
        el("span", { class: "row-main" }, [
          el("strong", { text: frame.text || `Frame ${index + 1}` }),
          el("small", { text: `${frame.props?.page ? "Paper" : "Frame"} · ${inside.length} card${inside.length === 1 ? "" : "s"}` }),
        ]),
      ]);
    }),
  );
}

// ----------------------------------------------------------------- new board

export function openNewFile() {
  stopEdit();
  closeMenus();
  emit("library:new-board");
}

// ------------------------------------------------------------------- comments

function mountComments() {
  $("#commentList").addEventListener("click", (event) => {
    const button = event.target.closest("[data-act]");
    if (!button) return;
    const threadId = button.closest("[data-thread]").dataset.thread;
    const obj = object(threadId);
    if (!obj) return;
    if (button.dataset.act === "jump") {
      centerOn(obj.x, obj.y);
      select([threadId]);
    } else if (button.dataset.act === "resolve") {
      updateObject(threadId, { props: { ...obj.props, resolved: !obj.props?.resolved } });
    } else if (button.dataset.act === "remove") {
      removeObjects([threadId]);
    } else if (button.dataset.act === "send") {
      const box = button.closest("[data-thread]").querySelector("textarea");
      const text = box.value.trim();
      if (!text) return;
      const thread = [...(obj.props?.thread ?? []), { author: identity().name, color: identity().color, text, at: Date.now() }];
      updateObject(threadId, { props: { ...obj.props, thread } });
      box.value = "";
    }
  });
}

function renderComments() {
  const comments = objectList().filter((o) => o.type === "comment");
  const open = comments.filter((c) => !c.props?.resolved).length;
  $("#commentCount").textContent = open ? String(open) : "";
  $("#commentsBtn").setAttribute("aria-label", `Comments (${open})`);
  const list = $("#commentList");
  // Don't rebuild while someone is typing a reply.
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  if (focused?.value) return;
  const thread = focused?.closest("[data-thread]")?.dataset.thread;
  const control = focused?.dataset.act ? `[data-act="${focused.dataset.act}"]` : "textarea";
  if (!comments.length) {
    list.replaceChildren(el("p", { class: "side-empty", text: "No comments yet." }));
    return;
  }
  list.replaceChildren(
    ...comments.map((comment) => {
      const thread = comment.props?.thread ?? [];
      return el("article", { class: `thread${comment.props?.resolved ? " resolved" : ""}`, dataset: { thread: comment.id } }, [
        el("div", { class: "thread-head" }, [
          el("strong", { text: thread[0]?.author ?? comment.author ?? identity().name }),
          el("time", { text: relativeTime(thread[0]?.at ?? comment.createdAt) }),
          el("button", { class: "mini", dataset: { act: "jump" }, text: "Show", title: "Centre the board on this pin" }),
          el("button", { class: "mini", dataset: { act: "resolve" }, text: comment.props?.resolved ? "Reopen" : "Resolve" }),
          el("button", { class: "mini danger", dataset: { act: "remove" }, text: "×", title: "Delete thread", "aria-label": "Delete thread" }),
        ]),
        ...thread.map((message) =>
          el("div", { class: "thread-message" }, [
            // The person's colour is a mark beside the name; as text it would not always be legible.
            el("span", { class: "msg-author" }, [el("i", { style: message.color ? peerStyle(message.color) : null }), message.author]),
            el("p", { text: message.text }),
          ]),
        ),
        el("div", { class: "thread-reply" }, [
          el("textarea", { rows: "1", "aria-label": thread.length ? "Reply" : "First comment", placeholder: thread.length ? "Reply…" : "Write the first comment…" }),
          el("button", { class: "mini solid", dataset: { act: "send" }, text: "Send" }),
        ]),
      ]);
    }),
  );
  if (thread) list.querySelector(`[data-thread="${CSS.escape(thread)}"] ${control}`)?.focus({ preventScroll: true });
  for (const box of $$("#commentList textarea")) {
    box.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        box.closest("[data-thread]").querySelector("[data-act='send']").click();
      }
    });
  }
}

// --------------------------------------------------------------- panels, menus

/** Where focus goes when a panel closes; some openers live in the closed menu. */
function panelOpener(id) {
  const button = $(`[aria-controls="${id}"]`);
  return button?.checkVisibility?.() === false ? $("#moreBtn") : button;
}

function closeMenus() {
  closeMenu({ refocus: false });
  $("#moreMenu").hidden = true;
  $("#moreBtn").setAttribute("aria-expanded", "false");
}

export function openPanel(id) {
  for (const panel of $$(".panel")) {
    if (panel.id !== id) {
      panel.hidden = true;
      panel.classList.remove("open");
    }
  }
  const panel = $(`#${id}`);
  panel.hidden = false;
  panel.classList.add("open");
  emit("panel:open", id);
}

export function togglePanel(id) {
  const panel = $(`#${id}`);
  if (panel.hidden) openPanel(id);
  else {
    panel.hidden = true;
    panel.classList.remove("open");
  }
}

function toggleOverlay(id) {
  const node = $(`#${id}`);
  if (node.open) closeModal(node);
  else openModal(node);
}

export function confirmSheet(title, body, onConfirm, confirmLabel = "Delete") {
  closeMenus();
  const sheet = $("#confirmOverlay");
  $("#confirmTitle").textContent = title;
  $("#confirmBody").textContent = body;
  const ok = $("#confirmOk");
  ok.textContent = confirmLabel;
  ok.onclick = async () => {
    closeModal(sheet);
    try { await onConfirm(); }
    catch (error) { toast(error.message || "The action failed. Please try again.", "bad"); }
  };
  $("#confirmCancel").onclick = () => closeModal(sheet);
  // Cancel takes focus, so a stray Enter never destroys anything.
  openModal(sheet, { focus: "#confirmCancel", onClose: () => { ok.onclick = null; } });
}

// ------------------------------------------------------------------- commands

async function openRecovery() {
  if (state.serverless) return toast("Start the local server to recover deleted boards.", "warn");
  const dialog = createDialog({ title: "Recently deleted boards", className: "recovery-dialog" });
  const list = el("div", { class: "recovery-list", text: "Loading deleted boards…", role: "status" });
  dialog.append(el("p", { text: "Restore a deleted board with its cards and handwriting." }), list);
  openModal(dialog);
  try {
    const boards = await deletedBoards();
    list.removeAttribute("role");
    list.replaceChildren();
    if (!boards.length) list.textContent = "Nothing has been deleted.";
    for (const board of boards) {
      const restore = el("button", { class: "ghost-btn small", text: "Restore", type: "button", "aria-label": `Restore ${board.name}` });
      restore.onclick = async () => {
        restore.disabled = true;
        try {
          await restoreBoard(board.id);
          closeModal(dialog);
          await switchBoard(board.id);
          toast("Board restored");
        } catch (error) { restore.disabled = false; toast(error.message, "bad"); }
      };
      list.append(el("div", { class: "recovery-row" }, [el("div", {}, [el("strong", { text: board.name }), el("p", { text: `${board.objects} cards · ${board.strokes} strokes` })]), restore]));
    }
  } catch (error) { list.textContent = `Could not load deleted boards: ${error.message}`; }
}

const viewCenter = () => {
  const box = shellRect();
  return screenToWorld(box.left + box.width / 2, box.top + box.height / 2);
};

// Ordered by how often they are needed; `keys` shows the shortcut in the palette.
const COMMANDS = [
  { id: "switch-board", icon: "switch", title: "Switch board", keys: shortcut("Ctrl B"), run: () => emit("switcher:open") },
  { id: "new-board", icon: "plus", title: "New board", keys: shortcut("Ctrl ⇧ N"), run: () => openNewFile() },
  { id: "outline", icon: "plus", title: "Mind map from outline", run: async () => (await import("./outline.js")).openOutline() },
  { id: "paste-flashcards", icon: "plus", title: "Paste flashcards from spreadsheet", run: async () => (await import("./paste-cards.js")).pasteCards() },
  { id: "study-quiz", icon: "plus", title: "Quiz from flashcards", run: async () => (await import("./study-quiz.js")).openStudyQuiz() },
  { id: "study-deck", icon: "download", title: "Download offline flashcards", run: async () => {
    const { studyDeckHtml } = await import("./study-deck.js");
    const html = studyDeckHtml(state.board);
    if (!html) return toast("Paste flashcards first", "warn");
    download(slug(state.board.name) + "-flashcards.html", html, "text/html;charset=utf-8");
  } },
  { id: "insert", icon: "plus", title: "Insert cards", keys: "I", run: () => emit("library:open") },
  { id: "add-portal", icon: "portal", title: "Add a portal to another board", keys: "O", run: () => createObjectAt("portal", viewCenter()) },
  { id: "add-window", icon: "window", title: "Add a window into another board", keys: "W", run: () => createObjectAt("window", viewCenter()) },
  ...DIRECT_COMMANDS,
  { id: "customize-toolbar", icon: "sliders", title: "Customize toolbar", run: () => emit("settings:open", "canvas") },
  { id: "theme", icon: "theme", title: "Switch theme: Paper / Studio", run: () => setTheme(activeTheme() === "studio" ? "paper" : "studio") },
  { id: "settings", icon: "settings", title: "Settings", keys: shortcut("Ctrl ,"), run: () => emit("settings:open") },
  { id: "add-frame", icon: "page", title: "Add a paper frame", run: () => addFrame(framePaper) },
  { id: "insert-image", icon: "image", title: "Insert image", run: () => $("#imageInput").click() },
  { id: "import-pdf", icon: "upload", title: "Import PDF to annotate", run: () => $("#pdfInput").click() },
  { id: "share", icon: "share", title: "Share this board", run: () => openShare() },
  { id: "copy-link", icon: "link", title: "Copy link to this board", run: () => copyBoardLink(state.board.id) },
  { id: "frames", icon: "pages", title: "Show frames", keys: "⇧ G", run: () => openPanel("framesPanel") },
  { id: "overview", icon: "list", title: "Board overview: find a card or frame", run: () => togglePanel("overviewPanel") },
  { id: "fit", icon: "fit", title: "Fit board to screen", keys: "⇧ 1", run: () => fitBoard({ animate: true }) },
  { id: "present", icon: "play", title: "Start presentation", keys: "⇧ P", run: () => startPresentation() },
  { id: "comments", icon: "comment", title: "Open comments", keys: "⇧ C", run: () => openPanel("commentsPanel") },
  { id: "assistant", icon: "sparkle", title: "Open assistant", keys: "⇧ A", run: () => openPanel("aiPanel") },
  { id: "star-board", icon: "star", title: "Star or unstar this board", run: () => toggleStar(state.board.id) },
  { id: "print", icon: "print", title: "Print / save as PDF", keys: shortcut("Ctrl P"), run: () => printFrames() },
  { id: "python-card", icon: "code", title: "Add a Python card", run: () => createObjectAt("code", viewCenter(), { lang: "python", text: "# Press Run to try it\nimport math\nmath.sqrt(2)" }) },
  { id: "js-card", icon: "code", title: "Add a JavaScript card", run: () => createObjectAt("code", viewCenter(), { lang: "javascript" }) },
  {
    id: "run-selected",
    icon: "play",
    title: "Run selected code cards",
    keys: shortcut("Ctrl ↵"),
    run: () => {
      const ids = [...app.selection].filter((id) => object(id)?.type === "code");
      if (!ids.length) return toast("Select a code card first");
      for (const id of ids) runCodeObject(id);
    },
  },
  {
    id: "run-all",
    icon: "play",
    title: "Run every code card on this board",
    run: () => {
      const ids = objectList().filter((o) => o.type === "code").map((o) => o.id);
      for (const id of ids) runCodeObject(id);
      toast(ids.length ? `Running ${ids.length} card${ids.length === 1 ? "" : "s"}` : "No code cards here");
    },
  },
  { id: "team", icon: "users", title: "People: follow a collaborator", run: () => togglePanel("teamPanel") },
  { id: "session", icon: "users", title: "Session tools: timer, voting, reactions, pointer", run: () => openPanel("sessionPanel") },
  { id: "select-all", icon: "select", title: "Select everything", keys: shortcut("Ctrl A"), run: selectAll },
  { id: "rename-me", icon: "user", title: "Change my name", run: () => openNameSheet() },
  { id: "help", icon: "help", title: "Show shortcuts", keys: "?", run: () => toggleOverlay("helpOverlay") },
  { id: "export-json", icon: "download", title: "Export board as JSON", run: () => download(`${slug(state.board.name)}.quanta.json`, JSON.stringify(state.board, null, 2)) },
  {
    id: "copy-markdown",
    icon: "duplicate",
    title: "Copy board as Markdown",
    run: async () => {
      const text = await fetch(`/api/boards/${state.board.id}/markdown`).then((r) => r.text()).catch(() => null);
      const ok = text && (await copyText(text));
      toast(ok ? "Board copied as Markdown" : "Could not copy — is the server running?", ok ? "" : "bad");
    },
  },
  { id: "import-json", icon: "upload", title: "Import a board file", run: () => $("#importInput").click() },
  {
    id: "duplicate-board",
    icon: "duplicate",
    title: "Duplicate this board",
    run: async () => {
      const copy = await importBoard(`${state.board.name} copy`, state.board);
      await switchBoard(copy.id);
      fitBoard();
      toast("Board duplicated");
    },
  },
  { id: "recover-board", icon: "restore", title: "Recently deleted boards", run: () => openRecovery() },
  {
    id: "clear-ink",
    icon: "eraser",
    title: "Erase all ink",
    run: () => {
      const count = clearAllInk();
      toast(count ? shortcut(`Erased ${count} strokes · Ctrl+Z to undo`) : "No ink on this board");
    },
  },
  {
    id: "delete-board",
    icon: "trash",
    title: "Delete this board",
    run: () =>
      confirmSheet(`Delete “${state.board.name}”?`, "The board moves to Recently deleted boards. You can restore it from the board menu.", async () => {
        const id = state.board.id;
        await deleteBoard(id);
        await openDefaultBoard();
        toast("Board deleted");
      }),
  },
  ...["dots", "grid", "graph", "lines", "blank"].map((bg) => ({ id: `bg-${bg}`, icon: "background", title: `Background: ${bg}`, run: () => setBoardSettings({ background: bg }) })),
];

// Commands that change a board are refused politely for a view-only guest.
const EDIT_COMMANDS = new Set(["outline", "paste-flashcards", "new-board", "add-portal", "add-window", "add-frame", "insert-image", "import-pdf", "python-card", "js-card", "run-selected", "run-all", "import-json", "duplicate-board", "clear-ink", "delete-board", "recover-board"]);
for (const command of COMMANDS) {
  if (!EDIT_COMMANDS.has(command.id) && !command.id.startsWith("bg-")) continue;
  const run = command.run;
  command.run = () => (refuseEdit() ? undefined : run());
}

export function runCommand(id) {
  const command = COMMANDS.find((c) => c.id === id);
  if (command) command.run();
}

function mountPalette() {
  const overlay = $("#palette");
  const input = $("#paletteInput");
  const list = $("#paletteList");
  let items = [];
  let active = 0;

  const close = () => closeModal(overlay);
  const has = (text, words) => {
    const lower = text.toLowerCase();
    return words.every((word) => lower.includes(word));
  };
  // Only the two affected rows change, so arrowing and hovering stay instant.
  const setActive = (index) => {
    const last = list.querySelector(".palette-item.active");
    last?.classList.remove("active");
    last?.setAttribute("aria-selected", "false");
    active = index;
    const node = list.querySelector(`[data-index="${index}"]`);
    node?.classList.add("active");
    node?.setAttribute("aria-selected", "true");
    node?.scrollIntoView({ block: "nearest" });
    if (node) input.setAttribute("aria-activedescendant", node.id);
    else input.removeAttribute("aria-activedescendant");
  };
  const run = (item) => {
    if (!item) return;
    close();
    item.run();
  };

  const render = () => {
    const words = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const recent = prefs("recentBoards", []);
    const rank = (id) => { const i = recent.indexOf(id); return i < 0 ? Infinity : i; };
    const boards = state.workspace.boards
      .filter((b) => b.id !== state.board?.id && has(b.name, words))
      .toSorted((a, b) => rank(a.id) - rank(b.id) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, words.length ? 8 : 4)
      .map((b) => ({ icon: "board", label: b.name, hint: relativeTime(b.updatedAt), run: () => switchBoard(b.id) }));
    const commands = COMMANDS.filter((c) => has(c.title, words))
      .slice(0, words.length ? 12 : 10)
      .map((c) => ({ icon: c.icon, label: c.title, keys: c.keys, run: c.run }));
    const frameItems = words.length
      ? frames().filter((f) => has(f.text || "", words)).slice(0, 6).map((f) => ({ icon: "page", label: f.text || "Frame", hint: "frame", run: () => goToFrame(f) }))
      : [];
    const tools = words.length
      ? Object.entries(TOOL_KEYS).filter(([, tool]) => has(`${tool} tool`, words)).map(([key, tool]) => ({ icon: "edit", label: `${tool[0].toUpperCase()}${tool.slice(1)} tool`, keys: key.toUpperCase(), run: () => setMode(tool) }))
      : [];
    const sections = words.length
      ? [["Actions", commands], ["Boards", boards], ["Frames", frameItems], ["Tools", tools]]
      : [["Recent boards", boards], ["Actions", commands]];
    items = [];
    const children = [];
    for (const [heading, group] of sections) {
      if (!group.length) continue;
      const options = [];
      for (const item of group) {
        options.push(el("button", { class: "palette-item", type: "button", role: "option", id: `palette-option-${items.length}`, tabindex: "-1", "aria-selected": "false", dataset: { index: String(items.length) } }, [
          el("span", { class: "palette-icon", "aria-hidden": "true" }, [icon(item.icon ?? "open")]),
          el("span", { class: "palette-label", text: item.label }),
          item.keys ? el("kbd", { text: item.keys }) : el("small", { text: item.hint ?? "" }),
        ]));
        items.push(item);
      }
      children.push(el("div", { role: "group", "aria-label": heading }, [el("div", { class: "palette-group", role: "presentation", text: heading }), ...options]));
    }
    if (!items.length) children.push(el("p", { class: "palette-empty", text: `Nothing matches “${input.value.trim()}”.` }));
    list.replaceChildren(...children);
    setActive(0);
  };

  input.addEventListener("input", render);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      run(items[active]);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length) setActive((active + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
    }
  });
  list.addEventListener("pointermove", (event) => {
    const row = event.target.closest("[data-index]");
    if (row && Number(row.dataset.index) !== active) setActive(Number(row.dataset.index));
  });
  list.addEventListener("click", (event) => {
    const row = event.target.closest("[data-index]");
    if (row) run(items[Number(row.dataset.index)]);
  });
  on("palette:open", () => {
    closeMenus();
    input.value = "";
    openModal(overlay, { focus: input });
    render();
  });
}

// ------------------------------------------------------------------- overlays

const SHORTCUTS = [
  ["V / H / Space", "Select · pan · pan while held"],
  ["Scroll · pinch", "Zoom"],
  ["P  M  E  L", "Pen, marker, eraser, lasso"],
  ["Draw, then hold", "Snap to a line, circle, rectangle, triangle, or arrow"],
  ["Pen barrel button", "Erase while held"],
  ["N  T  R  A  G", "Note, text, shape, arrow, frame"],
  ["O  W", "Portal or window into another board · double-click to go"],
  ["F  Y  C  K", "Math, plot, code, comment"],
  ["I", "Insert cards"],
  ["Tab / Enter on a mind node", "Add a child / sibling · Shift+Enter collapses"],
  ["Z", "Laser pointer"],
  ["Double-click", "Edit a card"],
  ["Enter / Esc", "Edit the selected card / stop editing"],
  ["Ctrl+Enter", "Run the selected code card"],
  ["Drag empty space", "Marquee select · Shift adds"],
  ["Arrows", "Nudge selection · Shift for 10×"],
  ["Ctrl+D · Ctrl+C/X/V", "Duplicate · copy, cut, paste"],
  ["Delete", "Delete selection or lassoed ink"],
  ["Ctrl+Z / Ctrl+Shift+Z", "Undo / redo (only your own changes)"],
  ["Shift+1 / 2 / 0", "Fit board / zoom to selection / zoom to 100%"],
  ["Ctrl+G · Ctrl+Shift+G", "Group · ungroup"],
  ["Ctrl+Arrow · Tab", "Add a connected card · add a sibling"],
  ["Type on a card", "Start editing it"],
  ["Alt+drag · Shift+drag", "Drag a copy · keep to one axis or proportion"],
  ["Ctrl (while dragging)", "Switch off snapping"],
  ["Right-click", "Actions for what is under the pointer"],
  ["Ctrl+K", "Command palette"],
  ["Ctrl+B", "Switch board · tap B again to cycle, release Ctrl to open"],
  ["Ctrl+,", "Settings"],
  ["Shift+G / P / C / A", "Frames, present, comments, assistant"],
  ["Ctrl+Shift+N", "New board"],
  ["?", "This list"],
];

function mountOverlays() {
  $("#shortcutGrid").replaceChildren(...SHORTCUTS.flatMap(([keys, what]) => [el("kbd", { text: shortcut(keys) }), el("span", { text: shortcut(what) })]));
  const notes = "Notes and text understand Markdown and LaTeX (<code>$x^2$</code>, <code>$$\\int f$$</code>). Math cards evaluate and typeset each line.";
  const where = () => (demo || state.serverless
    ? "Boards are saved in this browser."
    : account.enabled
      ? "Boards are saved as files on your Quanta server."
      : "Boards are saved as JSON files on the computer running Quanta: <code>~/.quanta/data</code> for an installed copy, <code>./data</code> from a clone, or <code>QUANTA_DATA</code>.");
  const paint = () => { $("#helpNote").innerHTML = `${notes} ${where()}`; };
  paint();
  on("workspace", paint);
}

// ------------------------------------------------------------------ clipboard

function pastePoint() {
  const box = shellRect();
  const pointer = app.pointer;
  if (pointer && pointer.x >= box.left && pointer.x <= box.right && pointer.y >= box.top && pointer.y <= box.bottom) return screenToWorld(pointer.x, pointer.y);
  return viewCenter();
}

function mountClipboard() {
  document.addEventListener("pointermove", (event) => {
    app.pointer = { x: event.clientX, y: event.clientY };
  });
  document.addEventListener("paste", async (event) => {
    if (document.querySelector("dialog[open]")) return;
    if (event.target.matches("input, textarea")) return;
    if (refuseEdit()) { event.preventDefault(); return; }
    const items = [...(event.clipboardData?.items ?? [])];
    const files = items.filter((item) => item.kind === "file").map((item) => item.getAsFile()).filter(Boolean);
    const at = pastePoint();
    if (files.length) {
      event.preventDefault();
      await addFiles(files, at);
      return;
    }
    const text = event.clipboardData?.getData("text/plain");
    if (text && clipboard.length && text === clipboard.text) return pasteObjects();
    if (text) {
      const looksLikeCode = /[;{}]\s*$|^\s*(def |import |from |const |let |function |class )/m.test(text) && text.includes("\n");
      const obj = looksLikeCode
        ? createObjectAt("code", at, { text, lang: /^\s*(def |import |from |print\()/m.test(text) ? "python" : "javascript", edit: false })
        : addObject({ type: text.length > 160 ? "text" : "note", x: at.x - 110, y: at.y - 85, text, props: text.length > 160 ? {} : { color: "yellow" } });
      select([obj.id]);
    } else if (clipboard.length) pasteObjects();
  });
}

function pasteObjects() {
  // Pasted cards that were grouped stay grouped with each other, never with the originals.
  const sources = regroupCopies(clipboard.map((source) => structuredClone(source)), () => uid("g"));
  const copies = transact(() => sources.map((source) => addObject({ ...source, id: uid(source.type.slice(0, 2)), x: source.x + 36, y: source.y + 36 })));
  clipboard = copies.map((c) => structuredClone(c));
  clipboard.text = copiedText(clipboard);
  select(copies.map((c) => c.id));
  toast(`Pasted ${copies.length} card${copies.length === 1 ? "" : "s"}`);
}

const copiedText = (objects) => objects.map((o) => o.text).filter(Boolean).join("\n\n") || "(quanta cards)";

async function addFiles(files, at) {
  if (refuseEdit()) return;
  let offset = 0;
  for (const file of files) {
    const point = { x: at.x + offset, y: at.y + offset };
    if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) await importPdf(file);
    else if (file.type.startsWith("image/")) await insertImage(file, point);
    else if (/\.json$/i.test(file.name)) await importBoardFile(file);
    else toast(`Can't add ${file.name} — images, PDFs, and board files only`, "warn");
    offset += 32;
  }
}

function mountDrop() {
  const shell = $("#canvasShell");
  const hint = $("#dropHint");
  let depth = 0;
  shell.addEventListener("dragenter", (event) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    depth += 1;
    hint.hidden = false;
  });
  shell.addEventListener("dragleave", () => {
    depth = Math.max(0, depth - 1);
    if (!depth) hint.hidden = true;
  });
  shell.addEventListener("dragover", (event) => {
    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
  });
  shell.addEventListener("drop", async (event) => {
    depth = 0;
    hint.hidden = true;
    const files = [...(event.dataTransfer.files ?? [])];
    if (!files.length) return;
    event.preventDefault();
    await addFiles(files, screenToWorld(event.clientX, event.clientY));
  });
}

// ------------------------------------------------------------------ shortcuts

function mountKeys() {
  document.addEventListener("keydown", (event) => {
    if (handleLibraryKeys(event)) return;
    if (document.querySelector("dialog[open]")) return;
    const typing = event.target.matches("input, textarea, select, [contenteditable='true']");
    const mod = event.ctrlKey || event.metaKey;
    // A control reached with the keyboard keeps its own Space and Enter.
    if ((event.key === " " || event.key === "Enter") && !mod && event.target.matches("button:focus-visible, a:focus-visible, summary:focus-visible")) return;

    if (event.key === " " && !typing) {
      app.spacePan = true;
      document.body.classList.add("space-pan");
      event.preventDefault();
    }

    if (mod && event.key.toLowerCase() === "k") {
      event.preventDefault();
      emit("palette:open");
      return;
    }
    if (mod && !event.shiftKey && event.key.toLowerCase() === "b") {
      event.preventDefault();
      emit("switcher:open", { hold: true });
      return;
    }
    if (mod && event.key === ",") {
      event.preventDefault();
      emit("settings:open");
      return;
    }
    if (mod && event.shiftKey && event.key.toLowerCase() === "n") {
      event.preventDefault();
      openNewFile();
      return;
    }
    if (event.key === "Escape") {
      stopEdit();
      closeMenus();
      for (const node of $$(".panel:not([hidden]), .overlay:not([hidden])")) {
        if (node.contains(document.activeElement)) panelOpener(node.id)?.focus();
        if (node.id === "presentOverlay") emit("present:stop");
        node.hidden = true;
        node.classList.remove("open");
      }
      clearSelection();
      clearInkSelection();
      if (app.mode !== "select" && !typing) setMode("select");
      return;
    }
    if (typing) return;

    if (mod && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && event.key.toLowerCase() === "y") {
      event.preventDefault();
      redo();
      return;
    }
    if (mod && event.key.toLowerCase() === "s") {
      event.preventDefault();
      flushSave();
      toast("Saved — boards save automatically as you work");
      return;
    }
    if (mod && event.key.toLowerCase() === "p") {
      event.preventDefault();
      printFrames();
      return;
    }
    if (mod && event.key.toLowerCase() === "a") {
      event.preventDefault();
      if (app.mode !== "select") setMode("select");
      selectAll();
      return;
    }
    if (mod && event.key.toLowerCase() === "d") {
      event.preventDefault();
      if (inkSelection()) {
        duplicateInkSelection();
        return;
      }
      if (!app.selection.size) return;
      const copies = duplicateObjects([...app.selection]);
      select(copies.map((c) => c.id));
      return;
    }
    if (mod && ["c", "x"].includes(event.key.toLowerCase())) {
      if (!app.selection.size) return;
      clipboard = [...app.selection].map((id) => structuredClone(object(id))).filter(Boolean);
      clipboard.text = copiedText(clipboard);
      copyText(clipboard.text);
      if (event.key.toLowerCase() === "x") {
        removeObjects([...app.selection]);
        clearSelection();
      }
      toast(`${clipboard.length} card${clipboard.length === 1 ? "" : "s"} ${event.key.toLowerCase() === "x" ? "cut" : "copied"}`);
      return;
    }
    if (mod && event.key === "Enter") {
      runCommand("run-selected");
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      const ink = deleteInkSelection();
      if (ink) return toast(shortcut(`${ink} item${ink === 1 ? "" : "s"} deleted · Ctrl+Z to undo`));
      if (app.selection.size) {
        const count = removeObjects([...app.selection]);
        clearSelection();
        toast(shortcut(`${count} card${count === 1 ? "" : "s"} deleted · Ctrl+Z to undo`));
      }
      return;
    }
    if (event.key === "Enter" && app.selection.size === 1) {
      event.preventDefault();
      startEdit([...app.selection][0]);
      return;
    }
    if (event.key.startsWith("Arrow") && app.selection.size && !mod) {
      event.preventDefault();
      const step = event.shiftKey ? 10 : 1;
      const dx = (event.key === "ArrowRight" ? step : 0) - (event.key === "ArrowLeft" ? step : 0);
      const dy = (event.key === "ArrowDown" ? step : 0) - (event.key === "ArrowUp" ? step : 0);
      moveSelection(dx, dy);
      return;
    }
    if (event.key === "?" || (event.key === "/" && event.shiftKey)) {
      toggleOverlay("helpOverlay");
      return;
    }
    if (mod || event.altKey) return;
    if (event.shiftKey && event.key.toLowerCase() === "p") return startPresentation();
    if (event.shiftKey && event.key.toLowerCase() === "c") return togglePanel("commentsPanel");
    if (event.shiftKey && event.key.toLowerCase() === "a") return togglePanel("aiPanel");
    if (event.shiftKey && event.key.toLowerCase() === "g") return togglePanel("framesPanel");
    if (event.key === "1" || event.key === "!") return event.shiftKey ? fitBoard() : setZoom(1);
    if (event.key === "0") return fitBoard();
    if (event.key === "[" || event.key === "]") {
      const delta = event.key === "]" ? 1 : -1;
      if (app.mode === "pen") setInk({ size: Math.max(0.6, Math.min(16, inkSettings.size + delta)) });
      else if (app.mode === "highlighter") setInk({ highlightSize: Math.max(2, Math.min(14, inkSettings.highlightSize + delta)) });
      else if (app.mode === "eraser") setInk({ eraserSize: Math.max(4, Math.min(60, inkSettings.eraserSize + delta * 4)) });
      return;
    }

    const tool = TOOL_KEYS[event.key.toLowerCase()];
    if (tool && !event.shiftKey) setMode(tool);
  });

  document.addEventListener("keyup", (event) => {
    if (event.key === " ") {
      app.spacePan = false;
      document.body.classList.remove("space-pan");
    }
  });

  window.addEventListener("blur", () => {
    app.spacePan = false;
    document.body.classList.remove("space-pan");
  });
}

export { createObjectAt, selectionBounds };
