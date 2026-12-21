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
  on,
  PEER_COLORS,
  peerStyle,
  prefs,
  relativeTime,
  setIdentity,
  setPrefs,
  slug,
  toast,
  uid,
  UNNAMED,
} from "./core.js";
import {
  addObject,
  addStrokes,
  insertCopies,
  transact,
  boardSettings,
  canRedo,
  canUndo,
  historyDescription,
  undoCurrentEntry,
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
  removeObjects,
  renameBoard,
  setBoardSettings,
  state,
  undo,
  updateObject,
} from "./doc.js";
import {
  applyInkPreset,
  clearAllInk,
  clearInkSelection,
  currentInkPreset,
  deleteInkSelection,
  duplicateInkSelection,
  HIGHLIGHT_COLORS,
  INK_COLORS,
  inkSelection,
  selectInk,
  inkSettings,
  recentInkKey,
  recentInkPresets,
  setInk,
} from "./ink.js";
import { canNavigateView, navigateView, rememberView, openSavedViews, savedViews, visitView } from "./saved-views.js";
import { findCards, indexCards } from "./card-search.js";
import { activeTheme, displayInk, setTheme } from "./theme.js";
import { clearSelection, createObjectAt, moveSelection, PAPERS, select, selectAll, selectionBounds, startEdit, stopEdit, updateSelectionUI } from "./objects.js";
import { setMode, toggleStickyTool } from "./canvas.js";
import { addPage, goToPage, importPdf, insertImage, pages, printPages, TEMPLATES, templateDoc } from "./notebook.js";
import { runCodeObject } from "./run.js";
import { mountWorkshop, openWorkshop } from "./workshop.js";
import { startPresentation } from "./present.js";
import { closeMenu, openMenu, closeModal, createDialog, openModal, trapTab } from "./dialog.js";
import { account } from "./account.js";
import { icon } from "./icons.js";
import { isNotebook } from "../../shared/document-kind.js";
import { mountSidebar, switchBoard, toggleStar } from "./sidebar.js";
import { copyBoardLink, openShare } from "./share.js";
import { openDefaultBoard } from "./screens.js";
import { folderPicker } from "./folders.js";

export { switchBoard };
import { centerOn, followView, contentBounds, viewportWorldRect, fitBoard, fitRect, screenToWorld, setZoom, shellRect, view, zoomBy } from "./view.js";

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
};

let clipboard = null;

export function mountUi() {
  let cacheWarningShown = false;
  on("cache:failed", () => {
    if (cacheWarningShown) return;
    cacheWarningShown = true;
    toast("Local recovery storage is unavailable. Keep the server running and export a board copy.", "warn");
  });
  on("rename:failed", ({ name, message }) => toast(`Couldn’t rename to “${name}”: ${message}`, "bad"));
  on("recovery:pending", () => toast("Recovered local edits. They will sync when the server is available."));
  mountSidebar();
  mountTopbar();
  mountTools();
  mountZoom();
  mountWorkshop();
  mountComments();
  mountPages();
  mountTemplates();
  mountPalette();
  mountOverlays();
  mountKeys();
  mountClipboard();
  mountDrop();

  on("board:opened", () => {
    closeMenus();
    renderTopbar();
    commentDrafts.clear();
    renderedComments = "";
    commentFilter = "all";
    renderComments();
    if (!$("#pagesPanel").hidden) renderPages();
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
  on("history", () => {
    dismissUndo?.();
    dismissUndo = null;
    renderHistoryButtons();
  });
  on("selection:delete", deleteSelection);
  on("canvas:menu", canvasMenu);
  let pagesTimer = null;
  on("doc:changed", () => {
    renderHistoryButtons();
    clearTimeout(pagesTimer);
    pagesTimer = setTimeout(() => {
      renderComments();
      if (!$("#pagesPanel").hidden) renderPages();
    }, 200);
  });
  on("settings", renderBackgroundChoices);
  on("mode", renderToolState);
  on("selection:fit", fitSelection);
  on("ink:settings", () => {
    if (!updatingInkInput) renderInkBar();
  });
  on("ink:recent", renderInkBar);
  document.addEventListener("pointerdown", event => {
    if ($("#inkBar").classList.contains("expanded") && !event.target.closest("#inkBar")) expandInkOptions(false);
  });
  on("theme", renderInkBar);
  on("ink:snapped", (shape) => toast(`Snapped to ${shape}`));
  on("identity", renderMe);
  on("comment:new", (id) => {
    commentFilter = "all";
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

/** First run: ask for a name once the workspace is actually on screen. */
export function promptName() {
  // Names only matter to collaborators, and the website demo has none. Invited
  // guests are asked too (accounts already have a name).
  if (!demo && !prefs("identity:named")) openNameSheet();
}

// --------------------------------------------------------------------- topbar

function mountTopbar() {
  const name = $("#boardName");
  name.addEventListener("change", () => {
    renameBoard(state.board.id, name.value.trim() || "Untitled board").catch((error) => toast(error.message, "bad"));
  });
  name.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") name.blur();
  });

  $("#commentsBtn").addEventListener("click", () => togglePanel("commentsPanel"));
  $("#pagesBtn").addEventListener("click", () => togglePanel("pagesPanel"));
  $("#aiBtn").addEventListener("click", () => togglePanel("aiPanel"));
  $("#presentBtn").addEventListener("click", () => startPresentation());
  $("#shareBtn").addEventListener("click", () => openShare());
  $("#helpBtn").addEventListener("click", () => toggleOverlay("helpOverlay"));
  for (const button of $$("#moreMenu [data-command]")) {
    const command = COMMANDS.find(item => item.id === button.dataset.command);
    if (command?.icon) button.prepend(icon(command.icon));
  }
  const menuButtons = () => $$("#moreMenu button:not(:disabled)").filter(button => button.getClientRects().length);
  $("#moreBtn").addEventListener("click", (event) => {
    event.stopPropagation();
    const menu = $("#moreMenu");
    const open = menu.hidden;
    closeMenus();
    menu.hidden = !open;
    $("#moreBtn").setAttribute("aria-expanded", String(open));
    if (open) {
      menu.scrollTop = 0;
      menuButtons()[0]?.focus({ preventScroll: true });
    }
  });
  // The menu moves to <body> on phones, so it listens for itself.
  $("#moreMenu").addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      const buttons = menuButtons();
      const index = buttons.indexOf(document.activeElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : (index + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
      return;
    }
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
    // Phone layout: header buttons that don't fit are reached from here.
    const proxy = event.target.closest("[data-proxy]")?.dataset.proxy;
    if (proxy) {
      closeMenus();
      $(`#${proxy}`).click();
      return;
    }
    // These open a panel themselves; the menu only needs to get out of the way.
    if (event.target.closest("#overviewBtn, #boardLinksBtn, #notesToolsBtn")) return closeMenus();
    const command = event.target.closest("[data-command]")?.dataset.command;
    if (!command) return;
    closeMenus();
    runCommand(command);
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
    ].map(([value, label]) => el("button", { class: `bg-choice${current === value ? " on" : ""}`, dataset: { bg: value, kind: value }, "aria-pressed": String(current === value), title: label, text: label })),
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
    if (node._color !== peer.color) node.style.setProperty("--peer", (node._color = peer.color));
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
    if (button.id === "stickyToolBtn") {
      const locked = toggleStickyTool();
      toast(locked ? "Tool stays active after each use" : "Tool returns to Select after each use");
      renderToolState();
      return;
    }
    setMode(button.dataset.tool);
  });
  $("#inkBar").addEventListener("pointerdown", (event) => event.stopPropagation());
}

function renderToolState() {
  $$("#toolbar .tool:not(.more-tool)").forEach((button) => {
    const active = button.dataset.tool === app.mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(button.id === "stickyToolBtn" ? Boolean(app.stickyTool) : active));
  });
  $("#stickyToolBtn").classList.toggle("on", Boolean(app.stickyTool));
  const inking = ["pen", "highlighter", "eraser", "lasso"].includes(app.mode);
  $("#inkBar").hidden = !inking;
  if (inking) renderInkBar();
  else expandInkOptions(false);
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

function inkQuickTools() {
  const activeKey = recentInkKey(currentInkPreset(app.mode));
  const buttons = recentInkPresets().map(preset => {
    const marker = preset.tool === "highlighter";
    const colorName = (marker ? highlightName : inkName)(preset.color);
    const penName = { fountain: "fountain pen", brush: "brush" }[preset.style] ?? "pen";
    const label = `${colorName} ${marker ? "highlighter" : penName}, ${preset.size} px`;
    const key = recentInkKey(preset);
    return el("button", {
      class: "ink-quick", type: "button", title: label, "aria-label": label,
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
    class: "ink-quick", type: "button", title: "Eraser (E)", "aria-label": "Eraser",
    dataset: { quickInk: "eraser" }, "aria-pressed": String(app.mode === "eraser"),
    onclick: () => setMode("eraser"),
  }, [icon("eraser")]));
  return el("div", { class: "ink-quick-tools", role: "group", "aria-label": "Quick drawing tools" }, buttons);
}

// Do not replace native sliders and colour pickers during their input event.
let updatingInkInput = false;
function updateInkInput(change, value) {
  updatingInkInput = true;
  try { change(value); }
  finally { updatingInkInput = false; }
}

function expandInkOptions(expanded) {
  const bar = $("#inkBar");
  if (bar.classList.contains("expanded") === expanded) return;
  bar.classList.toggle("expanded", expanded);
  bar.querySelector(".ink-options")?.setAttribute("aria-expanded", String(expanded));
  bar.scrollTop = 0;
}

function renderInkBar() {
  const bar = $("#inkBar");
  if (bar.hidden) return;
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "Drawing tools");
  const mode = app.mode;
  if (bar.dataset.mode !== mode) {
    bar.dataset.mode = mode;
    expandInkOptions(false);
    bar.scrollLeft = 0;
  }
  const parts = [];
  if (mode === "pen") {
    parts.push(
      el(
        "div",
        { class: "ink-colors", role: "group", "aria-label": "Ink colours" },
        INK_COLORS.map((color) =>
          el("button", { class: `ink-color${color === inkSettings.color ? " active" : ""}`, style: `--ink:${displayInk(color)}`, title: inkName(color), "aria-label": `${inkName(color)} ink`, "aria-pressed": String(color === inkSettings.color), onclick: () => setInk({ color }), type: "button" }),
        ),
      ),
      customColor(inkSettings.color, (color) => setInk({ color })),
      el("i", { class: "tool-sep" }),
      sizeSlider(inkSettings.size, 0.6, 16, (size) => setInk({ size }), displayInk(inkSettings.color)),
      el("i", { class: "tool-sep" }),
      segmented(
        [
          ["ballpoint", "Pen", "Even, smooth line — like Miro's pen"],
          ["fountain", "Fountain", "Tapered; varies with stylus pressure"],
          ["brush", "Brush", "Very expressive, varies with speed"],
        ],
        inkSettings.style,
        (style) => setInk({ style }),
      ),
      el("i", { class: "tool-sep" }),
      toggle("Snap shapes", inkSettings.snap, (snap) => setInk({ snap }), "Draw a shape and hold still to straighten it"),
      toggle("Finger draws", inkSettings.fingerDraws, (fingerDraws) => setInk({ fingerDraws }), "Off: fingers pan and only a stylus draws (palm rejection)"),
    );
  } else if (mode === "highlighter") {
    parts.push(
      el(
        "div",
        { class: "ink-colors", role: "group", "aria-label": "Ink colours" },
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
  if (mode !== "lasso") {
    const color = mode === "pen" ? displayInk(inkSettings.color) : inkSettings.highlightColor;
    const label = mode === "eraser" ? "Eraser options" : "Colours and options";
    const trigger = el("button", {
      type: "button", class: "ink-options", title: label, "aria-label": label,
      "aria-expanded": String(bar.classList.contains("expanded")),
      onclick: () => expandInkOptions(!bar.classList.contains("expanded")),
    }, [mode === "eraser" ? null : el("i", { style: `background:${color}` }), icon("sliders")]);
    parts.unshift(inkQuickTools(), trigger);
  }
  const quickInk = document.activeElement?.dataset.quickInk;
  const focused = bar.contains(document.activeElement)
    ? [...bar.querySelectorAll("button,input")].indexOf(document.activeElement) : -1;
  bar.replaceChildren(...parts);
  if (quickInk && focused >= 0) {
    const matching = [...bar.querySelectorAll(".ink-quick")].find(button => button.dataset.quickInk === quickInk);
    (matching ?? bar.querySelector(".ink-quick[aria-pressed='true']"))?.focus({ preventScroll: true });
  } else if (focused >= 0) bar.querySelectorAll("button,input")[focused]?.focus({ preventScroll: true });
}

function customColor(value, onPick) {
  const input = el("input", { type: "color", value: /^#[0-9a-f]{6}$/i.test(value) ? value : "#1f2328", title: "Custom colour", "aria-label": "Custom colour" });
  input.addEventListener("input", () => {
    updateInkInput(onPick, input.value);
    const bar = $("#inkBar");
    const color = app.mode === "pen" ? displayInk(input.value) : input.value;
    bar.querySelector(".size-preview").style.setProperty("--ink", color);
    bar.querySelector(".ink-options i").style.background = color;
    const palette = app.mode === "pen" ? INK_COLORS : HIGHLIGHT_COLORS;
    input.parentElement.classList.toggle("active", !palette.includes(input.value));
    for (const [index, swatch] of bar.querySelectorAll(".ink-color").entries()) {
      const active = palette[index] === input.value;
      swatch.classList.toggle("active", active);
      swatch.setAttribute("aria-pressed", String(active));
    }
  });
  input.addEventListener("change", renderInkBar);
  const palette = app.mode === "pen" ? INK_COLORS : HIGHLIGHT_COLORS;
  return el("label", { class: palette.includes(value) ? "custom-color" : "custom-color active", title: "Custom colour" }, [input]);
}

function sizeSlider(value, min, max, onChange, color) {
  const preview = el("i", { class: "size-preview", style: `--ink:${color}` });
  const widths = app.mode === "eraser" ? [8, 24, 48] : app.mode === "highlighter" ? [4, 8, 14] : [1, 2, 4, 8];
  const input = el("input", { type: "range", min: String(min), max: String(max), step: "0.2", value: String(value), title: "Stroke size", "aria-label": "Stroke size" });
  const readout = el("button", { class: "size-value", type: "button" });
  const nextWidth = () => widths.find(width => width > Number(input.value)) ?? widths[0];
  const setPreview = (v) => {
    const px = Math.max(2, Math.min(22, v * (app.mode === "highlighter" ? 2 : 1.2)));
    preview.style.width = preview.style.height = `${px}px`;
    input.setAttribute("aria-valuetext", `${v} pixels`);
    readout.textContent = `${v.toFixed(1)} px`;
    readout.title = `Next preset: ${nextWidth()} px`;
    readout.setAttribute("aria-label", `Stroke width ${v} pixels. Switch to ${nextWidth()} pixels`);
  };
  setPreview(Number(value));
  input.addEventListener("input", () => {
    setPreview(Number(input.value));
    updateInkInput(onChange, Number(input.value));
  });
  readout.onclick = () => {
    input.value = String(nextWidth());
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  return el("div", { class: "size-slider" }, [el("span", { class: "size-dot" }, [preview]), input, readout]);
}

function toggle(label, value, onChange, title) {
  const input = el("input", { type: "checkbox", checked: value ? true : null });
  input.addEventListener("change", () => onChange(input.checked));
  return el("label", { class: "ink-toggle", title }, [input, el("span", { text: label })]);
}

function mountZoom() {
  const options = $("#zoomOptions");
  options.onclick = () => openMenu(options, [
    canNavigateView() && { label: "Previous view", run: () => navigateView() },
    canNavigateView(true) && { label: "Next view", run: () => navigateView(true) },
    (canNavigateView() || canNavigateView(true)) && "-",
    { label: "Fit board", icon: "fit", run: fitBoard },
    { label: "Zoom to selection", icon: "fit", run: fitSelection },
    { label: "Saved views", icon: "star", run: () => openSavedViews(confirmSheet) },
    "-",
    ...[25, 50, 100, 150, 200, 400].map(percent => ({
      label: percent + "%", run: () => setZoom(percent / 100),
    })),
  ], { label: "Zoom and saved views" });
  $("#zoomIn").addEventListener("click", () => zoomBy(1.2));
  $("#zoomOut").addEventListener("click", () => zoomBy(1 / 1.2));
  $("#zoomLabel").addEventListener("click", () => setZoom(1));
  $("#fitBtn").addEventListener("click", fitBoard);
  $("#exitFocus").addEventListener("click", () => emit("canvas:focus"));
  $("#undoBtn").addEventListener("click", () => undo());
  $("#redoBtn").addEventListener("click", () => redo());
}

let dismissUndo = null;

function offerUndo(message) {
  const revert = undoCurrentEntry();
  if (!revert) return toast(message);
  dismissUndo = toast(message, "", { label: "Undo", run: () => {
    if (revert()) $("#canvasShell").focus({ preventScroll: true });
  } });
}

function duplicateSelection() {
  if (inkSelection()) return duplicateInkSelection();
  if (!app.selection.size) return;
  const copies = duplicateObjects([...app.selection]);
  select(copies.map(c => c.id));
}

function canvasMenu({ x, y, point }) {
  if (!state.board || document.body.classList.contains("presenting")) return;
  closeMenus();
  const selection = inkSelection() || app.selection.size;
  const single = !inkSelection() && app.selection.size === 1 ? object([...app.selection][0]) : null;
  const add = (type, label, icon) => ({ label, icon, run: () => {
    setMode("select");
    createObjectAt(type, point);
  } });
  const items = selection ? [
    single && ["note", "text", "math", "plot", "code", "shape"].includes(single.type) &&
      { label: "Edit", icon: "edit", run: () => startEdit(single.id) },
    { label: "Zoom to selection", icon: "fit", run: fitSelection },
    { label: "Duplicate", icon: "duplicate", run: duplicateSelection },
    "-",
    { label: "Delete", icon: "trash", danger: true, run: deleteSelection },
  ] : [
    add("note", "Sticky note", "cards"), add("text", "Text", "edit"),
    add("math", "Math card", "page"), add("code", "Code card", "code"),
    add("frame", "Frame", "pages"), "-",
    { label: "Find on board", icon: "list", run: () => openPanel("overviewPanel") },
    { label: "Fit board", icon: "fit", run: fitBoard },
  ];
  openMenu($("#canvasShell"), items, { label: selection ? "Selection actions" : "Canvas actions", point: { x, y } });
}

function deleteSelection() {
  const mixed = deleteInkSelection();
  const count = mixed || removeObjects([...app.selection]);
  if (!count) return;
  clearSelection();
  offerUndo(`${count} ${mixed ? "item" : "card"}${count === 1 ? "" : "s"} deleted`);
}

function renderHistoryButtons() {
  // aria-disabled keeps both buttons reachable with Tab.
  for (const [id, label, keys, available] of [["undoBtn", "Undo", "Ctrl+Z", canUndo()], ["redoBtn", "Redo", "Ctrl+Shift+Z", canRedo()]]) {
    const button = $("#" + id);
    const description = available ? historyDescription(id === "redoBtn") : "";
    const text = description ? `${label} · ${description}` : label;
    button.setAttribute("aria-disabled", String(!available));
    button.setAttribute("aria-label", text);
    button.title = `${text} (${keys})`;
  }
}

// --------------------------------------------------------------------- pages

let pagePaper = prefs("pagePaper", "ruled");

function mountPages() {
  const filter = $("#frameFilter");
  const list = $("#pageList");
  filter.oninput = () => { list.scrollTop = 0; renderPages(); };
  on("board:opened", () => { filter.value = ""; });
  $("#pagesPanel").addEventListener("keydown", event => {
    if (event.isComposing || (event.target !== filter && !list.contains(event.target))) return;
    const row = event.target.closest("[data-frame]");
    const first = list.querySelector("[data-frame]");
    if (event.key === "Enter" && !row) {
      event.preventDefault();
      first?.click();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "ArrowDown") (row ? row.nextElementSibling : first)?.focus();
      else (row?.previousElementSibling ?? filter).focus();
    }
  });
  $("#addPageBtn").addEventListener("click", () => {
    filter.value = "";
    const page = addPage(pagePaper);
    renderPages();
    select([page.id]);
  });
  $("#importPdfBtn").addEventListener("click", () => $("#pdfInput").click());
  $("#pageList").addEventListener("click", (event) => {
    const row = event.target.closest("[data-frame]");
    if (!row) return;
    const frame = object(row.dataset.frame);
    if (!frame) return;
    if (app.following) toggleFollow(app.following);
    rememberView();
    goToPage(frame);
    list.querySelector("[aria-current]")?.removeAttribute("aria-current");
    row.setAttribute("aria-current", "page");
    if (matchMedia("(max-width: 760px)").matches) {
      togglePanel("pagesPanel");
      $("#canvasShell").focus({ preventScroll: true });
    }
  });
  on("panel:open", (id) => {
    if (id === "pagesPanel") {
      filter.value = "";
      renderPages();
      if (matchMedia("(pointer: fine)").matches) filter.focus();
    }
  });
  renderPaperPicker();
}

function renderPaperPicker() {
  $("#paperPicker").replaceChildren(
    el("span", { class: "hint", text: "New page paper" }),
    el(
      "div",
      { class: "paper-options" },
      PAPERS.map(([value, label]) =>
        el("button", {
          class: `paper-swatch${value === pagePaper ? " on" : ""}`,
          dataset: { paper: value },
          "aria-pressed": String(value === pagePaper),
          title: label,
          onclick: () => {
            pagePaper = value;
            setPrefs("pagePaper", value);
            renderPaperPicker();
            $("#paperPicker [aria-pressed=true]")?.focus({ preventScroll: true });
          },
        }, [el("i"), el("span", { text: label })]),
      ),
    ),
  );
}

function renderPages() {
  const list = $("#pageList");
  if (!list || !state.board) return;
  const frames = pages();
  const query = $("#frameFilter").value.trim().toLowerCase();
  const current = list.querySelector("[aria-current]")?.dataset.frame;
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.frame : null;
  const matches = frames.map((frame, i) => ({ frame, number: i + 1, title: frame.text || `Frame ${i + 1}` }))
    .filter(({ title, number }) => !query || title.toLowerCase().includes(query) || String(number) === query);
  $("#frameTotal").textContent = query ? `${matches.length} / ${frames.length}` : String(frames.length);
  if (!matches.length) {
    list.replaceChildren(el("p", { class: "side-empty", text: frames.length
      ? "No matching pages or frames. Try another title or page number."
      : "No pages yet. Add a page for handwriting, or import a PDF to annotate it." }));
    return;
  }
  // Imported PDFs can have hundreds of pages. Only scan cards in each vertical band.
  const cards = objectList().filter(o => o.type !== "frame").sort((a, b) => a.y - b.y);
  const rows = matches.map(({ frame, title, number }) => {
    let lo = 0, hi = cards.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cards[mid].y < frame.y) lo = mid + 1;
      else hi = mid;
    }
    let count = 0, pdf;
    for (let i = lo; i < cards.length && cards[i].y <= frame.y + frame.h; i++) {
      const card = cards[i];
      if (card.x < frame.x || card.x > frame.x + frame.w) continue;
      if (!pdf && card.type === "image" && card.props?.pdfPage) pdf = card;
      count++;
    }
    const row = el("button", { class: "page-row", type: "button", dataset: { frame: frame.id } }, [
      el("span", { class: "page-number", text: String(number) }),
      el("span", { class: "page-thumb", dataset: { paper: frame.props?.paper ?? "none", kind: frame.props?.page ? "page" : "frame" } }, pdf ? [el("img", { src: pdf.props.src, alt: "", loading: "lazy" })] : []),
      el("span", { class: "row-main" }, [
        el("strong", { text: title, title }),
        el("small", { text: `${frame.props?.page ? "Page" : "Frame"} · ${count} card${count === 1 ? "" : "s"}` }),
      ]),
    ]);
    if (current === frame.id) row.setAttribute("aria-current", "page");
    return row;
  });
  list.replaceChildren(...rows);
  if (focused) (rows.find(row => row.dataset.frame === focused) ?? $("#frameFilter")).focus({ preventScroll: true });
}

// ----------------------------------------------------------------- templates

function mountTemplates() {
  const dialog = $("#templateOverlay");
  const close = $("#templateClose");
  const status = $("#templateStatus");
  const error = $("#templateError");
  let pending = false;
  let created = null;
  let previousFocus = null;
  let openedBoard = false;
  const where = { select: $("#templateFolder"), input: $("#templateFolderName") };
  const filters = $("#templateFilters");
  const groups = { examples: ["cafe", "team"], canvas: ["blank", "code"], writing: ["notebook", "cornell"], grid: ["math", "physics", "dots"] };
  const filterTemplates = (key) => {
    for (const button of $$("#templateFilters button")) button.setAttribute("aria-pressed", String(button.dataset.filter === key));
    for (const card of $$("#templateGrid button")) card.hidden = key !== "all" && !groups[key].includes(card.dataset.template);
  };
  filters?.addEventListener("click", event => {
    const key = event.target.closest("button")?.dataset.filter;
    if (key && !pending) filterTemplates(key);
  });
  const folder = folderPicker({ field: $("#templateFolderField"), ...where, onEnter: () => {
    const first = $$("#templateGrid button").find(card => !card.hidden);
    first?.focus();
  } });
  const busy = (on) => {
    close.disabled = where.select.disabled = where.input.disabled = on;
    for (const button of $$("#templateGrid button, #templateFilters button")) button.disabled = on;
  };
  const dismiss = () => { if (!pending) dialog.close(); };
  close.addEventListener("click", dismiss);
  dialog.addEventListener("cancel", (event) => { if (pending) event.preventDefault(); });
  dialog.addEventListener("close", () => {
    if (!openedBoard && previousFocus?.isConnected) previousFocus.focus();
  });
  // Native modality makes the board inert; stop bubbling shortcuts and paste
  // events as document handlers can otherwise still change the board.
  dialog.addEventListener("keydown", (event) => {
    event.stopPropagation();
    trapTab(event, dialog);
  });
  dialog.addEventListener("paste", (event) => event.stopPropagation());
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dismiss(); });
  dialog.addEventListener("template:open", () => {
    previousFocus = document.activeElement;
    openedBoard = false;
    folder.reset();
    if (filters) filterTemplates("all");
    error.hidden = true;
    dialog.showModal();
    $("#templateGrid button").focus();
  });
  $("#templateGrid").replaceChildren(
    ...TEMPLATES.map((template) =>
      el("button", { class: "template-card", dataset: { template: template.id } }, [
        el("span", { class: "template-art", dataset: { template: template.id } }),
        el("strong", { text: template.name }),
        el("small", { text: template.hint }),
      ]),
    ),
  );
  $("#templateGrid").addEventListener("click", async (event) => {
    const card = event.target.closest("[data-template]");
    if (!card || pending) return;
    const template = TEMPLATES.find((t) => t.id === card.dataset.template);
    if (!template) return;
    pending = true;
    dialog.setAttribute("aria-busy", "true");
    error.hidden = true;
    status.textContent = "Creating and opening your board…";
    let refocus = null;
    try {
      // The folder is read before the controls are disabled.
      const choosing = folder.resolve();
      busy(true);
      dialog.focus();
      const folderId = await choosing;
      // If opening failed after creation, retry that board rather than creating
      // a second copy when the same template is selected again.
      if (created?.template !== template.id || created.folderId !== folderId) {
        created = null;
        const board = await createBoard(template.id === "blank" ? "Untitled board" : template.name, folderId, templateDoc(template.id));
        created = { template: template.id, folderId, board };
      }
      await switchBoard(created.board.id);
      if (state.board?.id !== created.board.id) throw new Error("The new board is not available yet.");
      fitBoard();
      created = null;
      openedBoard = true;
      dialog.close();
      if (template.id === "cafe" || template.id === "team") {
        const study = template.id === "cafe", exampleId = state.board.id;
        toast(study ? "Six Spanish flashcards ready" : "Six ideas ready to vote on", "", {
          label: study ? "Start quiz" : "Open workshop",
          run: () => { if (state.board?.id === exampleId) runCommand(study ? "study-quiz" : "workshop"); },
        });
      }
      if (template.id === "blank") {
        $("#boardName").focus();
        $("#boardName").select();
      }
    } catch (cause) {
      refocus = cause?.field ?? null;
      error.textContent = refocus ? cause.message : `${created ? "Could not open the board. Select the same template to retry." : "Could not create the board. Select a template to retry."} ${cause?.message ?? "Please try again."}`;
      error.hidden = false;
    } finally {
      pending = false;
      dialog.removeAttribute("aria-busy");
      status.textContent = "";
      busy(false);
      if (dialog.open) (refocus ?? card.closest("button"))?.focus();
    }
  });
}

export function openNewFile() {
  closeMenus();
  const box = createDialog({ title: "Create something new", className: "narrow new-file-dialog" });
  const option = (name, glyph, detail, run) => el("button", { type: "button", class: "new-file-option", onclick: () => { closeModal(box); run(); } }, [
    el("span", { class: "new-file-symbol" }, [icon(glyph)]),
    el("span", {}, [el("strong", { text: name }), el("small", { text: detail })]),
  ]);
  box.append(
    option("Board", "board", "An endless canvas for ideas, diagrams, maths and code. Start blank or from a template.", openTemplates),
    option("Notebook", "notebook", "Pages with paper styles and PDF annotation.", () => emit("notebook:new")),
  );
  openModal(box, { focus: ".new-file-option" });
}

export function openTemplates() {
  const dialog = $("#templateOverlay");
  if (dialog.open) return;
  stopEdit();
  closeMenus();
  app.spacePan = false;
  document.body.classList.remove("space-pan");
  dialog.dispatchEvent(new Event("template:open"));
}

// ------------------------------------------------------------------- comments

let commentFilter = "all";
const commentDrafts = new Map();
let renderedComments = "";

function mountComments() {
  for (const button of $$("[data-comments]")) {
    button.addEventListener("click", () => {
      commentFilter = button.dataset.comments;
      renderComments();
      $("#commentList").scrollTop = 0;
    });
  }
  $("#commentList").addEventListener("input", event => {
    if (!event.target.matches("textarea")) return;
    const id = event.target.closest("[data-thread]").dataset.thread;
    if (event.target.value) commentDrafts.set(id, event.target.value);
    else commentDrafts.delete(id);
  });
  $("#commentList").addEventListener("click", (event) => {
    const button = event.target.closest("[data-act]");
    if (!button) return;
    const threadId = button.closest("[data-thread]").dataset.thread;
    const obj = object(threadId);
    if (!obj) return;
    if (button.dataset.act === "jump") {
      if (matchMedia("(max-width: 760px)").matches) togglePanel("commentsPanel");
      if (app.following) toggleFollow(app.following);
      rememberView();
      centerOn(obj.x + obj.w / 2, obj.y + obj.h / 2, Math.max(view.zoom, 0.8));
      select([threadId]);
      if ($("#commentsPanel").hidden) $("#canvasShell").focus({ preventScroll: true });
    } else if (button.dataset.act === "resolve") {
      updateObject(threadId, { props: { ...obj.props, resolved: !obj.props?.resolved } });
    } else if (button.dataset.act === "remove") {
      confirmSheet("Delete thread?", "This removes the pin and all its replies.", () => {
        if (object(threadId) === obj) {
          removeObjects([threadId]);
          commentDrafts.delete(threadId);
        } else {
          toast(object(threadId) ? "This thread changed. Review it before deleting." : "This thread was already removed.", "warn");
        }
      });
    } else if (button.dataset.act === "send") {
      const box = button.closest("[data-thread]").querySelector("textarea");
      const text = box.value.trim();
      if (!text) return;
      const thread = [...(obj.props?.thread ?? []), { author: identity().name, color: identity().color, text, at: Date.now() }];
      updateObject(threadId, { props: { ...obj.props, thread } });
      commentDrafts.delete(threadId);
      box.value = "";
      box.blur();
      renderComments();
      [...$$("#commentList textarea")].find(node => node.closest("[data-thread]").dataset.thread === threadId)?.focus();
    }
  });
}

function renderComments() {
  const comments = objectList().filter((o) => o.type === "comment");
  const open = comments.filter((c) => !c.props?.resolved).length;
  $("#commentCount").textContent = open ? String(open) : "";
  $("#commentsBtn").setAttribute("aria-label", `Comments (${open})`);
  const list = $("#commentList");
  const counts = { all: comments.length, open, resolved: comments.length - open };
  for (const button of $$("[data-comments]")) {
    button.setAttribute("aria-pressed", String(commentFilter === button.dataset.comments));
    button.querySelector("span").textContent = counts[button.dataset.comments];
  }
  const visible = comments.filter(c => commentFilter === "all" || Boolean(c.props?.resolved) === (commentFilter === "resolved"));
  // Unrelated ink and card edits should never disturb a reply or keyboard focus.
  const key = JSON.stringify([commentFilter, comments.length, visible.map(c => [c.id, c.props?.resolved, c.props?.thread])]);
  if (key === renderedComments) return;
  renderedComments = key;
  const focused = document.activeElement;
  const replying = list.contains(focused) && focused.matches("textarea") ? focused.closest("[data-thread]").dataset.thread : null;
  if (!visible.length) {
    list.replaceChildren(el("p", { class: "side-empty", role: "status", text: !comments.length ? "No comments yet." : commentFilter === "open" ? "All threads resolved." : "No resolved threads yet." }));
    return;
  }
  list.replaceChildren(
    ...visible.map((comment) => {
      const thread = comment.props?.thread ?? [];
      return el("article", { class: `thread${comment.props?.resolved ? " resolved" : ""}`, dataset: { thread: comment.id } }, [
        el("div", { class: "thread-head" }, [
          el("strong", { text: comment.props?.resolved ? "Resolved" : "Open" }),
          el("time", { text: relativeTime(thread[0]?.at ?? comment.createdAt) }),
          el("button", { class: "mini", dataset: { act: "jump" }, text: "Show", title: "Centre the board on this pin" }),
          el("button", { class: "mini", dataset: { act: "resolve" }, text: comment.props?.resolved ? "Reopen" : "Resolve" }),
          el("button", { class: "mini danger", dataset: { act: "remove" }, text: "×", title: "Delete thread", "aria-label": "Delete thread" }),
        ]),
        ...thread.map((message) =>
          el("div", { class: "thread-message" }, [
            // The person's colour is a mark beside the name; as text it would not always be legible.
            el("span", { class: "msg-author" }, [el("i", { style: message.color ? `--peer:${message.color}` : null }), message.author]),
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
  for (const box of $$("#commentList textarea")) {
    const threadId = box.closest("[data-thread]").dataset.thread;
    box.value = commentDrafts.get(threadId) ?? "";
    if (replying === threadId) {
      box.focus({ preventScroll: true });
      box.setSelectionRange(focused.selectionStart, focused.selectionEnd);
    }
    box.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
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
  else if (id === "helpOverlay" && !matchMedia("(pointer: coarse)").matches) openModal(node, { focus: $("#shortcutSearch") });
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

let recoveryRestore = null;

async function openRecovery() {
  if (state.serverless) return toast("Start the local server to recover deleted boards.", "warn");
  if ($(".recovery-dialog[open]")) return;
  const dialog = createDialog({ title: "Recently deleted boards", className: "recovery-dialog" });
  const filter = el("input", { class: "text-input", type: "search", placeholder: "Filter deleted boards", "aria-label": "Filter deleted boards", disabled: true });
  const status = el("p", { class: "recovery-status", role: "status" });
  const error = el("p", { class: "form-error", role: "alert" });
  const list = el("ul", { class: "recovery-list" });
  const retry = el("button", { class: "ghost-btn small", type: "button", text: "Retry", hidden: true });
  dialog.append(filter, status, error, retry, list);
  let boards = [];
  const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

  function render() {
    const query = filter.value.trim().toLocaleLowerCase();
    const matches = boards.filter((board) => board.name.toLocaleLowerCase().includes(query));
    status.textContent = matches.length
      ? `${matches.length} of ${boards.length} deleted`
      : boards.length ? "No deleted boards match your search." : "Nothing has been deleted.";
    list.replaceChildren(...matches.map((board) => {
      const kind = board.kind === "notebook" ? "Notebook" : "Board";
      const counts = [`${board.objects} ${board.objects === 1 ? "card" : "cards"}`, `${board.strokes} ${board.strokes === 1 ? "stroke" : "strokes"}`];
      if (kind === "Notebook") counts.unshift(`${board.pages} ${board.pages === 1 ? "page" : "pages"}`);
      const deleted = new Date(board.deletedAt);
      const time = Number.isFinite(deleted.getTime())
        ? el("time", { datetime: deleted.toISOString(), text: `Deleted ${dateFormat.format(deleted)}` })
        : null;
      const restore = el("button", { class: "ghost-btn small", text: "Restore", type: "button", "aria-label": `Restore ${board.name}` });
      restore.onclick = async () => {
        if (recoveryRestore) return;
        error.textContent = "";
        filter.disabled = true;
        for (const button of $$("button", list)) button.disabled = true;
        restore.textContent = "Restoring…";
        try {
          recoveryRestore = restoreBoard(board.id);
          await recoveryRestore;
        } catch (failure) {
          if (dialog.open) {
            error.textContent = `Could not restore ${board.name}. ${failure.message}`;
            filter.disabled = false;
            for (const button of $$("button", list)) button.disabled = false;
            restore.textContent = "Restore";
            restore.focus();
          }
          return;
        } finally {
          recoveryRestore = null;
        }
        toast(`Restored ${board.name}`);
        if (!dialog.open) return;
        closeModal(dialog);
        try { await switchBoard(board.id); }
        catch (failure) { toast(`Could not open ${board.name}. ${failure.message}`, "bad"); }
      };
      return el("li", { class: "recovery-row" }, [
        el("div", {}, [
          el("strong", { text: board.name }),
          el("p", { text: [kind, ...counts].join(" · ") }),
          time,
        ]),
        restore,
      ]);
    }));
  }

  async function load() {
    const focusFilter = document.activeElement === retry;
    retry.hidden = true;
    filter.disabled = true;
    error.textContent = "";
    status.textContent = "Loading deleted boards…";
    try {
      await recoveryRestore?.catch(() => {});
      if (!dialog.open) return;
      boards = await deletedBoards();
      if (!dialog.open) return;
      filter.disabled = !boards.length;
      render();
      if (focusFilter && boards.length && document.activeElement === document.body) filter.focus();
    } catch (failure) {
      if (!dialog.open) return;
      status.textContent = "";
      error.textContent = `Could not load deleted boards. ${failure.message}`;
      retry.hidden = false;
    }
  }

  filter.addEventListener("input", render);
  retry.addEventListener("click", load);
  openModal(dialog);
  await load();
}

const viewCenter = () => {
  const box = shellRect();
  return screenToWorld(box.left + box.width / 2, box.top + box.height / 2);
};

// Ordered by how often they are needed; `keys` shows the shortcut in the palette.
const COMMANDS = [
  { id: "switch-board", icon: "switch", title: "Switch board", keys: "Ctrl B", run: () => emit("switcher:open") },
  { id: "new-notebook", icon: "notebook", title: "New notebook file…", run: () => emit("notebook:new") },
  { id: "new-board", icon: "plus", title: "New file…", keys: "Ctrl ⇧ N", run: () => openNewFile() },
  { id: "add-portal", icon: "portal", title: "Add a portal to another board", keys: "O", run: () => createObjectAt("portal", viewCenter()) },
  { id: "add-window", icon: "window", title: "Add a window into another board", keys: "W", run: () => createObjectAt("window", viewCenter()) },
  { id: "canvas-focus", icon: "fit", title: "Toggle focus mode", keys: "⇧ F", run: () => emit("canvas:focus") },
  { id: "customize-toolbar", icon: "sliders", title: "Customize toolbar", run: () => emit("settings:open", "toolbar") },
  { id: "theme", icon: "theme", title: "Switch theme: Paper / Studio", run: () => setTheme(activeTheme() === "studio" ? "paper" : "studio") },
  { id: "settings", icon: "settings", title: "Settings", keys: "Ctrl ,", run: () => emit("settings:open") },
  { id: "add-page", icon: "page", title: "Add a notebook page", run: () => addPage(pagePaper) },
  { id: "outline-map", icon: "link", title: "Mind map from outline", run: async () => {
    try {
      const { openOutline } = await import("./outline.js");
      openOutline();
    } catch (error) { toast("Could not open mind map. " + error.message, "bad"); }
  } },
  { id: "insert-image", icon: "image", title: "Insert image", run: () => $("#imageInput").click() },
  { id: "import-pdf", icon: "upload", title: "Import PDF to annotate", run: () => $("#pdfInput").click() },
  { id: "share", icon: "share", title: "Share this board", run: () => openShare() },
  { id: "copy-link", icon: "link", title: "Copy link to this board", run: () => copyBoardLink(state.board.id) },
  { id: "pages", icon: "pages", title: "Show pages", keys: "⇧ G", run: () => openPanel("pagesPanel") },
  { id: "related-boards", icon: "link", title: "Related boards · find or add connections", run: () => openPanel("linksPanel") },
  { id: "overview", icon: "list", title: "Board overview: find a card or frame", run: () => togglePanel("overviewPanel") },
  { id: "workshop", icon: "share", title: "Workshop timer and voting", run: openWorkshop },
  { id: "saved-views", icon: "star", title: "Saved views · save or manage a view", run: () => openSavedViews(confirmSheet) },
  { id: "fit-selection", icon: "fit", title: "Zoom to selection", keys: "⇧ 2", run: fitSelection },
  { id: "fit", icon: "fit", title: "Fit board to screen", keys: "⇧ 1", run: fitBoard },
  { id: "present", icon: "play", title: "Start presentation", keys: "⇧ P", run: () => startPresentation() },
  { id: "comments", icon: "comment", title: "Open comments", keys: "⇧ C", run: () => openPanel("commentsPanel") },
  { id: "assistant", icon: "sparkle", title: "Open AI tutor and board assistant", keys: "⇧ A", run: () => openPanel("aiPanel") },
  { id: "star-board", icon: "star", title: "Star or unstar this board", run: () => toggleStar(state.board.id) },
  { id: "print", icon: "print", title: "Print / save pages as PDF", keys: "Ctrl P", run: () => printPages() },
  { id: "python-card", icon: "code", title: "Add a Python card", run: () => createObjectAt("code", viewCenter(), { lang: "python", text: "# Python — Ctrl+Enter to run\nimport math\nmath.sqrt(2)" }) },
  { id: "js-card", icon: "code", title: "Add a JavaScript card", run: () => createObjectAt("code", viewCenter(), { lang: "javascript" }) },
  {
    id: "run-selected",
    icon: "play",
    title: "Run selected code cards",
    keys: "Ctrl ↵",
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
  { id: "recognize-text", icon: "recognize", title: "Recognize handwriting or scan text (OCR)", run: () => emit("notes:recognize") },
  { id: "board-audio", icon: "mic", title: "Audio recordings and transcripts", run: () => emit("notes:audio") },
  { id: "study-quiz", icon: "cards", title: "Quiz from flashcards", run: async () => {
    try {
      const { openStudyQuiz } = await import("./study-quiz.js");
      openStudyQuiz();
    } catch (error) { toast("Could not open quiz. " + error.message, "bad"); }
  } },
  { id: "paste-flashcards", icon: "cards", title: "Paste flashcards from spreadsheet", run: () => emit("notes:paste-cards") },
  { id: "study-cards", icon: "cards", title: "Study flashcards on this board", run: () => emit("notes:study") },
  { id: "notes-tools", icon: "edit", title: "Writing & learning tools", run: () => emit("notes:tools") },
  { id: "team", icon: "users", title: "People: follow a collaborator", run: () => togglePanel("teamPanel") },
  { id: "select-all", icon: "select", title: "Select everything", keys: "Ctrl A", run: selectAll },
  { id: "rename-me", icon: "user", title: "Change my name", run: () => openNameSheet() },
  { id: "help", icon: "help", title: "Show shortcuts", keys: "?", run: () => toggleOverlay("helpOverlay") },
  { id: "study-deck", icon: "download", title: "Download offline flashcards", run: async () => {
    const board = state.board;
    if (!board) return;
    try {
      const { studyDeckHtml } = await import("./study-deck.js");
      const html = studyDeckHtml(board);
      if (!html) return toast("Add a flashcard with a question and answer first.", "warn");
      download(`${slug(board.name)}-flashcards.html`, html, "text/html;charset=utf-8");
    } catch (error) { toast("Flashcard export failed. " + error.message, "bad"); }
  } },
  { id: "export-markdown", icon: "download", title: "Export notes as Markdown", run: async () => {
    const board = state.board;
    if (!board) return;
    try {
      const { boardMarkdown } = await import("./markdown-export.js");
      download(`${slug(board.name)}.md`, boardMarkdown(board), "text/markdown;charset=utf-8");
    } catch (error) {
      toast("Markdown export failed. " + error.message, "bad");
    }
  } },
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
      if (count) offerUndo(`Erased ${count} stroke${count === 1 ? "" : "s"}`);
      else toast("No ink on this board");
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

export function runCommand(id) {
  const command = COMMANDS.find((c) => c.id === id);
  if (command) command.run();
}

let dismissJump;
on("board:opened", () => dismissJump?.());
on("view:jump", () => {
  dismissJump?.();
  // Never leave an invisible selection armed for Delete after navigation.
  clearInkSelection();
  clearSelection();
});

export function jumpToCard(id) {
  const card = object(id);
  if (!card) return toast("This card is no longer on the board");
  clearInkSelection();
  setMode("select");
  if (app.following) toggleFollow(app.following);
  rememberView();
  const zoom = view.zoom;
  const boardId = state.board?.id;
  fitRect({ x: card.x, y: card.y, r: card.x + card.w, b: card.y + card.h }, 80, Math.min(1.2, Math.max(zoom, 0.7)));
  dismissJump = toast("Showing search result", "", { label: "Go back", run: () => {
    if (state.board?.id !== boardId) return;
    navigateView();
  } });
  select([id]);
  $("#canvasShell").focus({ preventScroll: true });
}

function mountPalette() {
  const find = $("#boardFind");
  find.onclick = () => emit("palette:open");
  if (/Mac|iPhone|iPad/.test(navigator.platform)) find.querySelector("kbd").textContent = "⌘ K";
  let index;
  on("doc:changed", () => { index = null; });
  on("board:opened", () => { index = null; });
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
      .map((b) => ({ icon: isNotebook(b) ? "notebook" : "board", label: b.name, hint: relativeTime(b.updatedAt), run: () => switchBoard(b.id) }));
    const commands = COMMANDS.filter((c) => has(c.title, words))
      .slice(0, words.length ? 12 : 10)
      .map((c) => ({ icon: c.icon, label: c.title, keys: c.keys, run: c.run }));
    const frames = words.length
      ? pages().filter((f) => has(f.text || "", words)).slice(0, 6).map((f) => ({ icon: "page", label: f.text || "Frame", hint: f.props?.page ? "page" : "frame", run: () => goToPage(f) }))
      : [];
    const tools = words.length
      ? Object.entries(TOOL_KEYS).filter(([, tool]) => has(`${tool} tool`, words)).map(([key, tool]) => ({ icon: "edit", label: `${tool[0].toUpperCase()}${tool.slice(1)} tool`, keys: key.toUpperCase(), run: () => setMode(tool) }))
      : [];
    const cards = words.length ? findCards(index ??= indexCards(objectList()), words).map(card => ({
      icon: ["image", "code", "comment", "portal"].includes(card.type) ? card.type : "cards",
      label: card.label, hint: card.type, run: () => jumpToCard(card.id),
    })) : [];
    const boardId = state.board?.id;
    const views = boardId ? savedViews(boardId).filter(v => has(v.name, words)).slice(0, words.length ? 6 : 3)
      .map(v => ({ icon: "fit", label: v.name, hint: "saved view", run: () => visitView(boardId, v) })) : [];
    const sections = words.length
      ? [["Actions", commands], ["Boards", boards], ["Saved views", views], ["On this board", cards], ["Pages", frames], ["Tools", tools]]
      : [["Recent boards", boards], ["Saved views", views], ["Actions", commands]];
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
    if (event.isComposing) return;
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
    openModal(overlay, { focus: input, onClose: () => { index = null; } });
    render();
  });
}

// ------------------------------------------------------------------- overlays

const SHORTCUTS = {
  "Move around": [
    ["V", "Select"], ["H", "Pan"], ["Space", "Pan while held"], ["Scroll / pinch", "Zoom"],
    ["Shift+1 / 0", "Fit board"], ["Shift+2", "Zoom to selection"], ["1", "Reset zoom to 100%"],
    ["Shift+F", "Toggle focus mode"], ["Ctrl+F", "Find on board or in notebook"],
  ],
  "Draw and write": [
    ["P", "Pen"], ["M", "Marker / highlighter"], ["E", "Eraser"], ["L", "Lasso"],
    ["[ / ]", "Decrease / increase pen, marker or eraser size"],
    ["Draw, then hold", "Snap to a line, circle, rectangle, triangle or arrow"],
    ["Pen barrel button", "Erase while held"],
  ],
  "Create": [
    ["N", "Sticky note"], ["T", "Text"], ["R", "Shape"], ["A", "Arrow / connector"], ["G", "Frame"],
    ["O", "Portal to another board"], ["W", "Window into another board"],
    ["F", "Math"], ["Y", "Plot"], ["C", "Code"], ["K", "Comment"],
  ],
  "Edit and select": [
    ["Double-click", "Edit a card or open a portal"], ["Enter", "Edit the selected card"], ["Esc", "Stop editing"],
    ["Ctrl+Enter", "Run the selected code card"], ["Drag a card", "Shift locks an axis · Alt bypasses alignment"],
    ["Drag empty space", "Marquee select · Shift adds"], ["Arrows", "Nudge selection · Shift for 10×"],
    ["Ctrl+A", "Select all cards"], ["Ctrl+D", "Duplicate selection"], ["Ctrl+C", "Copy"],
    ["Ctrl+X", "Cut"], ["Ctrl+V", "Paste"], ["Delete / Backspace", "Delete selection or lassoed ink"],
    ["Ctrl+Z", "Undo your last change"], ["Ctrl+Shift+Z / Ctrl+Y", "Redo your last change"],
  ],
  "During a presentation": [
    ["← / →", "Previous or next slide"], ["Home / End", "First or last slide"],
    ["L", "Toggle laser pointer"], ["Swipe", "Change slides with the laser off"],
    ["Esc", "End presentation and restore your view"],
  ],
  "Workspace": [
    ["Ctrl+K", "Command palette"], ["Ctrl+B", "Switch board · tap B again to cycle, release Ctrl to open"],
    ["Ctrl+,", "Settings"], ["Shift+G", "Pages"], ["Shift+P", "Present"], ["Shift+C", "Comments"],
    ["Shift+A", "Assistant"], ["Ctrl+Shift+N", "New board"], ["Ctrl+S", "Save now"],
    ["Ctrl+P", "Print or save as PDF"], ["?", "Show shortcuts"],
  ],
};

function mountOverlays() {
  const search = $("#shortcutSearch");
  const normalize = text => text.toLowerCase().replace(/⌘\s*\+?\s*/g, "ctrl+").replace(/\b(cmd|control)\b|command(?=\s*\+)/g, "ctrl").replace(/\s*\+\s*/g, "+");
  function filterShortcuts() {
    const query = normalize(search.value.trim());
    const words = query.split(/\s+/);
    const groups = [];
    let count = 0;
    for (const [name, rows] of Object.entries(SHORTCUTS)) {
      const matches = rows.filter(([key, action]) => {
        if (/^[a-z0-9?]$/.test(query)) return key.toLowerCase().split(" / ").includes(query);
        const text = normalize(key + " " + action + " " + name);
        return words.every(word => text.includes(word));
      });
      if (!matches.length) continue;
      count += matches.length;
      groups.push(el("section", {}, [
        el("h3", { text: name }),
        ...matches.map(([key, action]) => el("div", { class: "shortcut-entry" }, [
          el("span", { text: action }), el("kbd", { text: key }),
        ])),
      ]));
    }
    $("#shortcutCount").textContent = count + (count === 1 ? " match" : " matches");
    $("#shortcutGrid").replaceChildren(...(count ? groups : [el("p", { text: "No shortcuts found. Try a key or action like zoom." })]));
    $("#helpNote").hidden = Boolean(query);
    $(".shortcut-results").scrollTop = 0;
  }
  search.addEventListener("input", filterShortcuts);
  $("#helpOverlay").addEventListener("close", () => { search.value = ""; filterShortcuts(); });
  filterShortcuts();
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
  for (const action of ["copy", "cut"]) document.addEventListener(action, event => {
    if (document.body.classList.contains("presenting")) return;
    if (!state.board || !event.clipboardData || event.defaultPrevented || document.querySelector("dialog[open]")) return;
    if (event.target.closest("input, textarea, select, [contenteditable=true]") || window.getSelection()?.toString()) return;
    const mixed = inkSelection();
    const objects = [...(mixed?.objectIds ?? app.selection)].map(object).filter(Boolean);
    const strokes = (mixed?.strokeIds ?? []).map(id => state.board.strokes[id]).filter(Boolean);
    if (!objects.length && !strokes.length) return;
    const text = objects.map(o => o.text).filter(Boolean).join("\n\n") || (strokes.length ? "(quanta ink)" : "(quanta cards)");
    const token = uid("clip");
    clipboard = structuredClone({ objects, strokes, text, token });
    event.clipboardData.setData("text/plain", text);
    // Only the local tab retains the structured data. Other apps get plain text.
    event.clipboardData.setData("application/x-quanta-selection", token);
    event.preventDefault();
    if (action === "cut") {
      if (mixed) deleteInkSelection();
      else {
        removeObjects([...app.selection]);
        clearSelection();
      }
    }
    const count = objects.length + strokes.length;
    toast(`${count} item${count === 1 ? "" : "s"} ${action === "cut" ? "cut" : "copied"}`);
  });
  document.addEventListener("pointermove", (event) => {
    app.pointer = { x: event.clientX, y: event.clientY };
  });
  document.addEventListener("paste", async (event) => {
    if (document.body.classList.contains("presenting")) return;
    if (document.querySelector("dialog[open]")) return;
    if (!state.board || event.defaultPrevented || event.target.closest("input, textarea, select, [contenteditable=true]")) return;
    const items = [...(event.clipboardData?.items ?? [])];
    const files = items.filter((item) => item.kind === "file").map((item) => item.getAsFile()).filter(Boolean);
    const at = pastePoint();
    if (files.length) {
      event.preventDefault();
      await addFiles(files, at);
      return;
    }
    const text = event.clipboardData?.getData("text/plain");
    const token = event.clipboardData?.getData("application/x-quanta-selection");
    if (clipboard && (token ? token === clipboard.token : text === clipboard.text)) {
      event.preventDefault();
      return pasteObjects();
    }
    if (text) {
      const looksLikeCode = /[;{}]\s*$|^\s*(def |import |from |const |let |function |class )/m.test(text) && text.includes("\n");
      const obj = looksLikeCode
        ? createObjectAt("code", at, { text, lang: /^\s*(def |import |from |print\()/m.test(text) ? "python" : "javascript", edit: false })
        : addObject({ type: text.length > 160 ? "text" : "note", x: at.x - 110, y: at.y - 85, text, props: text.length > 160 ? {} : { color: "yellow" } });
      select([obj.id]);
    }
  });
}

function pasteObjects() {
  const bounds = contentBounds(clipboard.objects, clipboard.strokes);
  const viewport = viewportWorldRect();
  const x = (bounds.x + bounds.r) / 2, y = (bounds.y + bounds.b) / 2;
  let dx = 36, dy = 36;
  if (x + dx < viewport.x || x + dx > viewport.r || y + dy < viewport.y || y + dy > viewport.b) {
    const at = pastePoint();
    dx = Math.round(at.x - x);
    dy = Math.round(at.y - y);
  }
  const strokes = clipboard.strokes.map(source => ({
    ...structuredClone(source), id: uid("ink"), createdAt: Date.now(),
    points: source.points.map(([x, y, ...rest]) => [x + dx, y + dy, ...rest]),
  }));
  let objects = [];
  transact(() => {
    if (clipboard.objects.length) objects = insertCopies(clipboard.objects, dx, dy);
    if (strokes.length) addStrokes(strokes);
  });
  clipboard = { ...clipboard, ...structuredClone({ objects, strokes }) };
  setMode("select");
  clearInkSelection();
  clearSelection();
  const ids = objects.map(o => o.id);
  if (strokes.length) selectInk(strokes.map(s => s.id), ids);
  else select(ids);
  const count = objects.length + strokes.length;
  toast(`Pasted ${count} item${count === 1 ? "" : "s"}`);
}

async function addFiles(files, at) {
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
    if (document.body.classList.contains("presenting")) return;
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

    if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f" &&
        state.board && !isNotebook(state.board) && (!typing || event.target.id === "overviewSearch")) {
      event.preventDefault();
      openPanel("overviewPanel");
      $("#overviewSearch").focus();
      $("#overviewSearch").select();
      return;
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
      if ($("#inkBar").classList.contains("expanded")) {
        expandInkOptions(false);
        $("#inkBar .ink-options")?.focus();
        return;
      }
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
      printPages();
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
      duplicateSelection();
      return;
    }
    if (mod && event.key === "Enter") {
      runCommand("run-selected");
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      deleteSelection();
      return;
    }
    if (event.key === "Enter" && app.selection.size === 1) {
      event.preventDefault();
      startEdit([...app.selection][0]);
      return;
    }
    if (event.key.startsWith("Arrow") && app.selection.size) {
      event.preventDefault();
      const step = event.shiftKey ? 10 : 1;
      const dx = (event.key === "ArrowRight" ? step : 0) - (event.key === "ArrowLeft" ? step : 0);
      const dy = (event.key === "ArrowDown" ? step : 0) - (event.key === "ArrowUp" ? step : 0);
      moveSelection(dx, dy);
      return;
    }
    if (event.key === "?" || (event.key === "/" && event.shiftKey)) {
      event.preventDefault();
      toggleOverlay("helpOverlay");
      return;
    }
    if (mod || event.altKey) return;
    if (event.shiftKey && event.key.toLowerCase() === "f") {
      if (!event.repeat && !document.body.classList.contains("presenting")) emit("canvas:focus");
      return;
    }
    if (event.shiftKey && event.key.toLowerCase() === "p") return startPresentation();
    if (event.shiftKey && event.key.toLowerCase() === "c") return togglePanel("commentsPanel");
    if (event.shiftKey && event.key.toLowerCase() === "a") return togglePanel("aiPanel");
    if (event.shiftKey && event.key.toLowerCase() === "g") return togglePanel("pagesPanel");
    if (event.key === "1" || event.key === "!") return event.shiftKey ? fitBoard() : setZoom(1);
    if (event.shiftKey && (event.code === "Digit2" || event.key === "@")) return fitSelection();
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

function fitSelection() {
  const bounds = inkSelection()?.bounds ?? selectionBounds();
  if (!bounds) return toast("Select cards or ink to zoom in");
  fitRect(bounds, 80, 3);
}
