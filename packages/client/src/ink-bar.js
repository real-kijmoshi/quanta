// The options of the pen, marker, eraser and lasso, shown above the tray while
// one of them is in hand. Both editions share it.
import { $, app, el, on } from "./core.js";
import { setMode } from "./canvas.js";
import { icon } from "./icons.js";
import { applyInkPreset, currentInkPreset, fingersDraw, HIGHLIGHT_COLORS, INK_COLORS, inkSettings, recentInkKey, recentInkPresets, setInk } from "./ink.js";
import { displayInk } from "./theme.js";
import { runCommand } from "./ui.js";

export function mountInkBar() {
  $("#inkBar").addEventListener("pointerdown", (event) => event.stopPropagation());
  document.addEventListener("pointerdown", (event) => { if (!event.target.closest("#inkMore, #inkMoreBtn")) closeInkMore(); }, true);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !$("#inkMore")) return;
    event.preventDefault();
    event.stopPropagation();
    closeInkMore();
    $("#inkMoreBtn")?.focus();
  }, true);
  on("ink:recent", renderInkBar);
  on("ink:settings", () => { if (!adjustingWidth) renderInkBar(); });
  on("theme", renderInkBar);
}

function segmented(options, current, onPick) {
  return el(
    "div",
    { class: "seg" },
    options.map(([value, label, title]) =>
      el("button", { class: value === current ? "on" : "", "aria-pressed": String(value === current), title: title ?? label, text: label, onclick: () => onPick(value), type: "button" }),
    ),
  );
}

const inkName = (color) => ["Black", "Blue", "Red", "Green", "Purple", "Orange", "Teal", "Pink"][INK_COLORS.indexOf(color)] ?? "Custom";
const highlightName = (color) => ["Yellow", "Green", "Blue", "Pink", "Orange"][HIGHLIGHT_COLORS.indexOf(color)] ?? "Custom";

// Steadies a shaky hand: points are pulled toward the pen's path, never rewritten later.
function stabilizeSelect() {
  const select = el("select", { class: "ink-select", "aria-label": "Pen stabilization", title: "Smooths small hand tremors while you draw" },
    [[0, "Off"], [0.35, "Light"], [0.75, "Strong"]].map(([value, text]) => el("option", { value, text })));
  select.value = String(inkSettings.stabilization || 0);
  select.onchange = () => setInk({ stabilization: Number(select.value) });
  return select;
}

function inkWidths(current, sizes, color, pick) {
  return el("div", { class: "ink-widths", role: "group", "aria-label": "Quick widths" },
    sizes.map(size => el("button", {
      type: "button", title: `${size} px`, "aria-label": `${size} px`,
      "aria-pressed": String(current === size), onclick: () => pick(size),
      style: `--sample: ${size}px; --sample-color: ${color}`,
    })));
}

let adjustingWidth = false;
let compactPalette = false;

/** Picking up the pen a second time folds its options away. */
export function togglePalette() {
  compactPalette = !compactPalette;
  renderInkBar();
  $("#inkBar .palette-toggle")?.focus({ preventScroll: true });
}

const PEN_STYLES = [
  ["ballpoint", "Pen", "Even, smooth line", '<path d="M4 15c4-9 6-9 8-3s4 5 8-4" stroke-width="2"/>'],
  ["fountain", "Fountain", "Tapered; varies with stylus pressure", '<path d="M3.5 15.4C8 5.6 10 6 12 12s4.400 4.600 8.500-4.200C17.600 18 13 18.500 10.800 12.800 9.200 8.600 7.600 9.400 3.500 15.400z" fill="currentColor" stroke="none"/>'],
  ["brush", "Brush", "Very expressive, varies with speed", '<path d="M3 16C6.500 5 11 3.500 12.500 10.500c1 4.500 3.500 3.500 8-4C18.500 18.500 11.500 21 9.500 13.500 8.500 10 6.500 11 3 16z" fill="currentColor" stroke="none"/>'],
];

function penStyles() {
  return el("div", { class: "ink-nibs", role: "group", "aria-label": "Pen type" },
    PEN_STYLES.map(([style, label, title, path]) => el("button", {
      type: "button", title: `${label}: ${title.toLowerCase()}`, "aria-label": label,
      "aria-pressed": String(inkSettings.style === style), onclick: () => setInk({ style }),
      html: `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`,
    })));
}

/** The pens used last, as a stroke of each. The one in hand is left out. */
function recentPens() {
  const current = recentInkKey(currentInkPreset(app.mode));
  const buttons = recentInkPresets().filter((preset) => recentInkKey(preset) !== current).map((preset) => {
    const marker = preset.tool === "highlighter";
    const penName = { fountain: "fountain pen", brush: "brush" }[preset.style] ?? "pen";
    const label = `${(marker ? highlightName : inkName)(preset.color)} ${marker ? "highlighter" : penName}, ${preset.size} px`;
    return el("button", {
      type: "button", title: label, "aria-label": label, dataset: { quickInk: recentInkKey(preset) },
      style: `--quick-ink:${marker ? preset.color : displayInk(preset.color)};--quick-width:${Math.min(9, Math.max(1.6, preset.size * (marker ? 1.4 : .8)))}`,
      onclick: () => {
        applyInkPreset(preset);
        if (app.mode !== preset.tool) setMode(preset.tool);
      },
      html: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 15c4-9 6-9 8-3s4 5 8-4"/></svg>',
    });
  });
  return buttons.length ? [el("i", { class: "tool-sep" }), el("div", { class: "ink-recents", role: "group", "aria-label": "Recent pens" }, buttons)] : [];
}

const inkColor = (color, shown, current, label, onPick) => el("button", {
  class: `ink-color${color === current ? " active" : ""}`, type: "button", style: `--ink:${shown}`,
  title: label, "aria-label": label, "aria-pressed": String(color === current), onclick: () => onPick(color),
});

// ------------------------------------------------- the pen's less used options

function closeInkMore() {
  $("#inkMore")?.remove();
  $("#inkMoreBtn")?.setAttribute("aria-expanded", "false");
}

function openInkMore(button) {
  const box = el("div", { class: "ink-more", id: "inkMore", role: "group", "aria-label": "Pen options" }, [
    toggle("Straighten shapes", inkSettings.snap, (snap) => setInk({ snap }), "Draw a shape and hold still to straighten it"),
    toggle("Only the stylus draws", !fingersDraw(), (stylusOnly) => setInk({ fingerDraws: !stylusOnly }), "Fingers pan and only a stylus draws (palm rejection)"),
    el("label", { class: "ink-field" }, [el("span", { text: "Steady hand" }), stabilizeSelect()]),
    el("p", { class: "ink-hint", text: "Hold Shift while you draw for a straight line. Hold still at the end of a shape to tidy it." }),
  ]);
  box.addEventListener("pointerdown", (event) => event.stopPropagation());
  const bar = $("#inkBar");
  bar.after(box);
  const shell = bar.offsetParent.getBoundingClientRect();
  const from = button.getBoundingClientRect();
  const dock = innerWidth <= 760 ? "bottom" : document.body.dataset.dock ?? "bottom";
  const options = bar.getBoundingClientRect();
  let left = from.right - box.offsetWidth;
  let top = dock === "top" ? options.bottom + 8 : options.top - box.offsetHeight - 8;
  if (dock === "left") left = options.right + 8;
  if (dock === "right") left = options.left - box.offsetWidth - 8;
  if (dock === "left" || dock === "right") top = from.bottom - box.offsetHeight;
  box.style.left = `${Math.max(8, Math.min(left, shell.right - box.offsetWidth - 8)) - shell.left}px`;
  box.style.top = `${Math.max(8, top) - shell.top}px`;
  button.setAttribute("aria-expanded", "true");
  box.querySelector("input")?.focus({ preventScroll: true });
}

function inkMoreButton() {
  const open = Boolean($("#inkMore"));
  const button = el("button", { class: "ink-action", id: "inkMoreBtn", type: "button", "aria-haspopup": "true", "aria-expanded": String(open), title: "Pen options" }, [icon("sliders"), el("span", { text: "Options" })]);
  button.addEventListener("click", () => ($("#inkMore") ? closeInkMore() : openInkMore(button)));
  return button;
}

export function renderInkBar() {
  const bar = $("#inkBar");
  if (bar.hidden) return closeInkMore();
  const mode = app.mode;
  const parts = [];
  if (mode === "pen") {
    const pick = (color) => setInk({ color });
    parts.push(
      el("div", { class: "ink-colors" }, [
        ...INK_COLORS.map((color) => inkColor(color, displayInk(color), inkSettings.color, `${inkName(color)} ink`, pick)),
        customColor(inkSettings.color, pick),
      ]),
      el("i", { class: "tool-sep" }),
      inkWidths(inkSettings.size, [1.5, 3.5, 7], "currentColor", (size) => setInk({ size })),
      sizeSlider(inkSettings.size, 0.6, 16, (size) => setInk({ size }), displayInk(inkSettings.color)),
      el("i", { class: "tool-sep" }),
      penStyles(),
      inkMoreButton(),
      ...recentPens(),
    );
  } else {
    closeInkMore();
  }
  if (mode === "highlighter") {
    const pick = (highlightColor) => setInk({ highlightColor });
    parts.push(
      el("div", { class: "ink-colors" }, [
        ...HIGHLIGHT_COLORS.map((color) => inkColor(color, color, inkSettings.highlightColor, `${highlightName(color)} marker`, pick)),
        customColor(inkSettings.highlightColor, pick),
      ]),
      el("i", { class: "tool-sep" }),
      inkWidths(inkSettings.highlightSize, [3, 5, 10], "currentColor", (highlightSize) => setInk({ highlightSize })),
      sizeSlider(inkSettings.highlightSize, 2, 14, (highlightSize) => setInk({ highlightSize }), inkSettings.highlightColor),
      el("i", { class: "tool-sep" }),
      toggle("Straighten lines", inkSettings.snap, (snap) => setInk({ snap }), "Hold at the end of a stroke to straighten it"),
      ...recentPens(),
    );
  } else if (mode === "eraser") {
    parts.push(
      segmented(
        [
          ["stroke", "Whole stroke", "Remove entire strokes you touch"],
          ["precise", "Precise", "Erase only what's under the eraser"],
        ],
        inkSettings.eraser,
        (eraser) => setInk({ eraser }),
      ),
      el("i", { class: "tool-sep" }),
      sizeSlider(inkSettings.eraserSize, 4, 60, (eraserSize) => setInk({ eraserSize }), "var(--muted)"),
      el("i", { class: "tool-sep" }),
      el("button", { class: "ink-action danger", text: "Clear all ink", onclick: () => runCommand("clear-ink"), type: "button" }),
    );
  } else if (mode === "lasso") {
    parts.push(el("span", { class: "ink-hint", text: "Circle ink or cards, then drag inside to move them. Delete removes them." }));
  }
  const drawable = mode === "pen" || mode === "highlighter";
  bar.classList.toggle("condensed", drawable && compactPalette);
  // Picking up the pen a second time puts its options away.
  if (drawable && compactPalette) {
    closeInkMore();
    const marker = mode === "highlighter";
    parts.splice(0, parts.length, el("button", {
      type: "button", class: "ink-action palette-toggle", title: "Show drawing controls", "aria-expanded": "false", onclick: togglePalette,
    }, [
      el("i", { style: `background:${marker ? inkSettings.highlightColor : displayInk(inkSettings.color)}` }),
      el("span", { text: `${marker ? "Marker" : "Pen"}, ${marker ? inkSettings.highlightSize : inkSettings.size} px` }),
      el("span", { class: "icon", html: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg>' }),
    ]));
  }
  const focused = bar.contains(document.activeElement)
    ? [...bar.querySelectorAll("button,input,select")].indexOf(document.activeElement) : -1;
  bar.dataset.mode = mode;
  bar.replaceChildren(...parts);
  if (focused >= 0) bar.querySelectorAll("button,input,select")[focused]?.focus({ preventScroll: true });
}

function customColor(value, onPick) {
  const input = el("input", { type: "color", value: /^#[0-9a-f]{6}$/i.test(value) ? value : "#1f2328", title: "Custom colour", "aria-label": "Custom colour" });
  input.addEventListener("input", () => onPick(input.value));
  return el("label", { class: "custom-color", title: "Custom colour" }, [input]);
}

function sizeSlider(value, min, max, onChange, color) {
  const preview = el("i", { class: "size-preview", style: `--ink:${color}` });
  const readout = el("span", { class: "size-value", text: `${Number(value).toFixed(1)} px` });
  const setPreview = (v) => {
    const px = Math.max(2, Math.min(22, v * (app.mode === "highlighter" ? 2 : 1.2)));
    preview.style.width = preview.style.height = `${px}px`;
  };
  setPreview(value);
  const input = el("input", { type: "range", min: String(min), max: String(max), step: "0.1", value: String(value), title: "Stroke size", "aria-label": "Stroke size" });
  input.addEventListener("input", () => {
    setPreview(Number(input.value));
    readout.textContent = `${Number(input.value).toFixed(1)} px`;
    // Replacing a captured range control interrupts the drag.
    for (const button of $("#inkBar").querySelectorAll(".ink-widths button")) {
      button.setAttribute("aria-pressed", String(parseFloat(button.title) === Number(input.value)));
    }
    adjustingWidth = true;
    try { onChange(Number(input.value)); }
    finally { adjustingWidth = false; }
  });
  return el("label", { class: "size-slider" }, [el("span", { class: "size-dot" }, [preview]), input, readout]);
}

function toggle(label, value, onChange, title) {
  const input = el("input", { type: "checkbox", checked: value ? true : null });
  input.addEventListener("change", () => onChange(input.checked));
  return el("label", { class: "ink-toggle", title }, [input, el("span", { text: label })]);
}
