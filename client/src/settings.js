// One settings dialog for everything a person can change: who they are, how
// the canvas and toolbar behave, the assistant, and the workspace itself.
import { $, app, colorName, el, identity, on, PEER_COLORS, prefs, setIdentity, setPrefs, UNNAMED } from "./core.js";
import { icon } from "./icons.js";
import { inkSettings, setInk } from "./ink.js";
import { toggleStickyTool } from "./canvas.js";
import { account, accountSection } from "./account.js";
import { assistantSettings } from "./assistants.js";
import { setTheme, themeChoice, THEMES } from "./theme.js";
import { resetToolbarLayout, setToolbarLayout, toolbarLayout, toolInfo } from "./toolbar.js";

const DOCKS = [
  ["bottom", "Bottom"],
  ["top", "Top"],
  ["left", "Left"],
  ["right", "Right"],
];

export function applyToolbarLayout() {
  document.body.dataset.dock = prefs("toolbarDock", "bottom");
  document.body.classList.toggle("compact-tools", prefs("compactTools", false) === true);
  // Floating bars measure the canvas; let them re-place themselves.
  window.dispatchEvent(new Event("resize"));
}

export function mountSettings() {
  applyToolbarLayout();
  on("settings:open", (section) => openSettings(typeof section === "string" ? section : undefined));
}

function sections() {
  return [
    ["general", "General", generalSection],
    ["canvas", "Canvas & tools", canvasSection],
    account.enabled ? ["assistant", "Assistant", () => [assistantSettings()]] : null,
    ["workspace", "Workspace", workspaceSection],
    ["shortcuts", "Shortcuts", shortcutsSection],
  ].filter(Boolean);
}

// Arrow navigation follows the visible controls, including narrow tab strips.
function navigateButtons(event, buttons) {
  if (event.altKey || event.shiftKey || event.metaKey || event.ctrlKey) return;
  const index = buttons.indexOf(event.target);
  if (index < 0) return;
  const next = {
    ArrowLeft: index - 1, ArrowUp: index - 1, ArrowRight: index + 1,
    ArrowDown: index + 1, Home: 0, End: buttons.length - 1,
  }[event.key];
  if (!Number.isInteger(next)) return;
  event.preventDefault();
  const button = buttons[(next + buttons.length) % buttons.length];
  button.focus();
  button.click();
}

export function openSettings(start = "general") {
  $(".settings-dialog")?.close();
  const previous = document.activeElement;
  const nav = el("nav", { class: "settings-nav", "aria-label": "Settings sections" });
  const pane = el("div", { class: "settings-pane" });
  const dialog = el("dialog", { class: "settings-dialog", "aria-label": "Settings" }, [
    el("header", { class: "settings-head" }, [el("h2", { text: "Settings" }), el("button", { class: "panel-close", type: "button", text: "×", "aria-label": "Close", onclick: () => dialog.close() })]),
    el("div", { class: "settings-body" }, [nav, pane]),
  ]);
  const list = sections();
  const glyphs = { general: "user", canvas: "sliders", assistant: "sparkle", workspace: "board", shortcuts: "list" };
  const show = (id) => {
    const [active, title, build] = list.find(([key]) => key === id) ?? list[0];
    if (pane.dataset.section === active) return;
    pane.dataset.section = active;
    pane.setAttribute("role", "region");
    pane.setAttribute("aria-label", title);
    for (const button of nav.children) {
      const current = button.dataset.section === active;
      button.setAttribute("aria-current", String(current));
      if (current && dialog.open) button.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    const heading = el("h3", { class: "settings-title", text: title });
    pane.replaceChildren(heading, ...build());
    const groups = [...pane.querySelectorAll(".settings-group, .shortcut-grid h3")];
    if (groups.length > 1) {
      const jumps = groups.map(group => el("button", {
        type: "button", text: group.textContent, onclick: () => {
          group.tabIndex = -1;
          group.focus({ preventScroll: true });
          group.scrollIntoView({ block: "start" });
        },
      }));
      heading.after(el("nav", { class: "settings-jumps", "aria-label": "Jump to a group" }, jumps));
    }
    pane.scrollTop = 0;
  };
  nav.append(...list.map(([id, title]) => el("button", { type: "button", dataset: { section: id }, onclick: () => show(id) },
    [icon(glyphs[id]), el("span", { text: title })])));
  nav.addEventListener("keydown", event => navigateButtons(event, [...nav.children]));
  dialog.addEventListener("keydown", (event) => { if (event.key !== "Escape") event.stopPropagation(); });
  dialog.addEventListener("paste", (event) => event.stopPropagation());
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener("close", () => { dialog.remove(); if (previous?.isConnected) previous.focus(); });
  document.body.append(dialog);
  show(start === "toolbar" ? "canvas" : start);
  dialog.showModal();
  if (start === "toolbar") {
    pane.querySelector(".tool-editor input")?.focus({ preventScroll: true });
    pane.querySelector(".tool-editor-summary")?.scrollIntoView({ block: "start" });
  } else nav.querySelector('[aria-current="true"]').focus();
}

// ------------------------------------------------------------------- controls

function row(title, hint, control) {
  return el("div", { class: "settings-row" }, [el("div", { class: "settings-row-text" }, [el("strong", { text: title }), hint ? el("small", { text: hint }) : null]), control]);
}

function beta(node) {
  node.querySelector("strong").append(el("span", { class: "beta-tag", text: "BETA" }));
  return node;
}

function switchControl(value, onChange, label) {
  const input = el("input", { type: "checkbox", role: "switch", class: "settings-switch", "aria-label": label });
  input.checked = Boolean(value);
  input.addEventListener("change", () => onChange(input.checked));
  return input;
}

function choice(options, current, onPick, label) {
  const group = el("div", { class: "settings-seg", role: "radiogroup", "aria-label": label });
  group.addEventListener("keydown", event => navigateButtons(event, [...group.children]));
  const paint = (value) => {
    for (const button of group.children) {
      const checked = button.dataset.value === value;
      button.setAttribute("aria-checked", String(checked));
      button.tabIndex = checked ? 0 : -1;
    }
  };
  group.append(...options.map(([value, text]) => el("button", { type: "button", role: "radio", dataset: { value }, text, onclick: () => { paint(value); onPick(value); } })));
  paint(current);
  return group;
}

// ------------------------------------------------------------------- sections

function generalSection() {
  const me = identity();
  const name = el("input", { class: "folder-input", value: me.name === UNNAMED ? "" : me.name, maxlength: 32, placeholder: "Your name", autocomplete: "nickname", "aria-label": "Your name", disabled: account.enabled ? true : null });
  name.addEventListener("change", () => {
    const value = name.value.trim();
    if (!value) return;
    setIdentity({ name: value.slice(0, 32) });
    setPrefs("identity:named", true);
  });
  const colors = el("div", { class: "color-row" });
  const paint = () => colors.replaceChildren(...PEER_COLORS.map((color) =>
    el("button", { type: "button", class: `color-dot${color === identity().color ? " on" : ""}`, style: `--peer:${color}`, title: colorName(color), "aria-label": colorName(color), "aria-pressed": String(color === identity().color), onclick: () => { setIdentity({ color }); paint(); colors.querySelector('[aria-pressed="true"]')?.focus(); } })));
  paint();
  return [
    row("Theme", "Paper is light; Studio is dark with bright citron ink. System follows your device. Saved on this device.", choice(THEMES, themeChoice(), setTheme, "Theme")),
    row("Your name", account.enabled ? "Comes from your account." : "Shown beside your cursor, selections, and comments.", name),
    row("Your colour", "Your cursor and selections use it.", colors),
  ];
}

function canvasSection() {
  const preview = el("div", { class: "dock-preview", dataset: { dock: prefs("toolbarDock", "bottom") }, "aria-hidden": "true" }, [el("i")]);
  return [
    el("p", { class: "settings-group", text: "Layout" }),
    el("p", { class: "hint", text: "Create a Notebook from + New for pages and paper. Writing tools work in both notebooks and boards." }),
    row("Align cards", "Snap to visible edges and centres as you drag. Hold Alt to move freely.", switchControl(prefs("cardAlignment", true), on => setPrefs("cardAlignment", on), "Align cards")),
    el("p", { class: "settings-group", text: "Toolbar" }),
    row("Position", "Dock the tools along the top or bottom, or down one side. Pen options follow them.", el("div", { class: "dock-choice" }, [
      choice(DOCKS, prefs("toolbarDock", "bottom"), (dock) => { setPrefs("toolbarDock", dock); preview.dataset.dock = dock; applyToolbarLayout(); }, "Toolbar position"),
      preview,
    ])),
    row("Compact", "Icons only, without labels.", switchControl(prefs("compactTools", false), (on) => { setPrefs("compactTools", on); applyToolbarLayout(); }, "Compact toolbar")),
    row("Keep the tool", "Stay on the current tool after placing a card instead of returning to Select.", switchControl(app.stickyTool, (on) => toggleStickyTool(on), "Keep the current tool")),
    el("p", { class: "settings-group", text: "Tools on the bar" }),
    toolEditor(),
    el("p", { class: "settings-group", text: "Pen" }),
    row("Finger draws", "Off: fingers pan and only a stylus draws (palm rejection).", switchControl(inkSettings.fingerDraws, (fingerDraws) => setInk({ fingerDraws }), "Finger draws")),
    row("Snap shapes", "Draw a shape and hold still to straighten it.", switchControl(inkSettings.snap, (snap) => setInk({ snap }), "Snap shapes")),
  ];
}

// Drag rows (or use the arrows) to reorder; switch a tool off to move it into
// the toolbar's "More" menu. Changes apply to the bar immediately.
function toolEditor() {
  const list = el("div", { class: "tool-editor", role: "list", "aria-label": "Toolbar order" });
  const summary = el("p", { class: "tool-editor-summary" });
  const status = el("span", { class: "sr-only", role: "status" });
  const hint = el("p", { class: "hint", text: "Switch off a tool to keep it in More. Drag rows, tap the arrows or use Alt + ↑ / ↓ to reorder." });
  const foot = el("div", { class: "tool-editor-foot" }, [
    el("span", { text: "Tip: right-click the toolbar to come back here." }),
    el("button", { class: "ghost-btn", type: "button", text: "Reset toolbar", onclick: () => { resetToolbarLayout(); paint(); status.textContent = "Default toolbar restored."; } }),
  ]);
  let dragging = null;
  const commit = (order, hidden, id, selector, notice) => {
    setToolbarLayout({ order, hidden });
    paint();
    const row = list.querySelector(`[data-tool="${id}"]`);
    const focus = row.querySelector(selector);
    (focus && !focus.disabled ? focus : row.querySelector("input")).focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
    status.textContent = notice;
  };
  const paint = () => {
    const { order, hidden } = toolbarLayout();
    summary.textContent = `${matchMedia("(max-width: 760px)").matches ? "Phone" : "Desktop"} layout · ${order.length - hidden.size} on bar · ${hidden.size} in More`;
    list.replaceChildren(...order.map((id, index) => {
      const info = toolInfo(id);
      const shown = !hidden.has(id);
      const move = (delta, selector = `.tool-move[data-delta="${delta}"]`) => {
        if (index + delta < 0 || index + delta >= order.length) return;
        const next = [...order];
        next.splice(index + delta, 0, next.splice(index, 1)[0]);
        commit(next, hidden, id, selector, `${info.label}, position ${index + delta + 1} of ${order.length}.`);
      };
      const item = el("div", { class: `tool-editor-row${shown ? "" : " off"}`, role: "listitem", draggable: "true", dataset: { tool: id } }, [
        el("span", { class: "tool-grip", text: "⋮⋮", "aria-hidden": "true" }),
        el("span", { class: "more-icon", html: info.svg }),
        el("span", { class: "tool-editor-name", text: info.label }),
        info.key ? el("kbd", { text: info.key }) : null,
        el("span", { class: "tool-editor-place", text: shown ? "On bar" : "In More" }),
        switchControl(shown, (on) => {
          const next = new Set(hidden);
          on ? next.delete(id) : next.add(id);
          commit(order, next, id, "input", `${info.label} moved to ${on ? "the toolbar" : "More"}.`);
        }, `Show ${info.label} on the toolbar`),
        el("button", { class: "tool-move", type: "button", text: "▲", title: "Move up", "aria-label": `Move ${info.label} up`, dataset: { delta: "-1" }, disabled: index === 0 ? true : null, onclick: () => move(-1) }),
        el("button", { class: "tool-move", type: "button", text: "▼", title: "Move down", "aria-label": `Move ${info.label} down`, dataset: { delta: "1" }, disabled: index === order.length - 1 ? true : null, onclick: () => move(1) }),
      ]);
      item.addEventListener("keydown", event => {
        if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
        event.preventDefault();
        move(event.key === "ArrowUp" ? -1 : 1, "input");
      });
      item.addEventListener("dragstart", (event) => { dragging = id; item.classList.add("dragging"); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", id); });
      item.addEventListener("dragend", () => { if (dragging) { dragging = null; paint(); } });
      item.addEventListener("dragover", (event) => {
        if (!dragging || dragging === id) return;
        event.preventDefault();
        const after = event.clientY > item.getBoundingClientRect().top + item.offsetHeight / 2;
        item.classList.toggle("drop-after", after);
        item.classList.toggle("drop-before", !after);
      });
      item.addEventListener("dragleave", () => item.classList.remove("drop-before", "drop-after"));
      item.addEventListener("drop", (event) => {
        event.preventDefault();
        if (!dragging || dragging === id) return;
        const after = item.classList.contains("drop-after");
        const next = order.filter((tool) => tool !== dragging);
        next.splice(next.indexOf(id) + (after ? 1 : 0), 0, dragging);
        const moved = dragging;
        dragging = null;
        commit(next, hidden, moved, "input", `${toolInfo(moved).label}, position ${next.indexOf(moved) + 1} of ${order.length}.`);
      });
      return item;
    }));
  };
  paint();
  // Phone and desktop layouts are stored separately. Refresh after rotation.
  const layout = matchMedia("(max-width: 760px)");
  const refresh = () => { dragging = null; paint(); };
  queueMicrotask(() => {
    const dialog = list.closest("dialog");
    if (!dialog) return;
    layout.addEventListener("change", refresh);
    dialog.addEventListener("close", () => layout.removeEventListener("change", refresh), { once: true });
  });
  return el("div", {}, [summary, hint, status, list, foot]);
}

function workspaceSection() {
  const status = el("div", { class: "hosting-status" }, [
    el("span", { class: "hosting-icon", text: account.enabled ? "↗" : "⌂" }),
    el("div", {}, [el("strong", { text: account.enabled ? "Hosted workspace" : "On this computer" }), el("p", { text: account.enabled ? account.publicUrl ?? "Account access" : "Boards are plain files on this machine. Invite people with folder links." })]),
    el("span", { class: "status-badge", text: account.enabled ? "Hosted" : "Local" }),
  ]);
  if (account.enabled) return [status, ...accountSection()];
  return [
    status,
    el("p", { class: "settings-group", text: "Share beyond this computer" }),
    el("p", { class: "hint", text: "Start Quanta from a terminal with a tunnel to get a public link, or on your network for devices nearby:" }),
    el("pre", { class: "share-cmd", text: "quanta --tunnel        # over the internet\nquanta --share         # on your network\nquanta config mode tunnel   # make the tunnel the default" }),
  ];
}

function shortcutsSection() {
  const grid = $("#shortcutGrid").cloneNode(true);
  grid.removeAttribute("id");
  return [grid];
}
