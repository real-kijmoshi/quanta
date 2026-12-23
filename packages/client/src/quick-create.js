// Quick create: four small plus handles around a hovered or selected note or
// shape. Click one to add a connected card of the same kind in that direction,
// drag one to draw a connector (dropping on empty canvas offers a new card
// there). The same actions are on Ctrl+arrow and Tab.
import { $, app, el, on } from "./core.js";
import { addObject, beginGesture, cancelGesture, canEdit, endGesture, object, objectList, transact, updateObject } from "./doc.js";
import { connectorDefaults, fromEndpoints } from "./arrows.js";
import { isDirection, placeNeighbor } from "./geometry.js";
import { nodeFor, objectAt, select, startEdit } from "./objects.js";
import { screenToWorld, view } from "./view.js";
import { glyph } from "./direct-icons.js";

const KINDS = new Set(["note", "shape"]);
const DIRECTIONS = ["up", "right", "down", "left"];
const SIDE = { up: "t", right: "r", down: "b", left: "l" };
// Screen pixels between a card's edge and its handle; fingers get larger ones.
const HANDLE_OFFSET = globalThis.matchMedia?.("(pointer: coarse)").matches ? 32 : 16;

let layer = null;
let handles = null;
let target = null; // the card the handles belong to
let hovered = null;
let hideTimer = 0;
let menu = null;

const readOnly = () => !canEdit();
const canHaveHandles = (obj) => obj && KINDS.has(obj.type) && !obj.props?.locked && !readOnly();

export function mountQuickCreate() {
  const shell = $("#canvasShell");
  layer = el("div", { class: "qc-layer", "aria-hidden": "false" });
  handles = DIRECTIONS.map((direction) => {
    const button = el("button", {
      class: "qc-handle",
      type: "button",
      dataset: { dir: direction },
      title: `Add a connected card ${direction === "up" ? "above" : direction === "down" ? "below" : `to the ${direction}`} (drag to draw a connector)`,
      "aria-label": `Add a connected card ${direction === "up" ? "above" : direction === "down" ? "below" : `to the ${direction}`}`,
      tabindex: "-1",
    }, [glyph("plus-small")]);
    button.addEventListener("pointerdown", (event) => beginHandleDrag(event, direction));
    button.addEventListener("click", (event) => {
      // Pointer clicks are handled by the drag; this is for keyboard activation.
      if (event.detail === 0 && target) addConnected(target, direction);
    });
    layer.append(button);
    return button;
  });
  shell.append(layer);
  layer.hidden = true;

  const world = $("#world");
  world.addEventListener("pointerover", (event) => {
    if (drag || app.mode !== "select") return;
    const node = event.target.closest?.(".obj");
    if (!node) return;
    clearTimeout(hideTimer);
    hovered = node.dataset.id;
    update();
  });
  world.addEventListener("pointerout", (event) => {
    if (drag || !event.target.closest?.(".obj")) return;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hovered = null;
      update();
    }, 280);
  });
  layer.addEventListener("pointerenter", () => clearTimeout(hideTimer));
  layer.addEventListener("pointerleave", () => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hovered = null;
      update();
    }, 280);
  });
  on("selection", update);
  on("view", update);
  on("mode", update);
  on("doc:changed", ({ ids } = {}) => {
    if (target && (!ids || ids.includes(target.id))) update();
  });
  on("quick:sibling", (id) => addSibling(id));
  document.addEventListener("pointerdown", (event) => {
    if (menu && !event.target.closest(".qc-menu")) closeMenu();
  }, true);
}

/** The card the handles should be on: the only selected card, or the one under the pointer. */
function pick() {
  if (app.mode !== "select" || document.body.classList.contains("presenting")) return null;
  if (app.selection.size === 1 && !app.editing) {
    const only = object([...app.selection][0]);
    if (canHaveHandles(only)) return only;
    // The ends of a selected arrow lie right where the card's handles would be.
    if (only?.type === "arrow") return null;
  }
  if (app.selection.size > 1 || app.editing) return null;
  const over = hovered ? object(hovered) : null;
  return canHaveHandles(over) ? over : null;
}

function update() {
  if (!layer) return;
  if (drag) return;
  target = pick();
  layer.hidden = !target;
  if (!target) return;
  const z = view.zoom;
  const x = target.x * z + view.x;
  const y = target.y * z + view.y;
  const w = target.w * z;
  const h = target.h * z;
  // On a tiny card they would cover it and each other.
  layer.hidden = Math.min(w, h) < 44;
  if (layer.hidden) return;
  // Handles sit just outside each side and keep their size at every zoom level.
  const spots = { up: [x + w / 2, y - HANDLE_OFFSET], right: [x + w + HANDLE_OFFSET, y + h / 2], down: [x + w / 2, y + h + HANDLE_OFFSET], left: [x - HANDLE_OFFSET, y + h / 2] };
  for (const button of handles) {
    const [px, py] = spots[button.dataset.dir];
    button.style.transform = `translate(${px.toFixed(1)}px, ${py.toFixed(1)}px) translate(-50%, -50%)`;
  }
}

// ----------------------------------------------------------- creating cards

const obstacles = () => objectList().filter((o) => o.type !== "arrow" && o.type !== "comment").map((o) => ({ x: o.x, y: o.y, w: o.w, h: o.h }));

/** The look of a new card matches the one it grows from: same kind, size and colour. */
function copyOf(source, position) {
  return addObject({ type: source.type, x: position.x, y: position.y, w: source.w, h: source.h, text: "", props: copyProps(source) });
}

export function connect(fromId, toId) {
  return addObject({ type: "arrow", x: 0, y: 0, w: 1, h: 1, props: { from: fromId, to: toId, ...connectorDefaults() } });
}

/** Add a card beside `source`, joined to it by a connector, and start typing in it. */
export function addConnected(source, direction) {
  if (!canHaveHandles(source) || !isDirection(direction)) return null;
  let created = null;
  transact(() => {
    const position = placeNeighbor(source, direction, obstacles());
    created = copyOf(source, position);
    connect(source.id, created.id);
  });
  select([created.id]);
  startEdit(created.id);
  return created;
}

/** Tab: a new card at the same level as `id`, joined to the same parent when there is one. */
export function addSibling(id) {
  const source = object(id);
  if (!canHaveHandles(source)) return null;
  const incoming = objectList().find((o) => o.type === "arrow" && o.props?.to === id && o.props?.from && object(o.props.from));
  const parent = incoming ? object(incoming.props.from) : null;
  // A sibling goes beside its card, across the direction the connector comes from.
  let direction = "right";
  if (parent) {
    const horizontalFlow = Math.abs(parent.x + parent.w / 2 - (source.x + source.w / 2)) / (parent.w + source.w) >= Math.abs(parent.y + parent.h / 2 - (source.y + source.h / 2)) / (parent.h + source.h);
    direction = horizontalFlow ? "down" : "right";
  }
  let created = null;
  transact(() => {
    const position = placeNeighbor(source, direction, obstacles());
    created = copyOf(source, position);
    if (parent) connect(parent.id, created.id);
  });
  select([created.id]);
  startEdit(created.id);
  return created;
}

// ------------------------------------------------------------ connector drag

let drag = null;

function beginHandleDrag(event, direction) {
  if (event.button !== 0 || !target) return;
  event.preventDefault();
  event.stopPropagation();
  const source = target;
  drag = { direction, source, pointerId: event.pointerId, screen: { x: event.clientX, y: event.clientY }, arrow: null, hover: null };
  const button = event.currentTarget;
  try {
    button.setPointerCapture(event.pointerId);
  } catch {
    /* synthetic pointer */
  }
  const move = (e) => onMove(e);
  const stop = () => {
    button.removeEventListener("pointermove", move);
    button.removeEventListener("pointerup", up);
    button.removeEventListener("pointercancel", up);
    document.removeEventListener("keydown", key, true);
  };
  const up = (e) => {
    stop();
    onUp(e);
  };
  const key = (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    stop();
    setLinkTarget(null);
    layer.classList.remove("dragging");
    const { gesture } = drag;
    drag = null;
    if (gesture) cancelGesture();
    update();
  };
  button.addEventListener("pointermove", move);
  button.addEventListener("pointerup", up);
  button.addEventListener("pointercancel", up);
  document.addEventListener("keydown", key, true);
}

function setLinkTarget(id) {
  if (drag.link === id) return;
  if (drag.link) nodeFor(drag.link)?.classList.remove("link-target");
  drag.link = id;
  if (id) nodeFor(id)?.classList.add("link-target");
}

function onMove(event) {
  if (!drag) return;
  const distance = Math.hypot(event.clientX - drag.screen.x, event.clientY - drag.screen.y);
  if (!drag.arrow && distance < 6) return;
  const point = screenToWorld(event.clientX, event.clientY);
  const source = drag.source;
  const side = SIDE[drag.direction];
  const start = { x: source.x + source.w / 2, y: source.y + source.h / 2 };
  if (side === "r") start.x = source.x + source.w + 6;
  else if (side === "l") start.x = source.x - 6;
  else if (side === "b") start.y = source.y + source.h + 6;
  else start.y = source.y - 6;
  const box = fromEndpoints(start, point);
  if (!drag.arrow) {
    beginGesture();
    drag.gesture = true;
    layer.classList.add("dragging");
    drag.arrow = addObject({ type: "arrow", x: box.x, y: box.y, w: box.w, h: box.h, props: { flip: box.flip, from: source.id, sa: side, ...connectorDefaults() } });
  } else {
    const arrow = object(drag.arrow.id);
    if (arrow) updateObject(arrow.id, { x: box.x, y: box.y, w: box.w, h: box.h, props: { ...arrow.props, flip: box.flip } }, { history: false });
  }
  drag.hover = objectAt(point, new Set([drag.arrow.id, source.id]))?.id ?? null;
  setLinkTarget(drag.hover);
  drag.point = point;
}

function onUp(event) {
  if (!drag) return;
  const current = drag;
  setLinkTarget(null);
  layer.classList.remove("dragging");
  drag = null;
  if (!current.arrow) {
    // A click, not a drag: add the card.
    addConnected(current.source, current.direction);
    return;
  }
  const arrow = object(current.arrow.id);
  const point = screenToWorld(event.clientX, event.clientY);
  if (arrow && current.hover) updateObject(arrow.id, { props: { ...arrow.props, to: current.hover } }, { history: false });
  if (current.gesture) endGesture();
  select([current.arrow.id]);
  if (!current.hover) offerNewCard(current, point, event);
}

// ---------------------------------------------------- "make a card here" menu

function closeMenu() {
  menu?.remove();
  menu = null;
}

function offerNewCard(from, point, event) {
  closeMenu();
  const source = from.source;
  const choices = [
    [source.type === "note" ? "note" : "shape", source.type === "note" ? "Note" : "Shape"],
    ...(source.type === "note" ? [["shape", "Shape"]] : [["note", "Note"]]),
    ["text", "Text"],
  ];
  const shell = $("#canvasShell");
  const box = shell.getBoundingClientRect();
  menu = el("div", { class: "qc-menu", role: "menu", "aria-label": "Add a card here" }, [
    el("span", { class: "qc-menu-title", text: "Add here" }),
    ...choices.map(([type, label]) => el("button", {
      type: "button",
      role: "menuitem",
      text: label,
      onclick: () => {
        closeMenu();
        const arrowId = from.arrow.id;
        let created = null;
        transact(() => {
          const size = type === "text" ? { w: 240, h: 60 } : { w: source.w, h: source.h };
          const props = type === source.type ? copyProps(source) : type === "note" ? { color: "yellow" } : {};
          created = addObject({ type, x: Math.round(point.x - size.w / 2), y: Math.round(point.y - size.h / 2), ...size, text: "", props });
          const arrow = object(arrowId);
          if (arrow) updateObject(arrow.id, { props: { ...arrow.props, to: created.id } });
        });
        select([created.id]);
        startEdit(created.id);
      },
    })),
    el("button", { type: "button", role: "menuitem", class: "qc-skip", text: "Leave line", onclick: closeMenu }),
  ]);
  menu.style.left = `${Math.min(event.clientX - box.left + 10, box.width - 190)}px`;
  menu.style.top = `${Math.min(event.clientY - box.top + 10, box.height - 60)}px`;
  menu.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      closeMenu();
    }
  });
  shell.append(menu);
  menu.querySelector("button")?.focus({ preventScroll: true });
}

function copyProps(source) {
  const props = { ...source.props };
  delete props.group;
  delete props.locked;
  return props;
}
