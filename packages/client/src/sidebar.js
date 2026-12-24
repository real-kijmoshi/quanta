// The boards panel: finding, opening, renaming, organising and deleting
// boards. It floats over the canvas and closes when you go back to work,
// unless it is pinned.
import { $, download, el, emit, on, prefs, relativeTime, setPrefs, slug, toast } from "./core.js";
import { deleteBoard, flushSave, importBoard, loadWorkspace, moveBoard, object, objectList, openBoard, readBoard, renameBoard, searchWorkspace, state } from "./doc.js";
import { closeModal, createDialog, openMenu, openModal } from "./dialog.js";
import { icon } from "./icons.js";
import { boardThumb } from "./switcher.js";
import { editFolder, folderPath, folderTree } from "./folders.js";
import { openDefaultBoard } from "./screens.js";
import { copyBoardLink, openShare } from "./share.js";
import { select } from "./objects.js";
import { setMode } from "./canvas.js";
import { centerOn, restoreView, view } from "./view.js";
import { confirmSheet, openNewFile, openPanel } from "./ui.js";


let boardFilter = "all";
let renaming = false;
let open = false;
let pinned = false;

const owner = () => state.workspace.access?.owner !== false;
const report = (error) => toast(error.message || "That did not work. Please try again.", "bad");

function paint() {
  const panel = $("#sidebar");
  const toggle = $("#sidebarToggle");
  const pin = $("#sidebarPinBtn");
  panel.classList.toggle("open", open);
  panel.inert = !open;
  panel.setAttribute("aria-hidden", String(!open));
  toggle.setAttribute("aria-expanded", String(open));
  toggle.setAttribute("aria-controls", "sidebar");
  document.body.classList.toggle("boards-open", open);
  document.body.classList.toggle("boards-pinned", pinned);
  pin.setAttribute("aria-pressed", String(pinned));
  const pinLabel = pinned ? "Unpin boards panel" : "Pin boards panel";
  pin.title = pinLabel;
  pin.setAttribute("aria-label", pinLabel);
  emit("boards:panel");
}

function setPanelOpen(value) {
  if (open === value) return;
  open = value;
  paint();
}

function closePanel({ unpin = false } = {}) {
  if (!open) return;
  const panel = $("#sidebar");
  const hadFocus = panel.contains(document.activeElement);
  open = false;
  if (unpin && pinned) {
    pinned = false;
    setPrefs("boardsPinned", false);
  }
  paint();
  if (hadFocus) $("#sidebarToggle").focus();
}

function setPinned(value) {
  pinned = value;
  setPrefs("boardsPinned", pinned);
  if (pinned) open = true;
  paint();
}

/** Open another board. Resolves false if it turns out not to be there. */
export async function switchBoard(id) {
  if (!id) return false;
  if (id === state.board?.id) {
    if (!pinned) closePanel();
    return true;
  }
  const loading = $("#boardLoading");
  const slow = setTimeout(() => { if (loading) loading.hidden = false; }, 250);
  try {
    await flushSave();
    if (!(await openBoard(id))) {
      toast("That board is no longer available.", "warn");
      await loadWorkspace();
      return false;
    }
    restoreView(id);
    if (!pinned) closePanel();
    return true;
  } finally {
    clearTimeout(slow);
    if (loading) loading.hidden = true;
  }
}

export function mountSidebar() {
  const sort = $("#boardSort");
  sort.value = prefs("boardSort", "updated");
  sort.onchange = () => {
    setPrefs("boardSort", sort.value);
    renderSidebar();
  };
  const panel = $("#sidebar");
  const toggle = $("#sidebarToggle");
  pinned = prefs("boardsPinned", false) === true;
  open = pinned;
  paint();
  $("#newBoardBtn").addEventListener("click", () => openNewFile());
  $("#newFolderBtn").addEventListener("click", () => editFolder());
  $("#sidebarClose").addEventListener("click", () => closePanel({ unpin: true }));
  $("#sidebarPinBtn").addEventListener("click", () => setPinned(!pinned));
  toggle.addEventListener("click", () => {
    if (open) closePanel({ unpin: true });
    else setPanelOpen(true);
  });
  $("#canvasShell").addEventListener("pointerdown", (event) => {
    if (!open || pinned) return;
    if (event.target.closest(".island, .toolbar, .ink-bar, .obj-toolbar, .menu, .tools-more, .minimap, .session-top")) return;
    closePanel();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !open || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    closePanel({ unpin: true });
  });

  const search = $("#searchInput");
  let timer = null;
  search.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => renderSearch(search.value.trim()).catch(report), 180);
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && search.value) {
      event.preventDefault();
      event.stopPropagation();
      search.value = "";
      renderSidebar();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "Enter") {
      const first = $("#boardList button");
      if (first) {
        event.preventDefault();
        if (event.key === "Enter" && search.value.trim()) first.click();
        else first.focus();
      }
    }
    if (event.key !== "Escape") event.stopPropagation();
  });

  on("workspace", renderSidebar);
  on("board:opened", () => {
    renderSidebar();
    if (!pinned) closePanel();
  });
  on("board:renamed", renderSidebar);
  on("boards:starred", renderSidebar);
  on("boards:filter", (filter) => {
    boardFilter = filter;
    renderSidebar();
  });
}

// ---------------------------------------------------------------------- rows

export function boardItem(row, scope = "") {
  const active = row.id === state.board?.id;
  const starred = prefs("starredBoards", []).includes(row.id);
  const time = el("time", { class: "row-time", text: row.updatedAt ? relativeTime(row.updatedAt) : "New" });
  const open = el("button", {
    type: "button",
    class: "board-row",
    dataset: { board: row.id, key: `${scope}board:${row.id}` },
    "aria-current": active ? "page" : null,
    title: row.name,
    draggable: "true",
  }, [
    boardThumb(row),
    el("span", { class: "row-name" }, [el("span", { text: row.name })]),
    starred ? icon("star", "row-star") : null,
    time,
    starred ? el("span", { class: "sr-only", text: "Starred" }) : null,
  ]);
  const actions = el("button", {
    type: "button",
    class: "row-btn",
    "aria-label": `Actions for ${row.name}`,
    "aria-haspopup": "menu",
    "aria-expanded": "false",
    title: "Board actions",
    dataset: { key: `${scope}menu:${row.id}` },
    onclick: () => openMenu(actions, boardActions(row, open), { label: `Actions for ${row.name}` }),
  }, [icon("more")]);
  open.addEventListener("click", () => switchBoard(row.id).catch(report));
  open.addEventListener("dblclick", (event) => {
    event.stopPropagation();
    inlineRename(open, row);
  });
  open.addEventListener("keydown", (event) => {
    if (event.key === "F2") inlineRename(open, row);
    else if (event.key === "Delete" && owner()) confirmDelete(row);
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  open.addEventListener("dragstart", (event) => event.dataTransfer.setData("text/quanta-board", row.id));
  return el("div", { class: `board-item${active ? " active" : ""}` }, [open, actions]);
}

function boardActions(row, open) {
  const starred = prefs("starredBoards", []).includes(row.id);
  return [
    { label: "Open", icon: "open", run: () => switchBoard(row.id).catch(report) },
    { label: "Rename", icon: "edit", run: () => inlineRename(open.isConnected ? open : $(`#boardList [data-board="${row.id}"]`), row) },
    { label: starred ? "Remove star" : "Star", icon: "star", run: () => toggleStar(row.id) },
    { label: "Share…", icon: "share", run: () => switchBoard(row.id).then((ok) => ok && openShare()).catch(report) },
    { label: "Copy link", icon: "link", run: () => copyBoardLink(row.id) },
    { label: "Duplicate", icon: "duplicate", run: () => duplicate(row).catch(report) },
    !state.serverless && state.workspace.folders.length ? { label: "Move to…", icon: "move", run: () => moveDialog(row) } : null,
    { label: "Export JSON", icon: "download", run: () => exportBoard(row.id).catch(report) },
    { label: "Related boards", icon: "link", run: () => switchBoard(row.id).then((ok) => ok && openPanel("linksPanel")).catch(report) },
    owner() ? "-" : null,
    owner() ? { label: "Delete…", icon: "trash", danger: true, run: () => confirmDelete(row) } : null,
  ];
}

export function toggleStar(id) {
  const ids = new Set(prefs("starredBoards", []));
  if (ids.has(id)) ids.delete(id);
  else ids.add(id);
  setPrefs("starredBoards", [...ids]);
  emit("boards:starred");
}

async function duplicate(row) {
  const copy = await importBoard(`${row.name} copy`, await readBoard(row.id));
  await switchBoard(copy.id);
  toast("Board duplicated");
}

async function exportBoard(id) {
  const doc = await readBoard(id);
  download(`${slug(doc.name)}.quanta.json`, JSON.stringify(doc, null, 2));
}

function confirmDelete(row) {
  confirmSheet(`Delete “${row.name}”?`, "The board moves to Recently deleted boards. You can restore it from the board menu.", async () => {
    const current = state.board?.id === row.id;
    await deleteBoard(row.id);
    if (current) await openDefaultBoard();
    toast("Board deleted");
  });
}

function moveDialog(row) {
  const box = createDialog({ title: `Move “${row.name}”`, className: "narrow" });
  const target = el("select", { class: "folder-input", id: "moveTarget" }, [
    owner() || !row.folderId ? el("option", { value: "", text: "No folder" }) : null,
    ...state.workspace.folders.map((folder) => el("option", { value: folder.id, text: folderPath(folder.id) })),
  ]);
  target.value = row.folderId ?? "";
  const move = el("button", { class: "solid-btn", type: "submit", text: "Move board" });
  const form = el("form", { class: "folder-form" }, [el("label", { for: "moveTarget", text: "Folder" }), target, move]);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    move.disabled = true;
    try {
      if ((target.value || null) !== (row.folderId ?? null)) await moveBoard(row.id, target.value || null);
      closeModal(box);
    } catch (error) {
      move.disabled = false;
      report(error);
    }
  });
  box.append(form);
  openModal(box, { focus: target });
}

function inlineRename(node, row) {
  if (!node) return;
  const input = el("input", { class: "inline-input", value: row.name, "aria-label": `New name for ${row.name}` });
  renaming = true;
  node.replaceWith(input);
  input.focus();
  input.select();
  let finished = false;
  const finish = async (save, refocus) => {
    if (finished) return;
    finished = true;
    renaming = false;
    const value = input.value.trim();
    input.replaceWith(node);
    if (refocus) node.focus();
    if (save && value && value !== row.name) {
      try { await renameBoard(row.id, value); }
      catch (error) { report(error); }
    }
    renderSidebar();
  };
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key !== "Enter" && event.key !== "Escape") return;
    event.preventDefault();
    finish(event.key === "Enter", true);
  });
  input.addEventListener("click", (event) => event.stopPropagation());
  input.addEventListener("blur", () => finish(true, false));
}

// ---------------------------------------------------------------------- list

const label = (text) => el("div", { class: "side-label", text });

function emptyState(text, action, run) {
  return el("div", { class: "side-empty" }, [
    el("p", { text }),
    action ? el("button", { type: "button", class: "ghost-btn small", text: action, onclick: run }) : null,
  ]);
}

function emptyFor(filter) {
  if (filter === "starred") return emptyState("Nothing starred yet. Star a board from its title or its actions menu to keep it here.");
  if (filter === "shared") return emptyState("Nothing is shared yet. Share a board to work on it together.", "Share this board", () => openShare());
  return emptyState("No boards yet.", "New board", () => openNewFile());
}

export function renderSidebar() {
  const list = $("#boardList");
  if (renaming || $("#searchInput").value.trim()) return;
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const starred = new Set(prefs("starredBoards", []));
  const sort = $("#boardSort").value;
  const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const boards = state.workspace.boards
    .filter((row) => boardFilter !== "starred" || starred.has(row.id))
    .toSorted((a, b) => sort === "updated" ? (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      : byName.compare(a.name, b.name) * (sort === "reverse" ? -1 : 1));
  const folders = boardFilter === "starred" ? [] : state.workspace.folders;
  const children = [];

  // A filter with no matches explains itself instead of listing empty folders.
  const none = !boards.length && (boardFilter === "starred" || !folders.length);
  if (!none) {
    if (folders.length) {
      const tree = folderTree(boards, boardItem, renderSidebar, boardFilter === "shared");
      if (tree.length) children.push(label(boardFilter === "shared" ? "Shared folders" : "Folders"), ...tree);
    }
    const loose = boards.filter((row) => !row.folderId || !folders.some((f) => f.id === row.folderId));
    if (loose.length && boardFilter !== "shared") {
      children.push(label(folders.length ? "Outside folders" : "Boards"), ...loose.map((row) => boardItem(row)));
    }
  }
  if (!children.length) children.push(emptyFor(boardFilter));
  list.replaceChildren(...children);
  if (focused) list.querySelector(`[data-key="${focused}"]`)?.focus({ preventScroll: true });
}

async function renderSearch(query) {
  const list = $("#boardList");
  if (!query) return renderSidebar();
  const needle = query.toLowerCase();
  const named = state.workspace.boards
    .filter((row) => row.name.toLowerCase().includes(needle))
    .toSorted((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, 20);
  const local = objectList()
    .filter((o) => o.text?.toLowerCase().includes(needle))
    .slice(0, 12);
  const hit = (kind, text, run) => el("button", { type: "button", class: "search-hit", onclick: run }, [el("span", { class: "hit-kind", text: kind }), el("span", { text })]);
  const found = [];
  if (named.length) found.push(label("Boards"), ...named.map((row) => boardItem(row, "found-")));
  if (local.length) found.push(label("On this board"), ...local.map((o) => hit(o.type, (o.text || "(empty)").slice(0, 70), () => focusObject(o.id))));
  list.replaceChildren(...found, el("p", { class: "side-empty", text: "Searching…" }));

  const hits = await searchWorkspace(query);
  // An earlier, slower request must never overwrite a more recent query.
  if ($("#searchInput").value.trim() !== query) return;
  const remote = hits
    .filter((h) => h.boardId !== state.board?.id && h.kind !== "board")
    .slice(0, 20)
    .map((h) => hit(h.kind, `${h.boardName}: ${h.text.slice(0, 60)}`, () => switchBoard(h.boardId)
      .then((ok) => { if (ok && h.objectId) focusObject(h.objectId); })
      .catch(report)));
  if (remote.length) found.push(label("On other boards"), ...remote);
  if (!found.length) found.push(emptyState(`Nothing matches “${query}”.`));
  list.replaceChildren(...found);
}

function focusObject(id) {
  const target = object(id);
  if (!target) return;
  if (!pinned) closePanel();
  centerOn(target.x + target.w / 2, target.y + target.h / 2, Math.max(view.zoom, 0.8));
  setMode("select");
  select([id]);
}
