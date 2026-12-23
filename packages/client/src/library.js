// Insert library: ready-made cards (kanban, table, link), mind-map
// keyboard building, the Insert panel and one-click new
// boards. Shared files only call mountLibrary() and
// handleLibraryKeys(event).
import { $, app, el, emit, on, toast, uid } from "./core.js";
import {
  addObject,
  beginGesture,
  canEdit,
  createBoard,
  defaultSize,
  derivedText,
  endGesture,
  object,
  objectList,
  state,
  transact,
  updateObject,
  updateObjects,
} from "./doc.js";
import { createObjectAt, nodeFor, registerCardType, select, startEdit, stopEdit } from "./objects.js";
import { panBy, screenToWorld, shellRect, view, viewportWorldRect } from "./view.js";
import { defaultLinkProps, findFreeSpot, linkInfo, linkText, parseLinkAddress } from "./links.js";
import {
  KANBAN_COLORS,
  defaultKanbanProps,
  kanbanCard,
  kanbanText,
  normalizeKanban,
} from "./kanban.js";
import { defaultTableProps, normalizeTable, tableCard, tableText } from "./table.js";
import {
  defaultStickerProps,
  normalizeSticker,
  stickerCard,
  stickerText,
} from "./stickers.js";
import { switchBoard } from "./sidebar.js";
import { createMindMap, hiddenMindIds, isMindNode } from "./mindmap.js";

let mounted = false;
let mind = null;
let insertPanel = null;


// ----------------------------------------------------------------- card types

function linkCard(api) {
  const current = (node) => api.object(node.dataset.id);
  const editable = () => api.canEdit?.() !== false;

  const apply = (node, input) => {
    const obj = current(node);
    if (!obj || !editable()) return false;
    const raw = input.value.trim();
    if (!raw) {
      const empty = defaultLinkProps();
      api.save(obj.id, empty);
      return true;
    }
    const info = linkInfo(raw);
    const error = node.querySelector(".lnk-error");
    if (!info) {
      node.classList.add("lnk-invalid");
      if (error) {
        error.hidden = false;
        error.textContent = "Enter a full web address, for example example.com/page";
      }
      input.setAttribute("aria-invalid", "true");
      return false;
    }
    node.classList.remove("lnk-invalid");
    input.removeAttribute("aria-invalid");
    api.save(obj.id, info);
    return true;
  };

  const build = (node) => {
    node.addEventListener("pointerdown", (event) => {
      if (event.target.closest("input, a, button")) event.stopPropagation();
    });
    node.addEventListener("dblclick", (event) => {
      if (event.target.closest("input, a")) event.stopPropagation();
    });
    node.addEventListener("focusin", () => node.classList.add("editing"));
    node.addEventListener("focusout", () => {
      if (!node.contains(document.activeElement)) node.classList.remove("editing");
    });
    node.addEventListener("change", (event) => {
      const input = event.target.closest(".lnk-input");
      if (input) apply(node, input);
    });
    node.addEventListener("keydown", (event) => {
      const input = event.target.closest(".lnk-input");
      if (!input) return;
      if (event.key === "Enter") {
        event.preventDefault();
        if (apply(node, input)) input.blur();
      } else if (event.key === "Escape") {
        event.preventDefault();
        const obj = current(node);
        input.value = obj?.props?.url ?? "";
        input.blur();
      }
    });
    node.addEventListener("paste", (event) => {
      const input = event.target.closest(".lnk-input");
      if (!input) return;
      setTimeout(() => {
        if (input.isConnected) apply(node, input);
      }, 0);
    });
  };

  const render = (node, obj) => {
    const props = obj.props?.url ? linkInfo(obj.props.url) ?? defaultLinkProps() : { ...defaultLinkProps(), ...obj.props };
    const active = document.activeElement;
    const activeInput = active && node.contains(active) ? active : null;
    const typed = activeInput?.classList?.contains("lnk-input") ? activeInput.value : null;
    const dirty = typed != null && typed !== (node._lastObj?.props?.url ?? "");
    const cursor = activeInput && typeof activeInput.selectionStart === "number" ? [activeInput.selectionStart, activeInput.selectionEnd] : null;
    const input = el("input", {
      class: "lnk-input",
      value: props.url || "",
      placeholder: "Paste a web address",
      spellcheck: "false",
      autocomplete: "off",
      "aria-label": "Web address",
      dataset: { key: "lnk-url" },
    });
    input.value = dirty ? typed : props.url ?? "";
    input.readOnly = !editable();
    // Only a real web address becomes a link, whatever was stored on the card.
    const preview = linkInfo(props.url)
      ? el("a", {
          class: "lnk-preview",
          href: linkInfo(props.url).url,
          target: "_blank",
          rel: "noopener noreferrer",
          title: props.title,
        }, [
          el("span", { class: "lnk-letter", dataset: { color: props.color || "blue" }, text: props.letter || "?" }),
          el("span", { class: "lnk-copy" }, [
            el("strong", { text: props.title || props.host || "Link" }),
            el("small", { text: props.host || "" }),
          ]),
        ])
      : el("div", { class: "lnk-empty", text: "Paste a link. The title and letter come from the address itself." });
    const error = el("p", { class: "lnk-error", role: "alert", hidden: true });
    node.replaceChildren(
      el("header", { class: "lnk-top" }, [el("span", { class: "lnk-tag", text: "Link" }), el("span", { class: "lnk-hint", text: "No page fetch" })]),
      input,
      preview,
      error,
    );
    node.classList.toggle("lnk-invalid", !props.url && Boolean(typed?.trim()) && !linkInfo(typed));
    node._lastObj = obj;
    if (dirty) {
      input.value = typed;
      input.focus();
      if (cursor) input.setSelectionRange(cursor[0], cursor[1]);
    } else if (typed != null) {
      input.focus();
      if (cursor) input.setSelectionRange(cursor[0], cursor[1]);
    }
  };

  const edit = (node) => {
    const input = node.querySelector(".lnk-input");
    input?.focus();
    input?.select?.();
  };

  return { build, render, edit };
}

// ------------------------------------------------------------- world insertion

function viewCenterWorld() {
  const box = shellRect();
  return screenToWorld(box.left + box.width / 2, box.top + box.height / 2);
}

function pointerWorldPoint() {
  const box = shellRect();
  const pointer = app.pointer;
  if (pointer && pointer.x >= box.left && pointer.x <= box.right && pointer.y >= box.top && pointer.y <= box.bottom) {
    return screenToWorld(pointer.x, pointer.y);
  }
  return viewCenterWorld();
}

function boundsOf(list) {
  if (!list?.length) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const item of list) {
    left = Math.min(left, item.x);
    top = Math.min(top, item.y);
    right = Math.max(right, item.x + item.w);
    bottom = Math.max(bottom, item.y + item.h);
  }
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function occupiedRects() {
  return objectList()
    .filter((item) => item.type !== "arrow" && item.w > 0 && item.h > 0)
    .map((item) => ({ x: item.x, y: item.y, w: item.w, h: item.h }));
}

function freeCentre(size, at) {
  const centre = at ?? viewCenterWorld();
  if (at) return centre;
  const desired = { x: centre.x - size.w / 2, y: centre.y - size.h / 2, w: size.w, h: size.h };
  const spot = findFreeSpot(desired, occupiedRects(), 64);
  return { x: spot.x + spot.w / 2, y: spot.y + spot.h / 2 };
}

function revealRect(rect, margin = 24) {
  if (!rect || !state.board) return;
  const visible = viewportWorldRect();
  const zoom = view.zoom;
  const pad = margin / zoom;
  const axis = (start, size, from, to) => {
    const room = to - from;
    if (size > room - pad * 2) return ((from + to) / 2 - (start + size / 2)) * zoom;
    if (start < from + pad) return (from + pad - start) * zoom;
    if (start + size > to - pad) return (to - pad - start - size) * zoom;
    return 0;
  };
  const dx = axis(rect.x, rect.w, visible.x, visible.r);
  const dy = axis(rect.y, rect.h, visible.y, visible.b);
  if (dx || dy) panBy(Math.round(dx), Math.round(dy));
}

export function insertObjects(objects, at, { reveal = false } = {}) {
  const list = objects ?? [];
  if (!list.length || !state.board || !canEdit()) return [];
  const bounds = boundsOf(list);
  const target = at ?? { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 };
  const dx = Math.round(target.x - (bounds.x + bounds.w / 2));
  const dy = Math.round(target.y - (bounds.y + bounds.h / 2));
  const idMap = new Map();
  for (const item of list) idMap.set(item.id, uid(item.type.slice(0, 2) || "o"));
  const added = [];
  transact(() => {
    for (const item of list) {
      const props = structuredClone(item.props ?? {});
      if (props.mind) {
        props.mind.root = idMap.get(props.mind.root) ?? props.mind.root;
        props.mind.parent = props.mind.parent ? idMap.get(props.mind.parent) ?? null : null;
      }
      if (item.type === "arrow") {
        props.from = item.props?.from ? idMap.get(item.props.from) ?? null : null;
        props.to = item.props?.to ? idMap.get(item.props.to) ?? null : null;
      }
      const made = addObject({
        id: idMap.get(item.id),
        type: item.type,
        x: Math.round(item.x + dx),
        y: Math.round(item.y + dy),
        w: item.w,
        h: item.h,
        text: item.text ?? "",
        props,
      });
      added.push(made);
    }
  });
  if (added.length) {
    const mindRoot = added.find((item) => item.type === "shape" && item.props?.mind && item.props.mind.parent == null);
    select(mindRoot ? [mindRoot.id] : added.map((item) => item.id));
    if (reveal) revealRect(boundsOf(added));
  }
  return added;
}

export function insertCard(cardType, at = null, extra = {}) {
  if (!state.board || !canEdit()) return null;
  let props = extra.props;
  let text = extra.text;
  if (cardType === "kanban") {
    props = props ? normalizeKanban(props) : defaultKanbanProps();
    text = kanbanText(props);
  } else if (cardType === "table") {
    props = props ? normalizeTable(props) : defaultTableProps();
    text = tableText(props);
  } else if (cardType === "sticker") {
    props = props ? normalizeSticker(props) : defaultStickerProps();
    text = stickerText(props);
  } else if (cardType === "link") {
    props = props ? { ...defaultLinkProps(), ...props } : defaultLinkProps();
    text = linkText(props);
  }
  let point = at;
  let reveal = false;
  if (!point) {
    const fallback = defaultSize(cardType);
    const size = { w: extra.w ?? fallback.w, h: extra.h ?? fallback.h };
    point = freeCentre(size, null);
    reveal = true;
  }
  const obj = createObjectAt(cardType, point, { ...extra, props, text, edit: extra.edit ?? false });
  if (reveal && obj) revealRect({ x: obj.x, y: obj.y, w: obj.w, h: obj.h });
  return obj;
}

// ------------------------------------------------------------------- mind DOM

let mindShown = false;
function syncMindDom() {
  if (!state.board) return;
  const world = $("#world");
  if (!world) return;
  const objects = objectList();
  // Runs on every change, so boards without a mind map must cost nothing.
  const parents = new Set();
  let found = false;
  for (const obj of objects) if (obj.props?.mind) { found = true; parents.add(obj.props.mind.parent); }
  if (!found && !mindShown) return;
  mindShown = found;
  const hidden = hiddenMindIds(objects);
  for (const obj of objects) {
    const node = nodeFor(obj?.id);
    if (!node) continue;
    if (obj.type === "shape" && obj.props?.mind) {
      const isHidden = hidden.has(obj.id);
      node.classList.toggle("mind-hidden", isHidden);
      const hasChildren = parents.has(obj.id);
      const existing = node.querySelector(".mind-toggle");
      if (!hasChildren) {
        existing?.remove();
        continue;
      }
      const collapsed = Boolean(obj.props.mind.collapsed);
      let button = existing;
      if (!button) {
        button = el("button", { class: "mind-toggle", type: "button" });
        button.addEventListener("pointerdown", (event) => event.stopPropagation());
        button.addEventListener("dblclick", (event) => event.stopPropagation());
        button.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!canEdit()) return;
          const id = button.closest(".obj")?.dataset.id;
          if (id) mind?.toggle(id);
        });
        node.append(button);
      }
      button.textContent = collapsed ? "+" : "−";
      button.title = collapsed ? "Expand branch" : "Collapse branch";
      button.setAttribute("aria-label", `${collapsed ? "Expand" : "Collapse"} branch of ${obj.text || "node"}`);
      button.setAttribute("aria-expanded", String(!collapsed));
      button.hidden = !canEdit();
    } else if (obj.type === "arrow") {
      const fromHidden = obj.props?.from ? hidden.has(obj.props.from) : false;
      const toHidden = obj.props?.to ? hidden.has(obj.props.to) : false;
      node.classList.toggle("mind-hidden", fromHidden || toHidden);
    }
  }
}

// ------------------------------------------------------------------ new board

// One click: an empty board in the folder you are working in, opened with its
// name selected so you can type a better one straight away.
let creating = false;
export async function newBoard() {
  if (creating) return null;
  creating = true;
  try {
    const folderId = state.board?.folderId ?? state.workspace?.access?.folderId ?? null;
    const board = await createBoard("Untitled board", folderId, { objects: {}, strokes: {}, settings: { background: "dots" } });
    await switchBoard(board.id);
    const name = $("#boardName");
    name?.focus();
    name?.select?.();
    return board;
  } catch (cause) {
    toast(`Could not create a board. ${cause?.message ?? "Please try again."}`);
    return null;
  } finally {
    creating = false;
  }
}

// ---------------------------------------------------------------- insert panel

function ensureInsertPanel() {
  if (insertPanel) return insertPanel;
  insertPanel = el("aside", { class: "panel insert-panel", id: "insertPanel", hidden: true, "aria-label": "Insert" });
  const close = el("button", { class: "panel-close", type: "button", "aria-label": "Close insert panel", text: "×" });
  const body = el("div", { class: "insert-body" });
  insertPanel.append(el("header", {}, [el("h2", { text: "Insert" }), close]), body);
  document.body.append(insertPanel);

  close.addEventListener("click", closeInsertPanel);
  renderInsertBody(body);
  return insertPanel;
}

function dragPayload(event, payload) {
  if (event.dataTransfer) {
    event.dataTransfer.setData("text/x-quanta-insert", JSON.stringify(payload));
    event.dataTransfer.setData("text/plain", payload.label ?? payload.id ?? payload.card ?? "");
    event.dataTransfer.effectAllowed = "copy";
  }
}

function droppableButton(attrs, payload) {
  const button = el("button", { ...attrs, type: "button", draggable: "true" });
  button.addEventListener("dragstart", (event) => dragPayload(event, payload));
  button.addEventListener("dragend", () => {});
  return button;
}

function renderInsertBody(body) {
  const cards = [
    { card: "kanban", name: "Kanban board", hint: "Columns, cards and done count", glyph: "▥" },
    { card: "table", name: "Table", hint: "Cells, header and spreadsheet paste", glyph: "▦" },
    { card: "link", name: "Link card", hint: "Paste an address, no page fetch", glyph: "↗" },
  ];
  const grid = el("div", { class: "insert-card-grid" });
  for (const item of cards) {
    const button = droppableButton(
      { class: "insert-card insert-tile", "aria-label": `Insert ${item.name}` },
      { kind: "card", card: item.card, label: item.name },
    );
    button.append(
      el("span", { class: "insert-glyph", "aria-hidden": "true", text: item.glyph }),
      el("span", { class: "insert-card-text" }, [el("strong", { text: item.name }), el("small", { text: item.hint })]),
    );
    button.addEventListener("click", () => {
      insertCard(item.card);
      closeInsertPanel();
    });
    grid.append(button);
  }
  body.replaceChildren(
    el("p", { class: "panel-intro", text: "Click to add at the centre of the view, or drag onto the board." }),
    grid,
  );
}

export function openInsertPanel() {
  if (!canEdit()) return;
  const panel = ensureInsertPanel();
  for (const other of document.querySelectorAll(".panel")) {
    if (other !== panel) {
      other.hidden = true;
      other.classList.remove("open");
    }
  }
  panel.hidden = false;
  panel.classList.add("open");
  emit("panel:open", "insertPanel");
  panel.querySelector(".insert-card")?.focus({ preventScroll: true });
}

export function closeInsertPanel() {
  if (!insertPanel) return;
  insertPanel.hidden = true;
  insertPanel.classList.remove("open");
}

function toggleInsertPanel() {
  if (insertPanel && !insertPanel.hidden) closeInsertPanel();
  else openInsertPanel();
}

// ------------------------------------------------------------------ drag/drop

function installCanvasDrop() {
  const shell = $("#canvasShell");
  if (!shell) return;
  const hasType = (event) => [...(event.dataTransfer?.types ?? [])].includes("text/x-quanta-insert");
  shell.addEventListener("dragenter", (event) => {
    if (hasType(event) && canEdit()) shell.classList.add("insert-drop");
  });
  shell.addEventListener("dragover", (event) => {
    if (!hasType(event) || !canEdit()) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    shell.classList.add("insert-drop");
  });
  shell.addEventListener("dragleave", (event) => {
    if (event.target === shell) shell.classList.remove("insert-drop");
  });
  shell.addEventListener("drop", (event) => {
    if (!hasType(event)) return;
    event.preventDefault();
    shell.classList.remove("insert-drop");
    const raw = event.dataTransfer?.getData("text/x-quanta-insert");
    let payload;
    try {
      payload = JSON.parse(raw || "");
    } catch {
      return;
    }
    if (!state.board || !canEdit()) return;
    const at = screenToWorld(event.clientX, event.clientY);
    if (payload.kind === "card") insertCard(payload.card, at);
    closeInsertPanel();
  });
}

function installPasteLink() {
  document.addEventListener("paste", (event) => {
    if (document.querySelector("dialog[open]")) return;
    if (event.target?.matches?.("input, textarea, select, [contenteditable='true']")) return;
    const text = event.clipboardData?.getData("text/plain")?.trim() ?? "";
    if (!text || /\s/.test(text)) return;
    const info = linkInfo(text);
    if (!info || !state.board || !canEdit()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    insertCard("link", pointerWorldPoint(), { props: info, text: linkText(info) });
    toast("Link card added");
  }, true);
}

// ------------------------------------------------------------------ keyboard

export function handleLibraryKeys(event) {
  if (event.defaultPrevented) return false;
  if (document.querySelector("dialog[open]")) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.target?.matches?.("input, textarea, select, [contenteditable='true']")) return false;
  if (canEdit() && mind?.keyDown(event)) return true;
  if (event.key && event.key.toLowerCase() === "i" && !event.shiftKey && mounted && canEdit()) {
    event.preventDefault();
    toggleInsertPanel();
    return true;
  }
  return false;
}

// --------------------------------------------------------------------- mount

export function mountLibrary() {
  if (mounted) return;
  mounted = true;
  const apiForCard = {
    object,
    select,
    canEdit,
    beginGesture,
    endGesture,
    zoom: () => view.zoom,
    updateProps(id, props, text, options) {
      return updateObject(id, { props, text }, options);
    },
  };
  derivedText.kanban = kanbanText;
  derivedText.table = tableText;
  registerCardType("kanban", kanbanCard(apiForCard));
  registerCardType("table", tableCard(apiForCard));
  registerCardType("sticker", stickerCard());
  registerCardType("link", linkCard({
    object,
    canEdit,
    save(id, props) {
      return updateObject(id, { props, text: linkText(props) });
    },
  }));

  mind = createMindMap({
    object,
    objectList,
    addObject,
    updateObject,
    updateObjects: (ids, patcher, options) => updateObjects(ids, patcher, options),
    transact,
    select,
    selection: () => app.selection,
  });

  on("mind:child", (id) => mind.addChild(id));
  on("library:new-board", () => newBoard());
  ensureInsertPanel();
  installCanvasDrop();
  installPasteLink();

  on("library:open", openInsertPanel);
  on("doc:changed", ({ ids } = {}) => {
    if (ids == null || ids.length) syncMindDom();
  });
  on("board:opened", () => {
    syncMindDom();
    if (!canEdit()) closeInsertPanel();
  });
  queueMicrotask(syncMindDom);
}

export {
  linkInfo,
  linkText,
  parseLinkAddress,
  kanbanText,
  tableText,
  stickerText,
  hiddenMindIds,
  isMindNode,
};
