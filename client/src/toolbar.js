// The main toolbar is customisable: which tools sit on the bar and in what
// order. Tools taken off the bar stay one tap away in the "More" popover and
// keep their keyboard shortcuts.
import { $, app, el, emit, on, prefs, setPrefs } from "./core.js";

// Separators go where neighbouring tools belong to different groups.
const GROUPS = { select: 0, hand: 0, pen: 1, highlighter: 1, eraser: 1, lasso: 1, note: 2, text: 2, shape: 2, arrow: 2, frame: 2, portal: 2, window: 2, math: 3, plot: 3, code: 3, comment: 4, lock: 5 };
const DEFAULT_HIDDEN = ["portal", "window", "code", "plot", "frame", "comment", "lock"];
// Phones keep their own layout: the everyday tools on the bar, the rest under More.
const phone = globalThis.matchMedia?.("(max-width: 760px)");
const PHONE_BAR = ["select", "hand", "pen", "highlighter", "eraser", "note", "text"];
const layoutKey = () => (phone?.matches ? "toolbarLayoutPhone" : "toolbarLayout");
const defaultHidden = () => (phone?.matches ? [...buttons.keys()].filter((id) => !PHONE_BAR.includes(id)) : DEFAULT_HIDDEN);

const buttons = new Map(); // tool id -> its button in #toolbar
let bar, more, popover;

const idOf = (button) => (button.id === "stickyToolBtn" ? "lock" : button.dataset.tool);

export function toolInfo(id) {
  const button = buttons.get(id);
  if (!button) return null;
  const title = button.getAttribute("aria-label") || button.title;
  return { id, label: button.querySelector("span")?.textContent ?? id, key: title.match(/\(([^)]+)\)/)?.[1] ?? "", svg: button.querySelector("svg")?.outerHTML ?? "", title };
}

export function toolbarLayout() {
  const saved = prefs(layoutKey(), null);
  const all = [...buttons.keys()];
  const stored = Array.isArray(saved?.order) ? saved.order : [];
  const order = [...new Set([...stored.filter(id => buttons.has(id)), ...all])];
  const hidden = Array.isArray(saved?.hidden) ? saved.hidden : defaultHidden();
  return { order, hidden: new Set(hidden.filter(id => buttons.has(id))) };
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
  for (const button of bar.querySelectorAll(".tool")) buttons.set(idOf(button), button);
  more = el("button", {
    class: "tool more-tool", id: "moreToolsBtn", type: "button", title: "More tools", "aria-haspopup": "menu", "aria-expanded": "false",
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
    if (item.dataset.more === "customize") emit("settings:open", "toolbar");
    else buttons.get(item.dataset.more)?.click();
  });
  bar.after(popover);
  mountToolHints();
  for (const container of [bar, popover]) {
    container.addEventListener("keydown", (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      // Let the focused button activate without editing a selected card or panning.
      if (event.key === "Enter" || event.key === " ") {
        event.stopPropagation();
        return;
      }
      if (container === bar && app.selection?.size && event.key.startsWith("Arrow")) return;
      const items = [...container.querySelectorAll("button:not([hidden]):not(:disabled)")];
      const index = items.indexOf(event.target);
      if (index < 0) return;
      const last = items.length - 1;
      const next = new Map([
        ["Home", 0], ["End", last], ["ArrowLeft", index ? index - 1 : last],
        ["ArrowUp", index ? index - 1 : last], ["ArrowRight", index === last ? 0 : index + 1],
        ["ArrowDown", index === last ? 0 : index + 1],
      ]).get(event.key);
      if (next === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      items[next].focus();
    });
  }
  bar.addEventListener("contextmenu", (event) => { event.preventDefault(); emit("settings:open", "toolbar"); });
  document.addEventListener("pointerdown", (event) => { if (!popover.hidden && !event.target.closest("#toolsMore, #moreToolsBtn")) closePopover(); });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || popover.hidden) return;
    closePopover();
    more.focus();
  });
  window.addEventListener("resize", closePopover);
  window.addEventListener("resize", stackBars);
  new MutationObserver(stackBars).observe(document.body, { attributes: true, attributeFilter: ["data-dock"] });
  // Side docks place the ink options next to the bar, whatever its width.
  const sized = new ResizeObserver(() => {
    document.body.style.setProperty("--dock-w", `${bar.offsetWidth}px`);
    stackBars();
  });
  sized.observe(bar);
  const shell = bar.closest(".canvas-shell");
  if (shell) {
    sized.observe(shell);
    const zoom = shell.querySelector(".zoom-bar");
    if (zoom) sized.observe(zoom);
    // Keep contextual tools inside the canvas without measuring on every pan.
    const actionSizes = new ResizeObserver(entries => {
      for (const { target } of entries) {
        if (target.hidden) continue;
        target.style.setProperty("--half-width", target.offsetWidth / 2 + "px");
        target.style.setProperty("--bar-height", target.offsetHeight + "px");
      }
    });
    for (const actions of shell.querySelectorAll(".obj-toolbar")) actionSizes.observe(actions);
  }
  on("mode", markMore);
  phone?.addEventListener("change", applyLayout);
  applyLayout();
}

// Lift the zoom and help controls above a bottom dock that would cover them.
function stackBars() {
  const shell = bar.closest(".canvas-shell");
  if (!shell) return;
  const tools = bar.getBoundingClientRect();
  const zoom = shell.querySelector(".zoom-bar");
  if (tools.height) shell.style.setProperty("--dock-h", tools.height + "px");
  if (zoom?.offsetHeight) shell.style.setProperty("--zoom-h", zoom.offsetHeight + "px");
  const edge = (selector, side) => shell.querySelector(selector)?.getBoundingClientRect()[side];
  const zoomLeft = edge(".zoom-bar", "left");
  const helpRight = edge(".help-hint", "right");
  const crowded = (document.body.dataset.dock ?? "bottom") === "bottom"
    && ((zoomLeft && tools.right > zoomLeft - 8) || (helpRight && tools.left < helpRight + 8));
  shell.classList.toggle("bars-stacked", Boolean(crowded));
}

function applyLayout() {
  const { order, hidden } = toolbarLayout();
  const nodes = [];
  let group = null;
  for (const id of order) {
    const button = buttons.get(id);
    button.hidden = hidden.has(id);
    if (!button.hidden) {
      if (group !== null && GROUPS[id] !== group) nodes.push(el("i", { class: "tool-sep" }));
      group = GROUPS[id];
    }
    nodes.push(button);
  }
  more.hidden = hidden.size === 0;
  bar.replaceChildren(...nodes, ...(more.hidden ? [] : [el("i", { class: "tool-sep" }), more]));
  markMore();
  emit("toolbar:layout");
}

function markMore() {
  if (!more) return;
  const { hidden } = toolbarLayout();
  const active = hidden.has(app.mode) ? toolInfo(app.mode) : null;
  more.classList.toggle("active", Boolean(active));
  // Show the active hidden tool in place of the dots, so it is clear what is on.
  more.setAttribute("aria-label", active ? `More tools · ${active.label}` : "More tools");
  more.innerHTML = active ? `${active.svg}<span>${active.label}</span>` : '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></svg><span>More</span>';
  if (!popover.hidden) renderPopover();
}

function renderPopover() {
  const { order, hidden } = toolbarLayout();
  popover.replaceChildren(
    ...order.filter((id) => hidden.has(id)).map((id) => {
      const info = toolInfo(id);
      const on = id === "lock" ? Boolean(app.stickyTool) : app.mode === id;
      return el("button", { class: `more-item${on ? " on" : ""}`, type: "button", role: "menuitem", dataset: { more: id }, title: info.title }, [
        el("span", { class: "more-icon", html: info.svg }), el("span", { class: "more-label", text: info.label }), info.key ? el("kbd", { text: info.key }) : null,
      ]);
    }),
    el("button", { class: "more-item more-customize", type: "button", role: "menuitem", dataset: { more: "customize" } }, [el("span", { class: "more-icon", text: "⚙" }), el("span", { class: "more-label", text: "Customize toolbar…" })]),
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

function closePopover() {
  if (!popover || popover.hidden) return;
  popover.hidden = true;
  more.setAttribute("aria-expanded", "false");
}

function mountToolHints() {
  const hint = el("div", { class: "tool-hint", hidden: true, "aria-hidden": "true" });
  bar.after(hint);
  const hide = () => { hint.hidden = true; };
  for (const button of [...buttons.values(), more]) {
    button.setAttribute("aria-label", button.title);
    button.removeAttribute("title");
    const show = () => {
      if (!popover.hidden || phone?.matches) return;
      const [name, detail] = button.getAttribute("aria-label").split(" — ");
      const key = name.match(/\(([^)]+)\)$/)?.[1];
      hint.replaceChildren(el("strong", { text: name.split(" (")[0] }));
      if (key) hint.append(el("kbd", { text: key }));
      if (detail) hint.append(el("small", { text: detail }));
      hint.hidden = false;
      const rect = button.getBoundingClientRect();
      const dock = document.body.dataset.dock;
      const { offsetWidth: w, offsetHeight: h } = hint;
      let x = rect.left + (rect.width - w) / 2;
      let y = dock === "top" ? rect.bottom + 14 : rect.top - h - 14;
      if (dock === "left" || dock === "right") {
        x = dock === "left" ? rect.right + 14 : rect.left - w - 14;
        y = rect.top + (rect.height - h) / 2;
      }
      hint.style.left = Math.max(6, Math.min(x, innerWidth - w - 6)) + "px";
      hint.style.top = Math.max(6, Math.min(y, innerHeight - h - 6)) + "px";
    };
    button.addEventListener("pointerenter", e => { if (e.pointerType === "mouse") show(); });
    button.addEventListener("focus", () => { if (button.matches(":focus-visible")) show(); });
    for (const event of ["pointerleave", "pointerdown", "blur", "click"]) button.addEventListener(event, hide);
  }
  bar.addEventListener("scroll", hide);
  window.addEventListener("resize", hide);
  document.addEventListener("keydown", e => { if (e.key === "Escape") hide(); });
  on("toolbar:layout", hide);
}
