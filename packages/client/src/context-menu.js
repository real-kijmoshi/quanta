// The right-click menu. It offers what makes sense for what is under the
// pointer: the board itself, one card, several cards, or a connector.
import { app, el, emit, on, setPrefs, shortcut, toast } from "./core.js";
import { canEdit, object, objectList, raiseObjects, removeObjects, duplicateObjects, updateObjects } from "./doc.js";
import { clearSelection, createObjectAt, NOTE_COLORS, select, selectAll, startEdit } from "./objects.js";
import { addConnected } from "./quick-create.js";
import { fitBoard, setZoom } from "./view.js";
import { glyph } from "./direct-icons.js";
import { ARRANGE_NAMES, arrangeSelection, groupSelection, ungroupSelection, zoomToSelection } from "./direct.js";
import { ROUTES } from "./connectors.js";

let menu = null;
let opener = null;

const press = (key, extra = {}) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }));

export function mountContextMenu() {
  on("contextmenu:open", open);
  document.addEventListener("pointerdown", (event) => {
    if (menu && !event.target.closest?.(".ctx-menu")) close();
  }, true);
  window.addEventListener("blur", close);
  on("view", () => menu && close());
}

export function close({ refocus = false } = {}) {
  menu?.remove();
  menu = null;
  if (refocus) opener?.focus?.({ preventScroll: true });
}

const item = (label, run, { keys = "", danger = false, disabled = false } = {}) =>
  el("button", { class: `ctx-item${danger ? " danger" : ""}`, type: "button", role: "menuitem", disabled: disabled ? true : null, onclick: () => { close({ refocus: true }); run(); } }, [
    el("span", { text: label }),
    keys ? el("kbd", { text: keys }) : null,
  ]);

const rule = () => el("hr", { class: "ctx-rule", role: "separator" });

const row = (label, buttons) => el("div", { class: "ctx-row", role: "group", "aria-label": label }, buttons);

function iconButton(name, title, run) {
  const button = el("button", { class: "ctx-icon", type: "button", role: "menuitem", title, "aria-label": title, onclick: () => { run(); } });
  button.append(glyph(name));
  return button;
}

function build(target, at) {
  const ids = [...app.selection];
  const items = ids.map(object).filter(Boolean);
  const readOnly = !canEdit();
  const parts = [];

  if (!items.length) {
    if (!readOnly) {
      parts.push(
        item("Add a note here", () => createObjectAt("note", at), { keys: "N" }),
        item("Add text here", () => createObjectAt("text", at), { keys: "T" }),
        item("Add a shape here", () => createObjectAt("shape", at), { keys: "R" }),
        item("Add a frame here", () => createObjectAt("frame", at), { keys: "G" }),
        rule(),
        item("Paste", () => {
          app.pointer = { x: target.x, y: target.y };
          document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData: new DataTransfer(), bubbles: true, cancelable: true }));
        }, { keys: shortcut("Ctrl V") }),
      );
    }
    parts.push(
      item("Select everything", selectAll, { keys: shortcut("Ctrl A"), disabled: !objectList().length }),
      rule(),
      item("Fit the board", () => fitBoard({ animate: true }), { keys: "⇧ 1" }),
      item("Zoom to 100%", () => setZoom(1), { keys: "⇧ 0" }),
      item("Show or hide the minimap", () => emit("minimap:toggle")),
    );
    return parts;
  }

  if (readOnly) {
    parts.push(item("Zoom to selection", zoomToSelection, { keys: "⇧ 2" }));
    return parts;
  }

  const only = items.length === 1 ? items[0] : null;
  const types = new Set(items.map((o) => o.type));
  if (only && ["note", "text", "shape", "math", "plot", "code"].includes(only.type)) parts.push(item("Edit", () => startEdit(only.id), { keys: "Enter" }));
  if (only && ["note", "shape"].includes(only.type) && !only.props?.locked) parts.push(item("Add a connected card", () => addConnected(only, "right"), { keys: shortcut("Ctrl →") }));
  if (only?.type === "arrow") {
    parts.push(
      row("Line", ROUTES.map((route) => iconButton(`route-${route}`, { straight: "Straight line", curve: "Curved line", elbow: "Elbow line" }[route], () => {
        setPrefs("connector:route", route);
        updateObjects(ids, (o) => ({ props: { ...o.props, route, bend: 0 } }));
        close({ refocus: true });
      }))),
      item("Add or edit a label", () => startEdit(only.id)),
    );
  }
  if (items.every((o) => o.type === "note" || o.type === "shape")) {
    parts.push(row("Colour", NOTE_COLORS.map((color) => el("button", {
      class: "swatch ctx-swatch", dataset: { color }, type: "button", role: "menuitem", title: color, "aria-label": `${color} colour`,
      onclick: () => {
        updateObjects(ids, (o) => {
          const props = { ...o.props, color };
          delete props.fill;
          return { props };
        });
        close({ refocus: true });
      },
    }))));
  }
  if (parts.length) parts.push(rule());
  parts.push(
    item("Copy", () => press("c", { ctrlKey: true }), { keys: shortcut("Ctrl C") }),
    item("Cut", () => press("x", { ctrlKey: true }), { keys: shortcut("Ctrl X") }),
    item("Duplicate", () => select(duplicateObjects(ids).map((c) => c.id)), { keys: shortcut("Ctrl D") }),
  );

  const movable = items.filter((o) => o.type !== "arrow" && !o.props?.locked);
  if (movable.length > 1) {
    parts.push(
      rule(),
      row("Align", ["align-left", "align-center", "align-right", "align-top", "align-middle", "align-bottom"].map((kind) => iconButton(kind, ARRANGE_NAMES[kind], () => arrangeSelection(kind)))),
      row("Arrange", ["distribute-x", "distribute-y", "tidy", "match-size"].map((kind) => iconButton(kind, kind === "match-size" ? ARRANGE_NAMES["match-both"] : ARRANGE_NAMES[kind], () => arrangeSelection(kind === "match-size" ? "match-both" : kind)))),
    );
  }
  const groups = new Set(items.map((o) => o.props?.group ?? null));
  if (items.length > 1 && !(groups.size === 1 && !groups.has(null))) parts.push(item("Group", groupSelection, { keys: shortcut("Ctrl G") }));
  if (items.some((o) => o.props?.group)) parts.push(item("Ungroup", ungroupSelection, { keys: shortcut("Ctrl ⇧ G") }));
  const locked = items.every((o) => o.props?.locked);
  parts.push(
    rule(),
    item(locked ? "Unlock" : "Lock in place", () => updateObjects(ids, (o) => ({ props: { ...o.props, locked: !locked } }))),
    ...(types.size === 1 && types.has("frame") ? [] : [item("Bring to front", () => raiseObjects(ids, 1)), item("Send to back", () => raiseObjects(ids, -1))]),
    item("Zoom to selection", zoomToSelection, { keys: "⇧ 2" }),
    rule(),
    item("Delete", () => {
      const count = removeObjects(ids);
      clearSelection();
      toast(shortcut(`${count} card${count === 1 ? "" : "s"} deleted · Ctrl+Z to undo`));
    }, { keys: "Del", danger: true }),
  );
  return parts;
}

function open({ x, y, point }) {
  close();
  opener = document.activeElement;
  const parts = build({ x, y }, point);
  menu = el("div", { class: "ctx-menu", role: "menu", "aria-label": "Actions" }, parts);
  menu.addEventListener("contextmenu", (event) => event.preventDefault());
  menu.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      close({ refocus: true });
      return;
    }
    const focusable = [...menu.querySelectorAll("button:not([disabled])")];
    const index = focusable.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      focusable[(index + step + focusable.length) % focusable.length]?.focus();
    } else if ((event.key === "ArrowRight" || event.key === "ArrowLeft") && document.activeElement.closest(".ctx-row")) {
      event.preventDefault();
      const rowButtons = [...document.activeElement.closest(".ctx-row").children];
      const at = rowButtons.indexOf(document.activeElement);
      rowButtons[(at + (event.key === "ArrowRight" ? 1 : -1) + rowButtons.length) % rowButtons.length]?.focus();
    }
  });
  document.body.append(menu);
  // Placed after it is measured, so it never runs off the screen.
  const box = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth - box.width - 8));
  const top = Math.max(8, Math.min(y, window.innerHeight - box.height - 8));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.querySelector("button:not([disabled])")?.focus({ preventScroll: true });
}
