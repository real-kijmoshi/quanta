// Direct manipulation on the canvas: arranging, grouping, quick create,
// navigation shortcuts and the pieces that go with them (guides, minimap,
// context menu). `mountDirect()` starts them all; `DIRECT_COMMANDS` adds the
// same actions to the command palette.
import { app, emit, on, shortcut, toast, uid } from "./core.js";
import { canEdit, object, state, transact, updateObjects, updateStrokes } from "./doc.js";
import { align, closeOverGroups, distribute, matchSize, tidy } from "./arrange.js";
import { fitRect, setZoom, fitBoard } from "./view.js";
import { inkSelection } from "./ink.js";
import { childrenOfFrame, nodeFor, select, selectionBounds, startEdit } from "./objects.js";
import { mountGuides } from "./guides.js";
import { addConnected, addSibling, mountQuickCreate } from "./quick-create.js";
import { mountMinimap } from "./minimap.js";
import { mountContextMenu } from "./context-menu.js";

const readOnly = () => !canEdit();

// ------------------------------------------------------------------ arrange

export const ARRANGE_NAMES = {
  "align-left": "Align left",
  "align-center": "Align centres",
  "align-right": "Align right",
  "align-top": "Align top",
  "align-middle": "Align middles",
  "align-bottom": "Align bottom",
  "distribute-x": "Distribute horizontally",
  "distribute-y": "Distribute vertically",
  tidy: "Tidy up into a grid",
  "match-both": "Match size",
  "match-width": "Match width",
  "match-height": "Match height",
};

/** Align, distribute, tidy or match the selected cards as one undo step. */
export function arrangeSelection(kind) {
  if (readOnly()) return false;
  const items = [...app.selection]
    .map(object)
    .filter((o) => o && o.type !== "arrow" && o.type !== "comment" && !o.props?.locked);
  if (items.length < 2) {
    toast("Select two or more cards to arrange them");
    return false;
  }
  const rects = items.map(({ id, x, y, w, h }) => ({ id, x, y, w, h }));
  let patches;
  if (kind.startsWith("align-")) patches = align(rects, kind.slice(6));
  else if (kind === "distribute-x") patches = distribute(rects, "x");
  else if (kind === "distribute-y") patches = distribute(rects, "y");
  else if (kind === "tidy") patches = tidy(rects);
  else if (kind.startsWith("match-")) patches = matchSize(rects, kind.slice(6));
  else return false;
  if (kind.startsWith("distribute") && items.length < 3) {
    toast("Select three or more cards to space them evenly");
    return false;
  }
  if (!patches.size) {
    toast("Already lined up");
    return false;
  }
  // A frame carries the cards inside it, as it does when dragged.
  const picked = new Set(items.map((o) => o.id));
  for (const [id, patch] of [...patches]) {
    const o = object(id);
    if (o?.type !== "frame" || (patch.x === undefined && patch.y === undefined)) continue;
    const dx = (patch.x ?? o.x) - o.x;
    const dy = (patch.y ?? o.y) - o.y;
    for (const childId of childrenOfFrame(o)) {
      const child = object(childId);
      if (!child || picked.has(childId) || child.props?.locked || patches.has(childId)) continue;
      patches.set(childId, { x: child.x + dx, y: child.y + dy });
    }
  }
  transact(() => updateObjects([...patches.keys()], (o) => patches.get(o.id)));
  return true;
}

// ------------------------------------------------------------------- groups

/** What is selected, whether cards or ink: ids to group or ungroup. */
function pickedIds() {
  const ink = inkSelection();
  return {
    objectIds: [...new Set([...app.selection, ...(ink?.objectIds ?? [])])].filter((id) => object(id)),
    strokeIds: [...(ink?.strokeIds ?? [])],
  };
}

export function groupSelection() {
  if (readOnly()) return false;
  const { objectIds, strokeIds } = pickedIds();
  if (objectIds.length + strokeIds.length < 2) {
    toast("Select two or more cards to group them");
    return false;
  }
  const group = uid("g");
  transact(() => {
    updateObjects(objectIds, (o) => ({ props: { ...o.props, group } }));
    if (strokeIds.length) updateStrokes(strokeIds, () => ({ group }));
  });
  // Keep the same things selected; they now move as one.
  if (!inkSelection()) select(objectIds);
  toast("Grouped. Double-click to work inside the group");
  return true;
}

export function ungroupSelection() {
  if (readOnly()) return false;
  const { objectIds, strokeIds } = pickedIds();
  const board = state.board;
  const closed = closeOverGroups({ objectIds, strokeIds }, board.objects, board.strokes ?? {});
  if (!closed.groups.size) {
    toast("Nothing here is grouped");
    return false;
  }
  transact(() => {
    updateObjects([...closed.objectIds], (o) => {
      if (!o.props?.group) return {};
      const props = { ...o.props };
      delete props.group;
      return { props };
    });
    const strokes = [...closed.strokeIds].filter((id) => board.strokes[id]?.group);
    if (strokes.length) updateStrokes(strokes, () => ({ group: undefined }));
  });
  if (!inkSelection()) select([...closed.objectIds], { exact: true });
  return true;
}

// --------------------------------------------------------------- navigation

export function zoomToSelection() {
  const box = selectionBounds() ?? inkSelection()?.bounds;
  if (!box) {
    toast("Select something to zoom to it");
    return;
  }
  fitRect(box, 96, 1.6, { animate: true });
}

export const zoomToFit = () => fitBoard({ animate: true });
export const zoomToActualSize = () => setZoom(1);

// ----------------------------------------------------------------- commands

const arrangeCommand = (id, icon) => ({ id, icon, title: ARRANGE_NAMES[id], run: () => arrangeSelection(id) });

/** Palette entries; ui.js adds them to its list. */
export const DIRECT_COMMANDS = [
  { id: "group", icon: "select", title: "Group the selected cards", keys: shortcut("Ctrl G"), run: groupSelection },
  { id: "ungroup", icon: "select", title: "Ungroup", keys: shortcut("Ctrl ⇧ G"), run: ungroupSelection },
  { id: "zoom-selection", icon: "fit", title: "Zoom to selection", keys: "⇧ 2", run: zoomToSelection },
  { id: "zoom-100", icon: "fit", title: "Zoom to 100%", keys: "⇧ 0", run: zoomToActualSize },
  { id: "toggle-minimap", icon: "board", title: "Show or hide the minimap", run: () => emit("minimap:toggle") },
  arrangeCommand("align-left", "list"),
  arrangeCommand("align-center", "list"),
  arrangeCommand("align-right", "list"),
  arrangeCommand("align-top", "list"),
  arrangeCommand("align-middle", "list"),
  arrangeCommand("align-bottom", "list"),
  arrangeCommand("distribute-x", "list"),
  arrangeCommand("distribute-y", "list"),
  arrangeCommand("tidy", "board"),
  arrangeCommand("match-both", "duplicate"),
  arrangeCommand("match-width", "duplicate"),
  arrangeCommand("match-height", "duplicate"),
];

// ---------------------------------------------------------------- keyboard

const ARROW_DIRECTION = { ArrowUp: "up", ArrowRight: "right", ArrowDown: "down", ArrowLeft: "left" };
const EDITABLE = new Set(["note", "text", "shape"]);

function onKey(event) {
  if (document.querySelector("dialog[open]") || event.defaultPrevented) return;
  const target = event.target;
  if (target?.matches?.("input, textarea, select, [contenteditable='true']")) return;
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key;

  if (mod && !event.altKey && key.toLowerCase() === "g") {
    event.preventDefault();
    event.stopPropagation();
    if (event.shiftKey) ungroupSelection();
    else groupSelection();
    return;
  }
  if (event.shiftKey && !mod && !event.altKey) {
    const action = { Digit2: zoomToSelection, Digit1: zoomToFit, Digit0: zoomToActualSize }[event.code];
    if (action) {
      event.preventDefault();
      event.stopPropagation();
      action();
      return;
    }
  }
  if (app.mode !== "select" || readOnly()) return;
  const only = app.selection.size === 1 ? object([...app.selection][0]) : null;

  // Ctrl+arrow adds a connected card in that direction.
  if (mod && !event.altKey && !event.shiftKey && ARROW_DIRECTION[key] && only && ["note", "shape"].includes(only.type)) {
    event.preventDefault();
    event.stopPropagation();
    addConnected(only, ARROW_DIRECTION[key]);
    return;
  }
  if (mod || event.altKey || !only || only.props?.locked || app.editing) return;
  // Keys meant for a focused button or link stay with it.
  if (target && target !== document.body && !target.closest?.("#canvasShell")) return;
  if (target?.matches?.("button, a, summary")) return;

  // Mind map nodes have their own Tab and Enter; see library.js.
  if (key === "Tab" && !event.shiftKey && !only.props?.mind && ["note", "shape"].includes(only.type)) {
    event.preventDefault();
    event.stopPropagation();
    addSibling(only.id);
    return;
  }
  // Typing on a selected card starts editing it, with that first character.
  if (EDITABLE.has(only.type) && key.length === 1 && key !== " " && (!event.shiftKey || /\p{L}/u.test(key))) {
    event.preventDefault();
    event.stopPropagation();
    startEdit(only.id);
    const area = nodeFor(only.id)?.querySelector("textarea");
    if (area && !area.readOnly) {
      area.setRangeText(key, area.selectionStart, area.selectionEnd, "end");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
}

export function mountDirect() {
  mountGuides();
  mountQuickCreate();
  mountMinimap();
  mountContextMenu();
  // Capture phase: these keys must win over single-letter tool shortcuts.
  document.addEventListener("keydown", onKey, true);
  on("direct:act", ({ act, value }) => {
    if (act === "group") groupSelection();
    else if (act === "ungroup") ungroupSelection();
    else if (act === "arrange") arrangeSelection(value);
  });
}
