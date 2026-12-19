// One behaviour for every overlay: a modal dialog takes focus, keeps Tab
// inside, closes on Escape and hands focus back. Also the small popup menu.

import { el, uid } from "./core.js";
import { icon } from "./icons.js";

const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';

/** Is the node on screen, as far as the markup says? */
function shown(node, root) {
  for (let child = node; child && child !== root; child = child.parentElement) {
    if (child.hidden) return false;
    const parent = child.parentElement;
    if (parent?.tagName === "DETAILS" && !parent.open && child.tagName !== "SUMMARY") return false;
  }
  return true;
}

export function focusables(root) {
  return [...root.querySelectorAll(FOCUSABLE)].filter(
    (node) => !node.disabled && node.type !== "hidden" && node.tabIndex !== -1 && shown(node, root),
  );
}

/** Wrap Tab at the edges of `root`; everything in between stays native. */
export function trapTab(event, root) {
  if (event.key !== "Tab") return false;
  const list = focusables(root);
  if (!list.length) {
    event.preventDefault();
    root.focus?.();
    return true;
  }
  const active = document.activeElement;
  const edge = event.shiftKey ? list[0] : list[list.length - 1];
  if (active !== edge && list.includes(active)) return false;
  event.preventDefault();
  (event.shiftKey ? list[list.length - 1] : list[0]).focus();
  return true;
}

const states = new WeakMap();

// Lists re-render under an open menu or dialog; find the control again by key.
function revive(node) {
  if (!node || node.isConnected) return node;
  const key = node.dataset?.key;
  return key ? document.querySelector(`[data-key="${key}"]`) : null;
}

const outside = (dialog, event) => {
  const box = dialog.getBoundingClientRect();
  return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
};

function wire(dialog, state) {
  dialog.addEventListener("keydown", (event) => {
    // Board shortcuts must never act underneath a dialog.
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      if (state.canDismiss()) closeModal(dialog);
      return;
    }
    trapTab(event, dialog);
  });
  // The platform's own dismiss gestures go through the same door.
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (state.canDismiss()) closeModal(dialog);
  });
  dialog.addEventListener("paste", (event) => event.stopPropagation());
  dialog.addEventListener("pointerdown", (event) => {
    state.pressedOutside = event.target === dialog && outside(dialog, event);
  });
  dialog.addEventListener("click", (event) => {
    if (state.pressedOutside && event.target === dialog && outside(dialog, event) && state.canDismiss()) closeModal(dialog);
    state.pressedOutside = false;
  });
  // close() is also called directly; a reopened dialog ignores the late event.
  dialog.addEventListener("close", () => {
    if (!dialog.open) restore(dialog, state);
  });
}

function restore(dialog, state) {
  if (!state?.active) return;
  state.active = false;
  const current = document.activeElement;
  const chosen = typeof state.returnTo === "function" ? state.returnTo() : state.returnTo;
  const target = revive(chosen ?? state.previous);
  // Leave focus alone if something else has already claimed it.
  if (!current || current === document.body || current === state.previous || dialog.contains(current)) {
    target?.focus?.();
  }
  state.onClose?.();
}

export function openModal(dialog, { focus, returnTo, onClose, canDismiss } = {}) {
  let state = states.get(dialog);
  if (!state) {
    state = {};
    states.set(dialog, state);
    wire(dialog, state);
  }
  if (!dialog.open) {
    state.previous = document.activeElement;
    state.returnTo = returnTo ?? null;
    dialog.showModal();
  } else if (returnTo) state.returnTo = returnTo;
  state.active = true;
  state.onClose = onClose ?? null;
  state.canDismiss = canDismiss ?? (() => true);
  const target = typeof focus === "string" ? dialog.querySelector(focus) : focus;
  (target ?? focusables(dialog)[0] ?? dialog).focus();
  return dialog;
}

export function closeModal(dialog) {
  if (!dialog?.open) return;
  dialog.close();
  restore(dialog, states.get(dialog));
}

/** A throwaway dialog with a titled header. Open it with openModal. */
export function createDialog({ title, className = "" }) {
  const id = uid("dialog");
  const dialog = el("dialog", { class: `sheet-box ${className}`.trim(), "aria-labelledby": id });
  const close = el("button", { class: "panel-close", type: "button", "aria-label": "Close", text: "×", onclick: () => closeModal(dialog) });
  dialog.append(el("header", {}, [el("h2", { id, text: title }), close]));
  dialog.addEventListener("close", () => {
    if (!dialog.open) dialog.remove();
  });
  document.body.append(dialog);
  return dialog;
}

// --------------------------------------------------------------------- menus

let openedMenu = null;

export function closeMenu({ refocus = true } = {}) {
  if (!openedMenu) return;
  const { menu, anchor, away } = openedMenu;
  openedMenu = null;
  document.removeEventListener("pointerdown", away, true);
  globalThis.removeEventListener?.("resize", away);
  const hadFocus = menu.contains(document.activeElement);
  menu.remove();
  anchor.setAttribute("aria-expanded", "false");
  const back = revive(anchor);
  back?.setAttribute("aria-expanded", "false");
  if (refocus && hadFocus) back?.focus();
}

/** Items are { label, run, icon?, danger? } or "-" for a rule. */
export function openMenu(anchor, items, { label, point } = {}) {
  if (!point && openedMenu?.anchor === anchor) return closeMenu();
  closeMenu({ refocus: false });
  const menu = el("div", { class: "menu floating", role: "menu", "aria-label": label });
  for (const item of items) {
    if (!item) continue;
    if (item === "-") {
      menu.append(el("hr", { role: "separator" }));
      continue;
    }
    menu.append(el("button", {
      type: "button",
      role: "menuitem",
      tabindex: "-1",
      class: item.danger ? "danger" : "",
      onclick: () => {
        // Return focus first, so a dialog opened by the action comes back here.
        closeMenu();
        item.run();
      },
    }, [item.icon ? icon(item.icon) : null, el("span", { text: item.label })]));
  }
  menu.addEventListener("keydown", (event) => {
    event.stopPropagation();
    const entries = [...menu.querySelectorAll('[role="menuitem"]')];
    const at = entries.indexOf(document.activeElement);
    const step = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: entries.length - 1 }[event.key];
    if (step !== undefined) {
      event.preventDefault();
      entries[(step + entries.length) % entries.length]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeMenu();
    } else if (event.key === "Tab") {
      closeMenu();
    }
  });
  (anchor.closest("dialog") ?? document.body).append(menu);
  const box = point ? { top: point.y, bottom: point.y } : anchor.getBoundingClientRect();
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(point ? point.x : box.right - width, innerWidth - width - 8))}px`;
  menu.style.top = `${box.bottom + height + 8 > innerHeight ? Math.max(8, box.top - height - 4) : box.bottom + 4}px`;
  const away = (event) => {
    if (event.type === "resize" || (!menu.contains(event.target) && (point || !anchor.contains(event.target)))) closeMenu({ refocus: false });
  };
  document.addEventListener("pointerdown", away, true);
  globalThis.addEventListener?.("resize", away);
  openedMenu = { menu, anchor, away };
  anchor.setAttribute("aria-expanded", "true");
  menu.querySelector('[role="menuitem"]')?.focus();
}
