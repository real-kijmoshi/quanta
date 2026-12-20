// The sidebar: finding, opening, renaming, organising and deleting boards.

import { searchableObjectText } from "../../shared/content-search.js";
import { isNotebook } from "../../shared/document-kind.js";
import { $, download, el, emit, on, prefs, relativeTime, setPrefs, slug, toast } from "./core.js";
import { deleteBoard, flushSave, importBoard, loadWorkspace, moveBoard, objectList, openBoard, readBoard, renameBoard, searchWorkspace, state } from "./doc.js";
import { closeModal, createDialog, openMenu, openModal } from "./dialog.js";
import { icon } from "./icons.js";
import { editFolder, folderPath, folderTree } from "./folders.js";
import { openDefaultBoard } from "./screens.js";
import { copyBoardLink, openShare } from "./share.js";
import { restoreView } from "./view.js";
import { confirmSheet, jumpToCard, openNewFile, openPanel } from "./ui.js";

// The same width at which styles/mobile.css turns the sidebar into a drawer.
const drawer = globalThis.matchMedia?.("(max-width: 1100px)");
const RECENT_FROM = 6;

let boardFilter = "all";
let renaming = false;

const owner = () => state.workspace.access?.owner !== false;
const plural = (count, noun) => `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
const report = (error) => toast(error.message || "That did not work. Please try again.", "bad");

export function setSidebarHidden(collapsed) {
  $("#app").classList.toggle("sidebar-hidden", collapsed);
  const sidebar = $("#sidebar");
  const toggle = $("#sidebarToggle");
  const hadFocus = collapsed && sidebar.contains(document.activeElement);
  sidebar.inert = collapsed;
  sidebar.setAttribute("aria-hidden", String(collapsed));
  // An open drawer covers the board, so nothing behind it takes focus.
  const workspace = $(".workspace");
  if (workspace) workspace.inert = !collapsed && Boolean(drawer?.matches);
  toggle.setAttribute("aria-expanded", String(!collapsed));
  toggle.setAttribute("aria-controls", "sidebar");
  if (hadFocus) toggle.focus();
  setTimeout(() => window.dispatchEvent(new Event("resize")), 180);
}

const closeDrawer = () => {
  if (drawer?.matches) setSidebarHidden(true);
};

/** Open another board. Resolves false if it turns out not to be there. */
export async function switchBoard(id) {
  if (!id) return false;
  if (id === state.board?.id) {
    closeDrawer();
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
    closeDrawer();
    return true;
  } finally {
    clearTimeout(slow);
    if (loading) loading.hidden = true;
  }
}

export function mountSidebar() {
  $("#newBoardBtn").addEventListener("click", () => openNewFile());
  $("#newFolderBtn").addEventListener("click", () => editFolder());
  $("#sidebarToggle").addEventListener("click", () => {
    const collapsed = !$("#app").classList.contains("sidebar-hidden");
    setSidebarHidden(collapsed);
    // The drawer is a momentary thing; only the desktop choice is remembered.
    if (!drawer?.matches) setPrefs("sidebarHidden", collapsed);
    else if (!collapsed) $("#newBoardBtn").focus();
  });
  const preferred = () => (drawer?.matches ? true : prefs("sidebarHidden", false));
  setSidebarHidden(preferred());
  drawer?.addEventListener?.("change", () => setSidebarHidden(preferred()));
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !drawer?.matches || $("#app").classList.contains("sidebar-hidden") || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    event.stopPropagation();
    setSidebarHidden(true);
  });

  const search = $("#searchInput");
  let timer = null;
  const list = $("#boardList");
  const refresh = () => {
    clearTimeout(timer);
    timer = null;
    renderSearch(search.value.trim()).catch(report);
  };
  list.addEventListener("keydown", (event) => {
    if (!event.target.matches(".board-row, .search-hit") || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const rows = [...list.querySelectorAll(".board-row, .search-hit")].filter(row => row.getClientRects().length);
    const index = rows.indexOf(event.target);
    if (event.key === "ArrowUp") (rows[index - 1] ?? search).focus();
    else rows[index + 1]?.focus();
  });
  search.addEventListener("input", () => {
    clearTimeout(timer);
    if (!search.value.trim()) refresh();
    else timer = setTimeout(refresh, 180);
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && search.value) {
      event.preventDefault();
      event.stopPropagation();
      search.value = "";
      refresh();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "Enter") {
      if (event.isComposing) return;
      if (timer !== null) refresh();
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
  on("board:opened", renderSidebar);
  on("board:renamed", renderSidebar);
  on("boards:starred", renderSidebar);
  on("boards:filter", (filter) => {
    boardFilter = filter;
    renderSidebar();
  });
}

// ---------------------------------------------------------------------- rows

function boardMeta(row) {
  const size = isNotebook(row)
    ? plural(row.pages ?? 0, "page")
    : row.objects ? plural(row.objects, "card") : row.strokes ? "handwriting" : "empty";
  return row.updatedAt ? `Edited ${relativeTime(row.updatedAt)} · ${size}` : size;
}

export function boardItem(row, scope = "") {
  const active = row.id === state.board?.id;
  const notebook = isNotebook(row);
  const starred = prefs("starredBoards", []).includes(row.id);
  const open = el("button", {
    type: "button",
    class: "board-row",
    dataset: { board: row.id, key: `${scope}board:${row.id}`, kind: notebook ? "notebook" : "board" },
    "aria-current": active ? "page" : null,
    title: `${row.name} (${notebook ? "notebook" : "board"})`,
    draggable: "true",
  }, [
    icon(notebook ? "notebook" : "board"),
    el("span", { class: "row-main" }, [el("strong", { text: row.name }), el("small", { text: boardMeta(row) })]),
    starred ? icon("star", "row-star") : null,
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
  if (filter === "notebooks") return emptyState("No notebooks yet. A notebook has pages and paper.", "New notebook", () => emit("notebook:new"));
  if (filter === "shared") return emptyState("Nothing is shared yet. Share a board to work on it together.", "Share this board", () => openShare());
  return emptyState("No boards yet.", "New board", () => openNewFile());
}

export function renderSidebar() {
  const list = $("#boardList");
  if (renaming || $("#searchInput").value.trim()) return;
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const starred = new Set(prefs("starredBoards", []));
  const boards = state.workspace.boards
    .filter((row) => boardFilter !== "starred" || starred.has(row.id))
    .filter((row) => boardFilter !== "notebooks" || isNotebook(row))
    .toSorted((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  const folders = boardFilter === "starred" ? [] : state.workspace.folders;
  const children = [];

  if (boardFilter === "all" && boards.length >= RECENT_FROM) {
    const recent = prefs("recentBoards", []).map((id) => boards.find((row) => row.id === id)).filter(Boolean).slice(0, 3);
    if (recent.length) children.push(label("Recent"), ...recent.map((row) => boardItem(row, "recent-")));
  }
  // A filter with no matches explains itself instead of listing empty folders.
  const none = !boards.length && (boardFilter === "starred" || boardFilter === "notebooks" || !folders.length);
  if (!none) {
    if (folders.length) {
      const tree = folderTree(boards, boardItem, renderSidebar, boardFilter === "shared", boardFilter === "notebooks");
      if (tree.length) children.push(label(boardFilter === "shared" ? "Shared folders" : "Folders"), ...tree);
    }
    const loose = boards.filter((row) => !row.folderId || !folders.some((f) => f.id === row.folderId));
    if (loose.length && boardFilter !== "shared") {
      children.push(label(folders.length ? "Other boards" : "Boards"), ...loose.map((row) => boardItem(row)));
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
  const local = [];
  for (const card of objectList()) {
    const text = searchableObjectText(card);
    if (text.toLowerCase().includes(needle)) local.push({ card, text });
    if (local.length === 12) break;
  }
  const hit = (kind, text, run) => {
    const line = el("span", { class: "hit-text" });
    const index = text.toLowerCase().indexOf(needle);
    if (index < 0) line.textContent = text.slice(0, 100);
    else {
      const end = index + needle.length;
      line.append(index > 18 ? "…" : "", text.slice(Math.max(0, index - 18), index),
        el("mark", { text: text.slice(index, end) }), text.slice(end, end + 64));
    }
    return el("button", { type: "button", class: "search-hit", onclick: run }, [el("span", { class: "hit-kind", text: kind }), line]);
  };
  const found = [];
  if (named.length) found.push(label("Boards"), ...named.map((row) => boardItem(row, "found-")));
  if (local.length) found.push(label("On this board"), ...local.map(({ card, text }) => hit(card.type, text, () => focusObject(card.id))));
  const pending = el("p", { class: "side-empty", role: "status", text: "Searching…" });
  list.replaceChildren(...found, pending);

  let hits;
  try {
    hits = await searchWorkspace(query);
  } catch {
    if (pending.isConnected) pending.replaceWith(emptyState("Workspace search unavailable.", "Retry", () => renderSearch(query).catch(report)));
    return;
  }
  // An earlier, slower request must never overwrite a more recent query.
  if (!pending.isConnected || $("#searchInput").value.trim() !== query) return;
  const remote = hits
    .filter((h) => h.boardId !== state.board?.id && h.kind !== "board")
    .slice(0, 20)
    .map((h) => hit(`${h.boardName} · ${h.kind}`, h.text, () => switchBoard(h.boardId)
      .then((ok) => { if (ok && h.objectId) focusObject(h.objectId); })
      .catch(report)));
  if (remote.length) pending.replaceWith(label("On other boards"), ...remote);
  else if (!found.length) pending.replaceWith(emptyState(`Nothing matches “${query}”.`));
  else pending.remove();
}

function focusObject(id) {
  closeDrawer();
  jumpToCard(id);
}
