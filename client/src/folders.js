import { $, el, emit, on, prefs, setPrefs, toast } from "./core.js";
import { api, createBoard, createFolder, deleteFolder, flushSave, loadWorkspace, moveBoard, openBoard, state } from "./doc.js";
import { restoreView } from "./view.js";
import { confirmSheet, openPanel } from "./ui.js";
import { closeModal, createDialog, openMenu, openModal } from "./dialog.js";
import { icon } from "./icons.js";
import { openShare } from "./share.js";

const owner = () => state.workspace.access?.owner !== false;
const safe = (fn) => async (...args) => { try { await fn(...args); } catch (error) { toast(error.message, "bad"); } };

export function folderPath(id) {
  const names = [], seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const folder = state.workspace.folders.find((f) => f.id === id);
    if (!folder) break;
    names.unshift(folder.name);
    id = folder.parentId;
  }
  return names.join(" / ");
}

function inside(id, ancestor) {
  const seen = new Set();
  while (id && !seen.has(id)) {
    if (id === ancestor) return true;
    seen.add(id);
    id = state.workspace.folders.find((f) => f.id === id)?.parentId;
  }
  return false;
}

async function go(id) {
  await flushSave();
  if (await openBoard(id)) restoreView(id);
}

const NEW_FOLDER = "__new";

/**
 * Where the New board dialog puts the board: no folder, an existing one, or a
 * new one named right there.
 */
export function folderPicker({ field, select, input, onEnter }) {
  const sync = () => { input.hidden = select.value !== NEW_FOLDER; };
  select.addEventListener("change", () => { sync(); if (!input.hidden) input.focus(); });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    onEnter?.();
  });
  const option = (value, text) => el("option", { value, text });
  return {
    reset() {
      // Without a server there are no folders; a guest stays inside the shared one.
      field.hidden = Boolean(state.serverless);
      select.replaceChildren(...[
        owner() ? option("", "No folder") : null,
        ...state.workspace.folders.map((folder) => option(folder.id, folderPath(folder.id))),
        owner() ? option(NEW_FOLDER, "New folder…") : null,
      ].filter(Boolean));
      select.value = owner() ? "" : state.workspace.access.folderId ?? state.workspace.folders[0]?.id ?? "";
      input.value = "";
      sync();
    },
    /** The chosen folder's id, creating the new folder first. */
    async resolve() {
      if (field.hidden) return state.workspace.access?.folderId ?? null;
      if (select.value !== NEW_FOLDER) return select.value || null;
      const name = input.value.trim();
      if (!name) throw Object.assign(new Error("Name the new folder, or pick another one."), { field: input });
      const existing = state.workspace.folders.find((folder) => !folder.parentId && folder.name.toLowerCase() === name.toLowerCase());
      const folder = existing ?? await createFolder(name, null);
      // A retry after a failed board creation must not make a second folder.
      if (!existing) select.append(option(folder.id, folder.name));
      select.value = folder.id;
      sync();
      setPrefs(`folderOpen:${folder.id}`, true);
      return folder.id;
    },
  };
}

export function editFolder(folder = null, parentId = null) {
  if (state.serverless) return toast("Start the local server to organize folders.");
  const box = createDialog({ title: folder ? "Edit folder" : "New folder", className: "narrow folder-dialog" });
  const name = el("input", { class: "folder-input", value: folder?.name ?? "", placeholder: "e.g. Product design", maxlength: 80, required: true, "aria-label": "Folder name" });
  const parent = el("select", { class: "folder-input", "aria-label": "Parent folder" }, [
    el("option", { value: "", text: "Workspace · top level" }),
    ...state.workspace.folders.filter((f) => !folder || !inside(f.id, folder.id)).map((f) => el("option", { value: f.id, text: folderPath(f.id) })),
  ]);
  parent.value = folder?.parentId ?? parentId ?? "";
  const save = el("button", { class: "solid-btn", type: "submit", text: folder ? "Save folder" : "Create folder" });
  const path = el("strong");
  const access = el("small");
  const preview = el("div", { class: "folder-preview" }, [icon("folder"), el("div", {}, [path, access])]);
  const error = el("p", { class: "folder-error", role: "alert" });
  const update = () => {
    const target = parent.value;
    const shared = target && state.workspace.folders.some(f => f.sharedWith > 0 && inside(target, f.id));
    path.textContent = [folderPath(target) || "Workspace", name.value.trim() || "New folder"].join(" / ");
    access.textContent = shared ? "Shared destination. Members of the parent folder will have access to everything inside."
      : target ? "Members of the parent folder also get access to this folder." : "Top level of your workspace";
    preview.classList.toggle("shared", Boolean(shared));
    error.textContent = "";
    name.removeAttribute("aria-invalid");
  };
  name.addEventListener("input", update);
  parent.addEventListener("change", update);
  update();
  const cancel = el("button", { class: "ghost-btn", type: "button", text: "Cancel", onclick: () => closeModal(box) });
  const close = box.querySelector(".panel-close");
  const form = el("form", { class: "folder-form" }, [
    el("label", {}, ["Name", name]), el("label", {}, ["Location", parent]), preview, error,
    el("div", { class: "folder-actions" }, [cancel, save]),
  ]);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (save.disabled) return;
    if (!name.value.trim()) {
      error.textContent = "Enter a folder name.";
      name.setAttribute("aria-invalid", "true");
      return name.focus();
    }
    const target = parent.value || null;
    const title = name.value.trim();
    save.disabled = cancel.disabled = close.disabled = name.disabled = parent.disabled = true;
    save.textContent = "Saving…";
    try {
      if (folder) {
        await api(`/api/folders/${folder.id}`, { method: "PATCH", body: { name: title, parentId: target } });
        await loadWorkspace();
      } else await createFolder(title, target);
      if (target) {
        setPrefs(`folderOpen:${target}`, true);
        emit("workspace", state.workspace);
      }
      closeModal(box);
      toast(folder ? "Folder updated" : "Folder created");
    } catch (reason) {
      error.textContent = reason.message;
    } finally {
      save.disabled = cancel.disabled = close.disabled = name.disabled = parent.disabled = false;
      save.textContent = folder ? "Save folder" : "Create folder";
    }
  });
  box.append(form);
  openModal(box, { focus: name, canDismiss: () => !save.disabled });
}

export const shareFolder = (folder) => openShare({ folderId: folder.id });

async function newBoardIn(folder) {
  const board = await createBoard("Untitled board", folder.id);
  await go(board.id);
  $("#boardName").focus();
  $("#boardName").select();
}

export function folderActions(folder, anchor) {
  openMenu(anchor, [
    { label: "New board here", icon: "plus", run: safe(() => newBoardIn(folder)) },
    { label: "New notebook here", icon: "notebook", run: () => emit("notebook:new", folder.id) },
    owner() ? { label: "New subfolder", icon: "folder", run: () => editFolder(null, folder.id) } : null,
    owner() ? { label: "Share folder…", icon: "share", run: safe(() => shareFolder(folder)) } : null,
    owner() ? { label: "Rename or move…", icon: "edit", run: () => editFolder(folder) } : null,
    owner() ? "-" : null,
    owner() ? { label: "Delete folder…", icon: "trash", danger: true, run: () => confirmSheet(`Delete “${folder.name}”?`, "Boards and subfolders move to the parent folder. Invitations to this folder are revoked.", async () => { await deleteFolder(folder.id); await loadWorkspace(); }, "Delete folder") } : null,
  ], { label: `Actions for folder ${folder.name}` });
}

export function folderTree(boards, boardRow, refresh, sharedOnly = false, filledOnly = false) {
  const folders = state.workspace.folders;
  const roots = folders.filter((f) => !f.parentId || !folders.some((p) => p.id === f.parentId));
  const render = (folder) => {
    const open = prefs(`folderOpen:${folder.id}`, true);
    const shared = folder.sharedWith > 0 || folders.some((f) => f.sharedWith > 0 && inside(folder.id, f.id)) || !owner();
    if (sharedOnly && !shared && !folders.some((f) => f.sharedWith > 0 && inside(f.id, folder.id))) return [];
    const count = boards.filter((b) => inside(b.folderId, folder.id)).length;
    // A filtered list shows only the folders that hold a match.
    if (filledOnly && !count) return [];
    const header = el("div", { class: `folder-row${shared ? " is-shared" : ""}`, dataset: { folder: folder.id }, draggable: owner() ? "true" : null }, [
      el("button", { type: "button", class: "folder-open", "aria-expanded": String(open), title: folderPath(folder.id), dataset: { key: `folder:${folder.id}` }, onclick: () => { setPrefs(`folderOpen:${folder.id}`, !open); refresh(); } }, [
        icon("chevron", "folder-toggle"),
        icon(shared ? "shared" : "folder"),
        el("strong", { text: folder.name }),
        shared ? el("span", { class: "sr-only", text: "Shared folder" }) : null,
        el("span", { class: "folder-count", text: String(count), "aria-label": `${count} ${count === 1 ? "board" : "boards"}` }),
      ]),
      el("button", { type: "button", class: "row-btn", title: "New board in this folder", "aria-label": `New board in ${folder.name}`, onclick: safe(() => newBoardIn(folder)) }, [icon("plus")]),
      el("button", { type: "button", class: "row-btn", title: "Folder actions", "aria-label": `Actions for folder ${folder.name}`, "aria-haspopup": "menu", "aria-expanded": "false", dataset: { key: `folder-menu:${folder.id}` }, onclick: (event) => folderActions(folder, event.currentTarget) }, [icon("more")]),
    ]);
    header.addEventListener("dragstart", (event) => { if (!owner()) return; event.dataTransfer.setData("text/quanta-folder", folder.id); event.stopPropagation(); });
    header.addEventListener("dragover", (event) => {
      if (event.dataTransfer.types.includes("text/quanta-board") || (owner() && event.dataTransfer.types.includes("text/quanta-folder"))) { event.preventDefault(); header.classList.add("drop"); }
    });
    header.addEventListener("dragleave", event => { if (!header.contains(event.relatedTarget)) header.classList.remove("drop"); });
    header.addEventListener("drop", safe(async (event) => {
      event.preventDefault(); event.stopPropagation(); header.classList.remove("drop");
      const boardId = event.dataTransfer.getData("text/quanta-board"), folderId = event.dataTransfer.getData("text/quanta-folder");
      if (boardId) {
        const board = boards.find(item => item.id === boardId);
        if (!board || board.folderId === folder.id) return;
        await moveBoard(boardId, folder.id);
      } else if (folderId && owner()) {
        const source = folders.find(item => item.id === folderId);
        if (!source || source.parentId === folder.id) return;
        if (inside(folder.id, folderId)) return toast("Choose a destination outside this folder.", "bad");
        await api(`/api/folders/${folderId}`, { method: "PATCH", body: { parentId: folder.id } });
        await loadWorkspace();
      } else return;
      setPrefs(`folderOpen:${folder.id}`, true);
      refresh();
      toast(`Moved to ${folder.name}`);
    }));
    const rows = [header];
    if (open) {
      const content = [...folders.filter((f) => f.parentId === folder.id).flatMap(render), ...boards.filter((b) => b.folderId === folder.id && (!sharedOnly || shared)).map((b) => boardRow(b))];
      if (!content.length) content.push(el("button", { type: "button", class: "folder-empty", text: "No boards yet. Create one", onclick: safe(() => newBoardIn(folder)) }));
      rows.push(el("div", { class: "folder-children" }, content));
    }
    return rows;
  };
  return roots.flatMap(render);
}

function renderLinks() {
  if (!state.board || $("#linksPanel").hidden) return;
  const id = state.board.id;
  const neighbors = (state.workspace.links ?? []).filter((pair) => pair.includes(id)).map((pair) => pair.find((other) => other !== id));
  const linked = state.workspace.boards.filter((b) => neighbors.includes(b.id));
  $("#boardLinksList").replaceChildren(...linked.map((board) => el("div", { class: "linked-board" }, [
    el("button", { class: "linked-board-open", onclick: safe(() => go(board.id)) }, [el("span", { class: "link-glyph", text: "↗" }), el("span", {}, [el("strong", { text: board.name }), el("small", { text: folderPath(board.folderId) || "Workspace" })])]),
    el("button", { class: "ghost-btn small", text: "×", "aria-label": `Unlink ${board.name}`, onclick: safe(async () => { await api(`/api/boards/${id}/links`, { method: "DELETE", body: { targetId: board.id } }); await loadWorkspace(); }) }),
  ])));
  if (!linked.length) $("#boardLinksList").append(el("p", { class: "panel-empty", text: "Connect related boards to move between ideas, plans, and notes. Connections appear on both boards." }));
  const query = $("#boardLinkSearch").value.trim().toLowerCase();
  const candidates = state.workspace.boards.filter((b) => b.id !== id && !neighbors.includes(b.id) && `${b.name} ${folderPath(b.folderId)}`.toLowerCase().includes(query));
  $("#boardLinkCandidates").replaceChildren(...candidates.slice(0, 50).map((board) => el("button", { class: "link-candidate", onclick: safe(async () => { await api(`/api/boards/${id}/links`, { method: "POST", body: { targetId: board.id } }); await loadWorkspace(); }) }, [el("span", {}, [el("strong", { text: board.name }), el("small", { text: folderPath(board.folderId) || "Workspace" })]), el("span", { text: "+" })])));
  if (!candidates.length) $("#boardLinkCandidates").append(el("p", { class: "hint", text: query ? "No matching boards." : "Create another board to add a connection." }));
}

export function mountFolders() {
  $("#boardLinksBtn").onclick = () => openPanel("linksPanel");
  $("#boardLinkSearch").oninput = renderLinks;
  on("panel:open", (id) => { if (id === "linksPanel") renderLinks(); });
  const update = () => {
    const current = state.workspace.boards.find((b) => b.id === state.board?.id);
    const folderId = current ? current.folderId : state.board?.folderId;
    const path = folderPath(folderId);
    const breadcrumb = $("#boardFolderLocation");
    const folder = state.workspace.folders.find((f) => f.id === folderId);
    breadcrumb.hidden = !folder;
    breadcrumb.textContent = path;
    breadcrumb.title = `Folder: ${path}`;
    breadcrumb.onclick = folder ? () => folderActions(folder, breadcrumb) : null;
    const count = (state.workspace.links ?? []).filter((pair) => pair.includes(state.board?.id)).length;
    $("#boardLinksCount").textContent = count || "";
    $("#boardLinksBtn").setAttribute("aria-label", count ? `Related boards (${count})` : "Related boards");
    $("#newFolderBtn").hidden = !owner();
    document.querySelectorAll('[data-command="delete-board"], [data-command="recover-board"]').forEach((button) => { button.hidden = !owner(); });
    renderLinks();
  };
  on("workspace", update); on("board:opened", update); on("board:renamed", renderLinks);
  on("folder:share", (folder) => safe(shareFolder)(folder));
}
