// The main toolbar is customisable: which tools sit on the bar and in what
// order. Tools taken off the bar stay one tap away in the "More" popover and
// keep their keyboard shortcuts.
import { $, app, el, emit, on, prefs, setPrefs } from "./core.js";
import { setTrayOptions } from "./view.js";
import { canEdit } from "./doc.js";
import { iconMarkup } from "./icons.js";
import { dressTool, mountTray } from "./tray.js";

// Separators go where neighbouring tools belong to different groups.
const GROUPS = { select: 0, hand: 0, pen: 1, highlighter: 1, eraser: 1, lasso: 1, note: 2, text: 2, shape: 2, arrow: 2, frame: 2, portal: 2, window: 2, math: 3, plot: 3, code: 3, comment: 4, lock: 5 };
const DEFAULT_HIDDEN = ["lasso", "portal", "window", "frame", "comment", "lock", "laser"];
// Tools that change nothing: all a view-only guest gets (comments are read in their panel).
const VIEW_ONLY_TOOLS = new Set(["select", "hand", "laser"]);
// Phones keep their own layout: the everyday tools on the bar, the rest under More.
const phone = globalThis.matchMedia?.("(max-width: 760px)");
const PHONE_BAR = ["select", "pen", "highlighter", "eraser", "note", "text"];
const layoutKey = () => (phone?.matches ? "toolbarLayoutPhone" : "toolbarLayout");
const defaultHidden = () => (phone?.matches ? [...buttons.keys()].filter((id) => !PHONE_BAR.includes(id)) : DEFAULT_HIDDEN);

const buttons = new Map(); // tool id -> its button in #toolbar
let bar, more, popover, insert;

const idOf = (button) => (button.id === "stickyToolBtn" ? "lock" : button.dataset.tool);

export function toolInfo(id) {
  const button = buttons.get(id);
  if (!button) return null;
  return { id, label: button.querySelector("span")?.textContent ?? id, key: button.title.match(/\(([^)]+)\)/)?.[1] ?? "", svg: button.querySelector("svg")?.outerHTML ?? "", title: button.title };
}

export function toolbarLayout() {
  const saved = prefs(layoutKey(), null);
  const all = [...buttons.keys()];
  const order = [...(saved?.order ?? []).filter((id) => buttons.has(id)), ...all.filter((id) => !saved?.order?.includes(id))];
  return { order, hidden: new Set((saved?.hidden ?? defaultHidden()).filter((id) => buttons.has(id))) };
}

export function setToolbarLayout({ order, hidden }) {
  setPrefs(layoutKey(), { order, hidden: [...hidden] });
  applyLayout();
}

export function resetToolbarLayout() {
  setPrefs(layoutKey(), null);
  applyLayout();
}

export function mountToolbar() {
  bar = $("#toolbar");
  insert = bar.querySelector("#insertToolBtn");
  for (const button of bar.querySelectorAll(".tool")) {
    const id = idOf(button);
    if (!id) continue;
    buttons.set(id, button);
    dressTool(button, id);
  }
  more = el("button", {
    class: "tool more-tool", id: "moreToolsBtn", type: "button", title: "More tools", "aria-label": "More tools", "aria-haspopup": "menu", "aria-expanded": "false",
    html: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></svg><span>More</span>',
  });
  // Handled here; the toolbar's own click handler would treat it as a tool.
  more.addEventListener("click", (event) => { event.stopPropagation(); togglePopover(); });
  popover = el("div", { class: "tools-more", id: "toolsMore", role: "menu", "aria-label": "More tools", hidden: true });
  popover.addEventListener("pointerdown", (event) => event.stopPropagation());
  popover.addEventListener("click", (event) => {
    const item = event.target.closest("[data-more]");
    if (!item) return;
    closePopover();
    if (item.dataset.more === "customize") emit("settings:open", "canvas");
    else buttons.get(item.dataset.more)?.click();
  });
  popover.addEventListener("keydown", moveInPopover);
  bar.after(popover);
  bar.addEventListener("contextmenu", (event) => { event.preventDefault(); emit("settings:open", "canvas"); });
  document.addEventListener("pointerdown", (event) => { if (!popover.hidden && !event.target.closest("#toolsMore, #moreToolsBtn")) closePopover(); });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || popover.hidden) return;
    closePopover();
    more.focus();
  });
  window.addEventListener("resize", closePopover);
  // Side docks place the ink options next to the bar, whatever its width.
  const sized = new ResizeObserver(() => {
    document.body.style.setProperty("--dock-w", `${bar.offsetWidth}px`);
    stackBars();
  });
  sized.observe(bar);
  const shell = bar.closest(".canvas-shell");
  if (shell) sized.observe(shell);
  // The options of the tool in hand, or on phones of the selection, sit on the
  // tray; what is above them moves up by their height.
  const options = [$("#inkBar"), $("#objectToolbar"), $("#lassoBar")];
  const raised = new ResizeObserver(() => {
    const height = Math.max(0, ...options.map((node) => node?.offsetHeight ?? 0));
    if (height) document.body.style.setProperty("--ink-h", `${height}px`);
    setTrayOptions(height);
  });
  for (const node of options) if (node) raised.observe(node);
  // The boards panel narrows the free canvas; measure again once the bar has moved.
  on("boards:panel", stackBars);
  bar.parentElement.addEventListener("transitionend", (event) => { if (["left", "right"].includes(event.propertyName)) stackBars(); });
  on("mode", markMore);
  // Access arrives with the workspace, and can change when a link is revoked.
  on("workspace", applyLayout);
  on("board:opened", applyLayout);
  phone?.addEventListener("change", applyLayout);
  mountTray();
  applyLayout();
}

// Lift the zoom and help controls above a bottom dock that would cover them.
function stackBars() {
  const shell = bar.closest(".canvas-shell");
  if (!shell) return;
  // The pens rise out of a tray that fits; one that does not has to scroll.
  const upright = ["left", "right"].includes(document.body.dataset.dock) && !phone?.matches;
  bar.classList.toggle("scrolls", upright ? bar.scrollHeight > bar.clientHeight + 30 : bar.scrollWidth > bar.clientWidth + 2);
  const tools = bar.getBoundingClientRect();
  const edge = (selector, side) => shell.querySelector(selector)?.getBoundingClientRect()[side];
  const zoomLeft = edge(".zoom-bar", "left");
  const historyRight = edge(".history-bar", "right");
  const crowded = (document.body.dataset.dock ?? "bottom") === "bottom"
    && ((zoomLeft && tools.right > zoomLeft - 8) || (historyRight && tools.left < historyRight + 8));
  shell.classList.toggle("bars-stacked", Boolean(crowded));
}

function applyLayout() {
  const { order, hidden } = toolbarLayout();
  const viewOnly = !canEdit();
  const hiddenNow = new Set(hidden);
  if (viewOnly) {
    for (const id of order) {
      if (VIEW_ONLY_TOOLS.has(id)) hiddenNow.delete(id);
      else hiddenNow.add(id);
    }
  }
  const nodes = [];
  let group = null;
  for (const id of order) {
    const button = buttons.get(id);
    button.hidden = hiddenNow.has(id);
    if (!button.hidden) {
      if (group !== null && GROUPS[id] !== group) nodes.push(el("i", { class: "tool-sep" }));
      group = GROUPS[id];
    }
    nodes.push(button);
  }
  const tail = [];
  if (!viewOnly && insert) {
    insert.hidden = false;
    tail.push(insert);
  } else if (insert) {
    insert.hidden = true;
  }
  const moreShown = !viewOnly && hiddenNow.size > 0;
  if (nodes.length && tail.length) nodes.push(el("i", { class: "tool-sep" }));
  nodes.push(...tail);
  if (moreShown) {
    if (nodes.length) nodes.push(el("i", { class: "tool-sep" }));
    nodes.push(more);
  }
  more.hidden = !moreShown;
  bar.replaceChildren(...nodes);
  markMore();
  emit("toolbar:layout");
}

function markMore() {
  if (!more) return;
  const { hidden } = toolbarLayout();
  const active = hidden.has(app.mode) ? toolInfo(app.mode) : null;
  more.classList.toggle("active", Boolean(active));
  more.setAttribute("aria-label", active ? `${active.label} tool, more tools` : "More tools");
  // Show the active hidden tool in place of the dots, so it is clear what is on.
  more.innerHTML = active ? `${active.svg}<span>${active.label}</span>` : '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></svg><span>More</span>';
  if (!popover.hidden) renderPopover();
}

function renderPopover() {
  const { order, hidden } = toolbarLayout();
  popover.replaceChildren(
    ...order.filter((id) => hidden.has(id)).map((id) => {
      const info = toolInfo(id);
      const on = id === "lock" ? Boolean(app.stickyTool) : app.mode === id;
      const key = info.key.replace(" or Space", "");
      return el("button", { class: `more-item${on ? " on" : ""}`, type: "button", role: "menuitem", dataset: { more: id }, title: info.title }, [
        el("span", { class: "more-icon", html: info.svg }), el("span", { class: "more-label", text: info.label }), key ? el("kbd", { text: key }) : null,
      ]);
    }),
    el("button", { class: "more-item more-customize", type: "button", role: "menuitem", dataset: { more: "customize" } }, [el("span", { class: "more-icon", html: iconMarkup("sliders") }), el("span", { class: "more-label", text: "Customize toolbar" })]),
  );
}

function togglePopover() {
  if (!popover.hidden) return closePopover();
  renderPopover();
  popover.hidden = false;
  more.setAttribute("aria-expanded", "true");
  // Open away from the docked edge.
  const button = more.getBoundingClientRect();
  const shell = popover.offsetParent?.getBoundingClientRect() ?? { left: 0, top: 0, width: innerWidth, height: innerHeight };
  const box = popover.getBoundingClientRect();
  const dock = document.body.dataset.dock ?? "bottom";
  let left, top;
  if (dock === "left") { left = button.right + 10; top = button.bottom - box.height; }
  else if (dock === "right") { left = button.left - box.width - 10; top = button.bottom - box.height; }
  else if (dock === "top") { left = button.right - box.width; top = button.bottom + 10; }
  else { left = button.right - box.width; top = button.top - box.height - 10; }
  left = Math.max(shell.left + 8, Math.min(left, shell.left + shell.width - box.width - 8));
  top = Math.max(shell.top + 8, Math.min(top, shell.top + shell.height - box.height - 8));
  popover.style.left = `${left - shell.left}px`;
  popover.style.top = `${top - shell.top}px`;
  popover.querySelector("button")?.focus({ preventScroll: true });
}

// Two columns: up and down cross a row, left and right the next tool.
function moveInPopover(event) {
  const items = [...popover.querySelectorAll("button")];
  const at = items.indexOf(document.activeElement);
  const to = { ArrowDown: at + 2, ArrowUp: at - 2, ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: items.length - 1 }[event.key];
  if (to === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  items[Math.max(0, Math.min(items.length - 1, to))].focus();
}

function closePopover() {
  if (!popover || popover.hidden) return;
  popover.hidden = true;
  more.setAttribute("aria-expanded", "false");
}
