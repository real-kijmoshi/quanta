// Board objects: DOM rendering, text editing, selection, and the selection
// toolbar. Geometry lives in the document; this module only reflects it.
import { $, app, el, emit, on, peerStyle, relativeTime, setPrefs, shortcut, toast } from "./core.js";
import { icon, smartButton } from "./icons.js";
import {
  addObject,
  beginGesture,
  defaultSize,
  duplicateObjects,
  endGesture,
  object,
  objectList,
  raiseObjects,
  refuseEdit,
  removeObjects,
  sendPresence,
  state,
  updateObject,
  updateObjects,
} from "./doc.js";
import { resultChart } from "../../shared/result-series.js";
import { arrowGeometry, arrowSvg, routeArrow } from "./arrows.js";
import { closeOverGroups } from "./arrange.js";
import { fitFontSize, noteBaseSize } from "./fit-text.js";
import { SHAPES, shapeLabel, shapeMarkup, textInsets } from "./shapes.js";
import { glyph, shapeGlyph } from "./direct-icons.js";
import { headsOf, HEADS, ROUTES } from "./connectors.js";
import { highlight } from "./highlight.js";
import { INK_COLORS, setDuplicateHandler } from "./ink.js";
import { evaluateCard, formatNumber, numberTex } from "./math.js";
import { buildPlot, renderPlot, setParamInText } from "./plot.js";
import { escapeHtml, renderRich, tex, toggleTask } from "./rich.js";
import { availableLanguages, pythonWhere, runCodeObject, trustCode } from "./run.js";
import { safeColor, safeNumber } from "./safe.js";
import { displayInk } from "./theme.js";
import { placeBar, reveal, uncover, view, viewportWorldRect } from "./view.js";
import { renderSolutionCard } from "./solution-view.js";

const nodes = new Map();
// Reverse connector lookup: moving a card visits its connectors, not the board.
const attachedArrows = new Map();
const arrowLinks = new Map();
function indexArrow(id, obj) {
  const previous = arrowLinks.get(id) ?? [];
  const next = obj?.type === "arrow" ? [...new Set([obj.props?.from, obj.props?.to].filter(Boolean))] : [];
  if (previous.length === next.length && previous.every((value, i) => value === next[i])) return;
  for (const target of previous) {
    const ids = attachedArrows.get(target);
    ids?.delete(id);
    if (!ids?.size) attachedArrows.delete(target);
  }
  if (next.length) arrowLinks.set(id, next);
  else arrowLinks.delete(id);
  for (const target of next) {
    if (!attachedArrows.has(target)) attachedArrows.set(target, new Set());
    attachedArrows.get(target).add(id);
  }
}
let selectedNodes = new Set();
let world = null;
let frame = null;
let toolbar = null;
const cardTypes = new Map();

/** Let a feature module supply its own card DOM, renderer and optional editor. */
export function registerCardType(type, spec) {
  cardTypes.set(type, spec);
}

export const NOTE_COLORS = ["yellow", "blue", "green", "pink", "purple", "plain"];
export const PAPERS = [
  ["none", "Blank"],
  ["ruled", "Ruled"],
  ["grid", "Grid"],
  ["dots", "Dots"],
  ["graph", "Graph"],
  ["cornell", "Cornell"],
  ["music", "Music"],
];
const ARROW_PAD = 24;
const RICH_TYPES = new Set(["note", "text"]);

export function mountObjects() {
  world = $("#world");
  frame = $("#selectionFrame");
  toolbar = $("#objectToolbar");

  // A panel that opens over the selected cards moves the board out from under itself.
  // It waits a frame, for a panel this one replaces to go.
  const makeRoom = () => requestAnimationFrame(() => {
    const box = innerWidth > 760 && selectionBounds();
    if (box) uncover({ x: box.x, y: box.y, w: box.r - box.x, h: box.b - box.y });
  });
  on("panel:open", makeRoom);
  on("boards:panel", () => { if (document.body.classList.contains("boards-open")) makeRoom(); });

  on("board:opened", () => {
    for (const node of nodes.values()) node.remove();
    nodes.clear();
    attachedArrows.clear();
    arrowLinks.clear();
    selectedNodes.clear();
    tagLayer?.replaceChildren();
    drawn = null;
    syncObjects();
  });
  on("doc:changed", ({ ids, remote } = {}) => {
    if (ids == null || ids.length) syncObjects(ids);
    if (tagLayer?.childElementCount) renderPeerSelections();
    if (!remote && ids?.length) rerouteArrows(ids);
  });
  on("view", () => {
    drawNearby();
    updateSelectionUI();
  });
  on("selection", () => {
    updateSelectionUI();
    sendPresence({ sel: [...app.selection] });
  });
  on("katex:ready", () => {
    for (const [id, node] of nodes) {
      node._memo = null;
      const obj = object(id);
      if (obj) render(node, obj);
    }
  });
  // Cursor moves arrive many times a second; only redo outlines when someone's
  // selection or editing state actually changed.
  let peerKey = "";
  const peersChanged = () => {
    const key = [...app.peers.values()].map((p) => `${p.id}:${p.color}:${p.name}:${p.editing ?? ""}:${(p.sel ?? []).join(",")}`).join("|");
    if (key === peerKey) return;
    peerKey = key;
    renderPeerSelections();
  };
  on("peer:update", peersChanged);
  on("peer:left", peersChanged);
  on("peers", peersChanged);
  // Portal labels show the destination's current name.
  on("workspace", () => {
    for (const [id, node] of nodes) {
      const obj = object(id);
      if (obj?.type !== "portal") continue;
      node._rendered = null;
      node._viewKey = null;
      render(node, obj);
    }
  });
  on("theme", () => {
    for (const [id, node] of nodes) {
      const obj = object(id);
      if (obj?.type !== "arrow") continue;
      node._memo = null;
      render(node, obj);
    }
    updateSelectionUI();
  });
  on("runtimes", () => {
    for (const [id, node] of nodes) {
      const obj = object(id);
      if (obj?.type === "code") {
        node._memo = null;
        render(node, obj);
      }
    }
  });

  setDuplicateHandler((ids, offset) => duplicateObjects(ids, offset));

  world.addEventListener("dblclick", (event) => {
    if (app.mode !== "select") return;
    const node = event.target.closest(".obj");
    if (!node) return;
    event.stopPropagation();
    if (node.dataset.type === "portal") emit("portal:enter", node.dataset.id);
    else startEdit(node.dataset.id, { enter: true });
  });
  world.addEventListener("click", (event) => {
    const task = event.target.closest("[data-task]");
    if (task) {
      const id = task.closest(".obj").dataset.id;
      const obj = object(id);
      if (obj) updateObject(id, { text: toggleTask(obj.text, Number(task.dataset.task)) });
    }
  });

  toolbar.addEventListener("pointerdown", (event) => event.stopPropagation());
  toolbar.addEventListener("input", (event) => {
    const field = event.target.closest("input[type=color]")?.dataset.field;
    if (!field) return;
    updateObjects([...app.selection].filter((id) => object(id)?.type === "shape"), (o) => ({ props: { ...o.props, [field]: event.target.value } }));
  });
  // A flyout closes when you press anywhere else.
  document.addEventListener("pointerdown", (event) => {
    if (!openPop || event.target.closest?.(".tb-pop-wrap")) return;
    toolbar.querySelectorAll(".tb-pop-wrap.open").forEach((wrap) => wrap.classList.remove("open"));
    openPop = "";
  }, true);
  toolbar.addEventListener("click", (event) => {
    const button = event.target.closest("[data-act]");
    if (!button) return;
    const ids = [...app.selection];
    const act = button.dataset.act;
    const value = button.dataset.value;
    const setProp = (key, v, only = null) => updateObjects(only ? ids.filter((id) => only.includes(object(id)?.type)) : ids, (o) => ({ props: { ...o.props, [key]: v } }));
    if (act === "pop") {
      const wrap = button.closest(".tb-pop-wrap");
      const open = !wrap.classList.contains("open");
      for (const other of toolbar.querySelectorAll(".tb-pop-wrap.open")) other.classList.remove("open");
      wrap.classList.toggle("open", open);
      button.setAttribute("aria-expanded", String(open));
      openPop = open ? value : "";
      return;
    }
    if (act === "color") {
      // Choosing a named colour replaces any custom fill.
      updateObjects(ids.filter((id) => ["note", "shape"].includes(object(id)?.type)), (o) => {
        const props = { ...o.props, color: value };
        delete props.fill;
        return { props };
      });
    }
    else if (act === "shape") setProp("kind", value, ["shape"]);
    else if (act === "fill") setProp("fill", value, ["shape"]);
    else if (act === "stroke") setProp("stroke", value, ["shape"]);
    else if (act === "paper") setProp("paper", value);
    else if (act === "route") {
      setPrefs("connector:route", value);
      updateObjects(ids, (o) => ({ props: { ...o.props, route: value, bend: 0 } }));
    }
    else if (act === "start-head" || act === "end-head") {
      const side = act === "start-head" ? "start" : "end";
      updateObjects(ids, (o) => {
        const heads = headsOf(o.props);
        const next = HEADS[(HEADS.indexOf(heads[side]) + 1) % HEADS.length];
        const props = { ...o.props, startHead: heads.start, endHead: heads.end, [`${side}Head`]: next };
        delete props.head;
        return { props };
      });
    } else if (act === "width") {
      updateObjects(ids, (o) => ({ props: { ...o.props, width: ARROW_WIDTHS[(ARROW_WIDTHS.indexOf(o.props?.width ?? 2) + 1) % ARROW_WIDTHS.length] ?? 2 } }));
    } else if (act === "label") startEdit(ids[0]);
    else if (act === "dash") updateObjects(ids, (o) => ({ props: { ...o.props, dash: !o.props?.dash } }));
    else if (act === "arrow-color") setProp("color", value, ["arrow"]);
    else if (act === "group" || act === "ungroup" || act === "arrange") emit("direct:act", { act, value, ids });
    else if (act === "lock") {
      const lock = !ids.every((id) => object(id)?.props?.locked);
      setProp("locked", lock);
      toast(lock ? "Locked — it can't be moved until unlocked" : "Unlocked");
    } else if (act === "front") raiseObjects(ids, 1);
    else if (act === "back") raiseObjects(ids, -1);
    else if (act === "duplicate") {
      const copies = duplicateObjects(ids);
      select(copies.map((c) => c.id));
    } else if (act === "delete") {
      removeObjects(ids);
      clearSelection();
    } else if (act === "run") {
      for (const id of ids) runCodeObject(id);
    } else if (act === "lang") {
      setProp("lang", value);
    } else if (act === "edit") startEdit(ids[0]);
    else if (act === "portal-target") emit("portal:pick", ids[0]);
    else if (act === "portal-go") emit("portal:enter", ids[0]);
    else if (act === "portal-spot") emit("portal:spot", ids[0]);
    else if (act === "portal-style") {
      const portal = object(ids[0]);
      // Keep the centre where it was while the shape changes.
      const size = value === "window" ? WINDOW_SIZE : RING_SIZE;
      updateObject(ids[0], { x: Math.round(portal.x + portal.w / 2 - size.w / 2), y: Math.round(portal.y + portal.h / 2 - size.h / 2), ...size, props: { ...portal.props, style: value } });
    } else if (act === "portal-lens") {
      const lens = object(ids[0]).props?.lens ?? 0.5;
      setProp("lens", Math.max(0.05, Math.min(3, value === "in" ? lens * 1.5 : lens / 1.5)));
    }
    updateSelectionUI();
  });
}

// ------------------------------------------------------------- element build

function textArea(obj, className) {
  return el("textarea", {
    class: className,
    spellcheck: obj.type === "note" || obj.type === "text" ? "true" : "false",
    readonly: true,
    rows: "1",
    placeholder:
      obj.type === "code"
        ? "// code"
        : obj.type === "math"
          ? "x = 1 + 2"
          : obj.type === "plot"
            ? "f(x) = sin(x)"
            : obj.type === "arrow"
              ? "Label"
              : obj.type === "shape"
                ? "Type…" // short, so it fits inside small shapes like stars
                : "Type… **bold**, - lists, $math$",
  });
}

function build(obj) {
  const node = el("div", { class: `obj obj-${obj.type}`, dataset: { id: obj.id, type: obj.type } });
  const custom = cardTypes.get(obj.type);
  if (custom) {
    custom.build?.(node, obj);
    return node;
  }

  if (RICH_TYPES.has(obj.type)) {
    node.append(el("div", { class: "rich" }), textArea(obj, "obj-src"));
  } else if (obj.type === "code") {
    node.append(
      el("header", { class: "obj-head" }, [
        el("select", { class: "lang-select", title: "Language" }, availableLanguages().map((lang) => el("option", { value: lang, text: lang }))),
        el("span", { class: "run-where" }),
        el("div", { class: "head-right" }, [
          el("span", { class: "run-meta" }),
          el("button", { class: "run-btn", type: "button", title: shortcut("Run (Ctrl+Enter)"), text: "▶ Run" }),
        ]),
      ]),
      el("div", { class: "code-wrap" }, [el("pre", { class: "code-hl", "aria-hidden": "true" }), textArea(obj, "obj-code")]),
      el("footer", { class: "obj-output" }, [el("pre", { class: "out-text" }), el("div", { class: "out-images" }), el("div", { class: "out-chart" })]),
    );
    node.querySelector(".run-btn").addEventListener("click", (event) => {
      event.stopPropagation();
      runCodeObject(obj.id);
    });
    const select = node.querySelector(".lang-select");
    select.addEventListener("change", () => updateObject(obj.id, { props: { ...object(obj.id).props, lang: select.value } }));
    const area = node.querySelector("textarea");
    const pre = node.querySelector(".code-hl");
    area.addEventListener("scroll", () => {
      pre.scrollTop = area.scrollTop;
      pre.scrollLeft = area.scrollLeft;
    });
  } else if (obj.type === "math") {
    node.append(
      el("div", { class: "math-view" }),
      el("div", { class: "math-edit" }, [textArea(obj, "obj-src math-input"), el("div", { class: "math-results" })]),
    );
  } else if (obj.type === "plot") {
    node.append(
      el("div", { class: "plot-area" }),
      el("div", { class: "plot-sliders" }),
      el("div", { class: "plot-editor" }, [textArea(obj, "obj-src plot-input"), el("div", { class: "plot-errors" })]),
    );
    node.querySelector(".plot-sliders").addEventListener("input", (event) => {
      const input = event.target.closest("input[type=range]");
      if (!input) return;
      const current = object(obj.id);
      const text = setParamInText(current.text, Number(input.dataset.line), input.dataset.name, Number(input.value));
      if (!input._gesture) {
        input._gesture = true;
        beginGesture();
      }
      updateObject(obj.id, { text }, { history: false });
    });
    // Touch drags don't focus a range input, so track the press itself to keep
    // the inputs alive while the card re-renders under the finger.
    const sliderBox = node.querySelector(".plot-sliders");
    sliderBox.addEventListener("pointerdown", () => {
      sliderBox.dataset.dragging = "";
      const done = () => {
        delete sliderBox.dataset.dragging;
        window.removeEventListener("pointerup", done, true);
        window.removeEventListener("pointercancel", done, true);
      };
      window.addEventListener("pointerup", done, true);
      window.addEventListener("pointercancel", done, true);
    });
    node.querySelector(".plot-sliders").addEventListener("change", (event) => {
      const input = event.target.closest("input[type=range]");
      if (input?._gesture) {
        input._gesture = false;
        endGesture();
      }
    });
  } else if (obj.type === "shape") {
    node.append(el("div", { class: "shape-art", html: "<svg><g></g></svg>" }), textArea(obj, "obj-src shape-label"));
  } else if (obj.type === "frame") {
    node.append(el("input", { class: "frame-name", value: obj.text || "Frame", spellcheck: "false", "aria-label": "Frame name" }), el("div", { class: "frame-fill" }));
    const input = node.querySelector(".frame-name");
    input.addEventListener("change", () => updateObject(obj.id, { text: input.value }));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") input.blur();
      event.stopPropagation();
    });
  } else if (obj.type === "image") {
    node.append(el("img", { class: "obj-image", alt: obj.text || "Image", draggable: "false" }));
  } else if (obj.type === "comment") {
    const preview = el("span", { class: "comment-preview", tabindex: 0, role: "button", "aria-label": "Open comment thread", hidden: true }, [
      el("span", { class: "comment-avatar", "aria-hidden": "true" }),
      el("span", { class: "comment-copy" }, [el("span", { class: "comment-byline" }), el("span", { class: "comment-message" })]),
    ]);
    const open = (event) => {
      if (!["select", "comment"].includes(app.mode) || event.type === "keydown" && !["Enter", " "].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation(); emit("comment:new", obj.id);
    };
    // A click on the reply opens it; the pin remains the drag handle. Let ink
    // tools keep receiving pointer events through the preview while writing.
    preview.addEventListener("pointerdown", (event) => { if (["select", "comment"].includes(app.mode)) event.stopPropagation(); });
    preview.addEventListener("click", open); preview.addEventListener("keydown", open);
    node.append(el("span", { class: "pin-dot" }), el("span", { class: "pin-count" }), preview);
  } else if (obj.type === "portal") {
    // Both looks are built once; the style class picks which one shows.
    node.append(
      el("div", { class: "portal-ring", "aria-hidden": "true" }),
      el("canvas", { class: "portal-view", "aria-hidden": "true" }),
      el("div", { class: "portal-label" }, [el("small", { text: "Portal to" }), el("strong")]),
      el("button", { class: "portal-go", type: "button", text: "Enter →" }),
    );
    const go = node.querySelector(".portal-go");
    go.addEventListener("pointerdown", (event) => event.stopPropagation());
    go.addEventListener("click", (event) => {
      event.stopPropagation();
      emit("portal:enter", obj.id);
    });
  } else if (obj.type === "arrow") {
    // Parsed from markup so the <svg> lands in the SVG namespace.
    node.append(el("div", { class: "arrow-art", html: '<svg class="arrow-svg"></svg>' }), textArea(obj, "obj-src arrow-label"));
  }

  const area = node.querySelector("textarea");
  if (area) {
    area.addEventListener("input", () => {
      updateObject(obj.id, { text: area.value }, { history: false });
      if (obj.type === "code") trustCode(area.value);
      if (obj.type === "code") node.querySelector(".code-hl").innerHTML = highlight(area.value, object(obj.id)?.props?.lang);
    });
    area.addEventListener("focus", () => {
      app.editing = obj.id;
      node.classList.add("editing");
      beginGesture();
      sendPresence({ editing: obj.id });
    });
    area.addEventListener("blur", () => {
      area.readOnly = true;
      node.classList.remove("editing");
      if (app.editing === obj.id) app.editing = null;
      const current = object(obj.id);
      if (current && current.text !== area.value) updateObject(obj.id, { text: area.value }, { history: false });
      endGesture();
      node._memo = null;
      if (current) render(node, object(obj.id));
      sendPresence({ editing: null });
    });
    area.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        area.blur();
        return;
      }
      // Tab finishes this note and starts the next one beside it.
      if (event.key === "Tab" && !event.shiftKey && !area.readOnly && (obj.type === "note" || obj.type === "shape")) {
        event.preventDefault();
        event.stopPropagation();
        area.blur();
        emit(object(obj.id)?.props?.mind ? "mind:child" : "quick:sibling", obj.id);
        return;
      }
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        if (obj.type === "code") runCodeObject(obj.id);
        else area.blur();
        return;
      }
      // A read-only editor must not swallow Tab, or keyboard users cannot leave.
      if (event.key === "Tab" && !area.readOnly && (obj.type === "code" || obj.type === "math" || obj.type === "plot")) {
        event.preventDefault();
        area.setRangeText(object(obj.id)?.props?.lang === "python" ? "    " : "  ", area.selectionStart, area.selectionEnd, "end");
        area.dispatchEvent(new Event("input"));
        return;
      }
      event.stopPropagation();
    });
    area.addEventListener("pointerdown", (event) => {
      if (!area.readOnly) event.stopPropagation();
    });
    area.addEventListener("wheel", (event) => {
      if (!area.readOnly && area.scrollHeight > area.clientHeight) event.stopPropagation();
    });
  }
  return node;
}

// ----------------------------------------------------------------- renderers

function memo(node, key) {
  if (node._memo === key) return false;
  node._memo = key;
  return true;
}

// A note's text shrinks until it fits and grows with the note, so resizing keeps it readable.
// Widths come from a canvas, not the page, so fitting never forces a layout.
let measureContext = null;
let measureFont = "";
function measureText(text, size) {
  if (!measureContext) {
    measureContext = document.createElement("canvas").getContext("2d");
    measureFont = getComputedStyle(document.body).fontFamily || "sans-serif";
  }
  measureContext.font = `600 ${size}px ${measureFont}`;
  return measureContext.measureText(text).width;
}

function fitNote(node, obj) {
  const base = noteBaseSize(obj.w, obj.h);
  // Padding is 18 px each side (canvas.css); leave a little slack for list indents and spacing between paragraphs.
  const size = fitFontSize(obj.text, { width: obj.w - 36 - 8, height: obj.h - 36 - 6, max: base, min: 9, measure: measureText });
  node.style.setProperty("--note-font", `${size}px`);
}

function renderRichCard(node, obj) {
  const area = node.querySelector("textarea");
  if (!memo(node, `${obj.text}|${obj.type === "note" ? `${obj.w}|${obj.h}` : ""}`)) return;
  if (obj.type === "note") fitNote(node, obj);
  const rich = node.querySelector(".rich");
  rich.innerHTML = obj.text ? renderRich(obj.text) : `<p class="placeholder">${obj.type === "note" ? WRITE_HINT : "Text"}</p>`;
  if (document.activeElement !== area && area.value !== obj.text) area.value = obj.text ?? "";
}

function renderMath(node, obj) {
  const editing = node.classList.contains("editing");
  if (!memo(node, `${obj.text}|${editing}`)) return;
  const lines = evaluateCard(obj.text);
  if (editing) {
    node.querySelector(".math-results").replaceChildren(
      ...lines.map((line) => {
        if (line.kind === "blank" || line.kind === "comment") return el("div", { class: "math-line blank", text: " " });
        if (line.kind === "error") return el("div", { class: "math-line error", text: line.error, title: line.error });
        if (line.kind === "function") return el("div", { class: "math-line fn", text: "ƒ defined" });
        const label = line.kind === "assign" ? `${line.name} = ` : "= ";
        return el("div", { class: "math-line", text: `${label}${formatNumber(line.value)}` });
      }),
    );
    return;
  }
  const view = node.querySelector(".math-view");
  if (renderSolutionCard(view, obj.text)) return;
  const rows = lines
    .filter((line) => line.kind !== "blank")
    .map((line) => {
      if (line.kind === "comment") return `<div class="mrow comment">${escapeHtml(line.comment)}</div>`;
      const result =
        line.kind === "error"
          ? `<span class="mval error" title="${escapeHtml(line.error)}">${escapeHtml(line.error)}</span>`
          : line.kind === "function"
            ? ""
            : `<span class="mval">${tex(`= ${numberTex(line.value)}`)}</span>`;
      const body = line.tex ? tex(line.tex) : `<code>${escapeHtml(line.text)}</code>`;
      const note = line.comment ? `<span class="mnote">${escapeHtml(line.comment)}</span>` : "";
      return `<div class="mrow${line.kind === "error" ? " bad" : ""}"><span class="mexpr">${body}${note}</span>${result}</div>`;
    });
  view.innerHTML = rows.join("") || `<div class="mrow comment">Double-click to enter math, one line at a time</div>`;
}

function renderPlotCard(node, obj) {
  const editing = node.classList.contains("editing");
  if (!memo(node, `${obj.text}|${obj.w}|${obj.h}|${editing}`)) return;
  const model = buildPlot(obj.text);
  const sliders = node.querySelector(".plot-sliders");
  const sliderHeight = model.params.length ? Math.min(3, model.params.length) * 26 + 8 : 0;
  const plotW = Math.max(60, obj.w);
  const plotH = Math.max(60, obj.h - sliderHeight);
  const result = renderPlot(model, plotW, plotH);
  node.querySelector(".plot-area").innerHTML = result.svg;
  node.querySelector(".plot-area").style.height = `${plotH}px`;
  // Sliders: keep the existing inputs while dragging so the thumb isn't reset.
  const active = "dragging" in sliders.dataset || document.activeElement?.closest?.(".plot-sliders") === sliders;
  if (!active) {
    const ranges = obj.props?.sliders ?? {};
    sliders.replaceChildren(
      ...model.params.slice(0, 6).map((param) => {
        const span = Math.max(1, Math.abs(param.value) * 2);
        const range = ranges[param.name] ?? [Math.min(param.value, -span < 0 && param.value >= 0 ? 0 : param.value - span), param.value + span];
        return el("label", { class: "slider" }, [
          el("span", { class: "slider-name", html: tex(param.name.length > 1 && !param.name.includes("_") ? `\\mathrm{${param.name}}` : param.name) }),
          el("input", {
            type: "range",
            min: String(range[0]),
            max: String(range[1]),
            step: String((range[1] - range[0]) / 400),
            value: String(param.value),
            dataset: { line: String(param.line), name: param.name },
          }),
          el("span", { class: "slider-value", text: formatNumber(param.value) }),
        ]);
      }),
    );
  } else {
    for (const param of model.params) {
      const label = [...sliders.querySelectorAll("input")].find((input) => input.dataset.name === param.name)?.closest("label");
      if (label) label.querySelector(".slider-value").textContent = formatNumber(param.value);
    }
  }
  sliders.hidden = !model.params.length;
  node.querySelector(".plot-errors").textContent = result.errors.map((e) => `line ${e.line + 1}: ${e.error}`).join("\n");
  if (!sliders.hidden && !obj.props?.sliders) {
    // Remember slider ranges once, so they don't drift as the value changes.
    const ranges = {};
    for (const input of sliders.querySelectorAll("input")) ranges[input.dataset.name] = [Number(input.min), Number(input.max)];
    queueMicrotask(() => {
      const current = object(obj.id);
      if (current && !current.props?.sliders) updateObject(obj.id, { props: { ...current.props, sliders: ranges } }, { history: false });
    });
  }
}

function renderCode(node, obj) {
  const lang = obj.props?.lang || "javascript";
  const result = obj.props?.output;
  const area = node.querySelector("textarea");
  if (document.activeElement !== area && area.value !== obj.text) area.value = obj.text ?? "";
  if (!memo(node, `${obj.text}|${lang}|${JSON.stringify(result ?? null)}|${pythonWhere()}`)) return;
  const select = node.querySelector(".lang-select");
  if (select.value !== lang) select.value = lang;
  node.querySelector(".code-hl").innerHTML = highlight(area.value, lang);
  node.querySelector(".run-where").textContent =
    lang === "python" ? (pythonWhere() === "local" ? "this machine" : "in browser") : "in browser";
  const output = node.querySelector(".obj-output");
  const meta = node.querySelector(".run-meta");
  const text = node.querySelector(".out-text");
  const images = node.querySelector(".out-images");
  const chart = node.querySelector(".out-chart");
  chart.innerHTML = result?.ok && !result.running && !result.images?.length ? resultChart(result.series) : "";
  node.classList.toggle("running", Boolean(result?.running));
  if (!result) {
    output.className = "obj-output";
    text.textContent = shortcut("Not run yet · Ctrl+Enter");
    text.hidden = false;
    images.replaceChildren();
    meta.textContent = "";
    return;
  }
  if (result.running) {
    output.className = "obj-output";
    text.textContent = result.text || "Running…";
    text.hidden = false;
    images.replaceChildren();
    meta.textContent = "";
    return;
  }
  output.className = `obj-output ${result.ok ? "ok" : "bad"}`;
  text.textContent = result.text;
  text.hidden = !result.text;
  images.replaceChildren(...(result.images ?? []).map((src) => el("img", { src, alt: "Figure", draggable: "false" })));
  meta.textContent = result.ms != null ? `${result.ms} ms` : "";
}

function renderShape(node, obj) {
  const kind = obj.props?.kind ?? "rect";
  const area = node.querySelector("textarea");
  if (document.activeElement !== area && area.value !== obj.text) area.value = obj.text ?? "";
  const fill = safeColor(obj.props?.fill, undefined);
  const stroke = safeColor(obj.props?.stroke, undefined);
  const strokeWidth = safeNumber(obj.props?.strokeWidth, 2);
  if (!memo(node, `${kind}|${obj.w}|${obj.h}|${obj.props?.color}|${fill}|${stroke}|${strokeWidth}|${obj.text}`)) return;
  const group = node.querySelector("svg g");
  const { w, h } = obj;
  node.querySelector("svg").setAttribute("viewBox", `0 0 ${w} ${h}`);
  // Colours go through custom properties so the theme still decides the defaults.
  node.style.setProperty("--shape-fill", fill === "none" ? "transparent" : fill ?? "");
  if (!fill) node.style.removeProperty("--shape-fill");
  const paintStroke = stroke ? displayInk(stroke) : "var(--shape-stroke)";
  const common = `fill="var(--shape-fill)" stroke="${paintStroke}" stroke-width="${strokeWidth}"`;
  group.innerHTML = shapeMarkup(kind, w, h, common);
  // Text stays inside the outline, and shrinks before it would spill out.
  const inset = textInsets(kind, w, h);
  node.style.padding = inset ? `${inset.top}px ${inset.right}px ${inset.bottom}px ${inset.left}px` : "";
  const room = { width: w - (inset ? inset.left + inset.right : 0) - 20, height: h - (inset ? inset.top + inset.bottom : 0) - 20 };
  node.style.setProperty("--shape-font", `${fitFontSize(obj.text, { ...room, max: 13, min: 9, lineHeight: 1.5 })}px`);
}

function renderArrow(node, obj) {
  node.style.transform = `translate(${obj.x - ARROW_PAD}px, ${obj.y - ARROW_PAD}px)`;
  node.style.width = `${obj.w + ARROW_PAD * 2}px`;
  node.style.height = `${obj.h + ARROW_PAD * 2}px`;
  const svg = node.querySelector("svg");
  svg.setAttribute("viewBox", `0 0 ${obj.w + ARROW_PAD * 2} ${obj.h + ARROW_PAD * 2}`);
  svg.innerHTML = arrowSvg(obj, ARROW_PAD, displayInk);
  const label = node.querySelector("textarea");
  const mid = arrowGeometry(obj).geometry.mid;
  label.style.left = `${mid.x - obj.x + ARROW_PAD}px`;
  label.style.top = `${mid.y - obj.y + ARROW_PAD}px`;
  if (document.activeElement !== label && label.value !== obj.text) label.value = obj.text ?? "";
  label.classList.toggle("empty", !obj.text);
}

function render(node, obj) {
  const previous = node._rendered;
  node._rendered = obj;
  // A translation does not change card content, dimensions, or appearance.
  if (obj.type !== "arrow" && previous && node._memo !== null &&
      previous.type === obj.type && previous.w === obj.w && previous.h === obj.h &&
      previous.z === obj.z && previous.text === obj.text && previous.props === obj.props) {
    node.style.transform = `translate(${obj.x}px, ${obj.y}px)`;
    return;
  }
  node.classList.toggle("locked", Boolean(obj.props?.locked));
  node.style.zIndex = String(Math.round(obj.z ?? 0));
  if (obj.type === "arrow") return renderArrow(node, obj);
  node.style.transform = `translate(${obj.x}px, ${obj.y}px)`;
  node.style.width = `${obj.w}px`;
  node.style.height = obj.type === "text" ? "auto" : `${obj.h}px`;
  if (obj.type === "text") node.style.minHeight = `${Math.min(obj.h, 400)}px`;
  node.dataset.color = obj.props?.color ?? (obj.type === "note" ? "yellow" : "plain");

  const custom = cardTypes.get(obj.type);
  if (custom) {
    custom.render?.(node, obj);
    return;
  }

  if (RICH_TYPES.has(obj.type)) renderRichCard(node, obj);
  else if (obj.type === "code") renderCode(node, obj);
  else if (obj.type === "math") {
    const area = node.querySelector("textarea");
    if (document.activeElement !== area && area.value !== obj.text) area.value = obj.text ?? "";
    renderMath(node, obj);
  } else if (obj.type === "plot") {
    const area = node.querySelector("textarea");
    if (document.activeElement !== area && area.value !== obj.text) area.value = obj.text ?? "";
    renderPlotCard(node, obj);
  } else if (obj.type === "shape") renderShape(node, obj);
  else if (obj.type === "frame") {
    const input = node.querySelector(".frame-name");
    if (document.activeElement !== input && input.value !== obj.text) input.value = obj.text ?? "";
    node.dataset.paper = obj.props?.paper ?? "none";
    node.classList.toggle("page", Boolean(obj.props?.page));
  } else if (obj.type === "image") {
    const img = node.querySelector("img");
    if (img.getAttribute("src") !== obj.props?.src) img.src = obj.props?.src ?? "";
  } else if (obj.type === "portal") {
    // Look the name up live so a renamed destination stays current.
    const target = state.workspace.boards.find((b) => b.id === obj.props?.boardId);
    const windowed = obj.props?.style === "window";
    const here = target && target.id === state.board?.id;
    node.querySelector(".portal-label small").textContent = windowed ? (here ? "Window to elsewhere on" : "Window to") : "Portal to";
    node.querySelector(".portal-label strong").textContent = obj.props?.boardId ? target?.name ?? "Missing board" : "Choose a destination";
    node.querySelector(".portal-go").textContent = obj.props?.boardId ? "Enter →" : "Pick board";
    node.classList.toggle("unlinked", !target);
    node.classList.toggle("window", windowed);
    node.title = target ? `Double-click to go to “${target.name}”` : "Pick a board for this portal";
    if (windowed) {
      // Repaint the view only when what it shows changed, not on every move.
      const key = JSON.stringify([obj.props?.boardId, obj.props?.spot, obj.props?.lens, obj.w, obj.h]);
      if (node._viewKey !== key) {
        node._viewKey = key;
        emit("portal:paint", { id: obj.id, canvas: node.querySelector(".portal-view") });
      }
    }
  } else if (obj.type === "comment") {
    const count = (obj.props?.thread ?? []).length;
    node.querySelector(".pin-count").textContent = count > 1 ? String(count) : "";
    node.classList.toggle("resolved", Boolean(obj.props?.resolved));
    const latest = obj.props?.thread?.at(-1), preview = node.querySelector(".comment-preview");
    preview.hidden = !latest || Boolean(obj.props?.resolved);
    if (latest) {
      node.querySelector(".comment-avatar").textContent = (latest.author || "?").slice(0, 1).toLocaleUpperCase();
      node.querySelector(".comment-byline").textContent = `${latest.author || "Anonymous"} · ${relativeTime(latest.at ?? obj.updatedAt)}`;
      node.querySelector(".comment-message").textContent = String(latest.text || "").slice(0, 240);
    }
    node.title = (obj.props?.thread ?? []).map((m) => `${m.author}: ${m.text}`).join("\n") || "Empty comment";
  }
}

// ---------------------------------------------------------------- large boards
//
// Browsers spend time on every card in the page, also on those far outside the window. Cards
// more than a screen away are taken out of the layout, and come back before they scroll in.

let drawn = null; // the part of the board whose cards are in the layout

function drawNearby() {
  const { x, y, r, b } = viewportWorldRect();
  const w = r - x;
  const h = b - y;
  const reach = (by) => ({ x: x - w * by, y: y - h * by, r: r + w * by, b: b + h * by });
  const soon = reach(0.3);
  if (drawn && soon.x >= drawn.x && soon.y >= drawn.y && soon.r <= drawn.r && soon.b <= drawn.b && w * 6 > drawn.r - drawn.x) return;
  drawn = w > 0 && h > 0 ? reach(1) : null;
  for (const [id, node] of nodes) place(node, object(id));
}

/** Put every card into the layout, for printing. The next change of view tidies up again. */
export function drawAll() {
  drawn = { x: -Infinity, y: -Infinity, r: Infinity, b: Infinity };
  for (const [id, node] of nodes) place(node, object(id));
}

function place(node, obj) {
  if (!obj) return;
  // A bent connector reaches outside its own box.
  const pad = obj.type === "arrow" ? Math.max(200, obj.w, obj.h) : 0;
  const away = Boolean(drawn) && (obj.x - pad > drawn.r || obj.y - pad > drawn.b || obj.x + obj.w + pad < drawn.x || obj.y + obj.h + pad < drawn.y) && !node.contains(document.activeElement);
  if (away === Boolean(node._away)) return;
  node._away = away;
  node.classList.toggle("away", away);
  if (!away) cardTypes.get(obj.type)?.shown?.(node);
}

export function syncObjects(ids) {
  if (!state.board) return;
  if (!drawn) drawNearby();
  const objects = state.board.objects;
  if (ids && !ids.length) return;
  const list = ids ?? null;
  if (list) {
    for (const id of list) {
      const obj = objects[id];
      indexArrow(id, obj);
      const node = nodes.get(id);
      if (!obj) {
        node?.remove();
        nodes.delete(id);
        if (app.selection.delete(id)) emit("selection", app.selection);
      } else if (node) {
        render(node, obj);
        place(node, obj);
      } else {
        const created = build(obj);
        nodes.set(id, created);
        place(created, obj);
        world.append(created);
        render(created, obj);
      }
    }
  } else {
    for (const [id, node] of nodes) {
      if (!objects[id]) {
        node.remove();
        nodes.delete(id);
        indexArrow(id, null);
        app.selection.delete(id);
      }
    }
    for (const obj of objectList()) {
      indexArrow(obj.id, obj);
      let node = nodes.get(obj.id);
      if (!node) {
        node = build(obj);
        nodes.set(obj.id, node);
        place(node, obj);
        world.append(node);
      }
      render(node, obj);
      place(node, obj);
    }
  }
  updateSelectionUI();
}

export const nodeFor = (id) => nodes.get(id) ?? null;

// ------------------------------------------------------------------- arrows

let rerouting = false;

/** Keep attached arrows glued to the cards they connect. */
function rerouteArrows(changedIds) {
  if (rerouting) return;
  const candidates = new Set();
  for (const id of changedIds) {
    for (const arrowId of attachedArrows.get(id) ?? []) candidates.add(arrowId);
    if (arrowLinks.has(id)) candidates.add(id);
  }
  const arrows = [...candidates].map(object).filter(Boolean);
  if (!arrows.length) return;
  rerouting = true;
  try {
    for (const arrow of arrows) {
      const patch = routeArrow(arrow);
      if (patch) updateObject(arrow.id, patch, { history: false });
    }
  } finally {
    rerouting = false;
  }
}

// ----------------------------------------------------------------- selection

// A group the person has opened with a double-click: its members are picked one at a time.
let enteredGroup = null;
export const currentGroup = () => enteredGroup;
export function leaveGroup() {
  enteredGroup = null;
}

/** Pick whole groups: any member picked brings the rest of its group along. */
export function groupClosure(objectIds, strokeIds = []) {
  const board = state.board;
  if (!board) return { objectIds: new Set(objectIds), strokeIds: new Set(strokeIds), groups: new Set() };
  return closeOverGroups({ objectIds, strokeIds }, board.objects, board.strokes ?? {}, enteredGroup);
}

function settleGroups() {
  const board = state.board;
  const grouped = [...app.selection].some((id) => object(id)?.props?.group);
  if (!grouped) {
    enteredGroup = null;
    return;
  }
  // Leaving an opened group by picking something outside it closes it again.
  if (enteredGroup && ![...app.selection].some((id) => object(id)?.props?.group === enteredGroup)) enteredGroup = null;
  for (const id of groupClosure([...app.selection]).objectIds) if (board.objects[id]) app.selection.add(id);
}

/** `exact` picks just these cards, opening their group instead of selecting all of it. */
export function select(ids, { add = false, exact = false } = {}) {
  if (!add) app.selection.clear();
  for (const id of [].concat(ids)) if (object(id)) app.selection.add(id);
  if (exact) {
    const groups = new Set([...app.selection].map((id) => object(id)?.props?.group).filter(Boolean));
    enteredGroup = groups.size === 1 ? [...groups][0] : null;
  } else settleGroups();
  emit("selection", app.selection);
}

export function toggleSelect(id) {
  const members = object(id)?.props?.group && object(id).props.group !== enteredGroup ? groupClosure([id]).objectIds : [id];
  const remove = app.selection.has(id);
  for (const member of members) {
    if (remove) app.selection.delete(member);
    else app.selection.add(member);
  }
  settleGroups();
  emit("selection", app.selection);
}

export function clearSelection() {
  enteredGroup = null;
  if (!app.selection.size) return;
  app.selection.clear();
  emit("selection", app.selection);
}

export function selectAll() {
  app.selection.clear();
  for (const obj of objectList()) app.selection.add(obj.id);
  emit("selection", app.selection);
}

export function selectionBounds() {
  const items = [...app.selection].map(object).filter(Boolean);
  if (!items.length) return null;
  return {
    x: Math.min(...items.map((o) => o.x)),
    y: Math.min(...items.map((o) => o.y)),
    r: Math.max(...items.map((o) => o.x + o.w)),
    b: Math.max(...items.map((o) => o.y + o.h)),
  };
}

const btn = (act, text, title, value, extra = {}) =>
  el("button", { class: `tb-btn${extra.cls ? ` ${extra.cls}` : ""}`, dataset: { act, ...(value !== undefined ? { value } : {}) }, title, type: "button", text, "aria-label": /[a-z]{2}/i.test(text) ? null : title, ...extra.attrs });

const iconBtn = (act, name, title, cls = "") =>
  el("button", { class: `tb-btn tb-icon${cls ? ` ${cls}` : ""}`, dataset: { act }, title, type: "button", "aria-label": title }, [icon(name)]);

const ARRANGE_ACTIONS = [
  ["align-left", "Align left"], ["align-center", "Align centres"], ["align-right", "Align right"],
  ["align-top", "Align top"], ["align-middle", "Align middles"], ["align-bottom", "Align bottom"],
  ["distribute-x", "Distribute horizontally"], ["distribute-y", "Distribute vertically"],
  ["tidy", "Tidy up into a grid"], ["match-both", "Match size"], ["match-width", "Match width"], ["match-height", "Match height"],
];
export const ARRANGE_LABELS = Object.fromEntries(ARRANGE_ACTIONS);

const glyphBtn = (act, name, title, value, on = false) => {
  const button = el("button", { class: `tb-btn tb-icon${on ? " on" : ""}`, dataset: { act, ...(value !== undefined ? { value } : {}) }, title, type: "button", "aria-label": title });
  button.append(glyph(name));
  return button;
};

/** A button that opens a small panel of choices under it. */
const flyout = (name, button, panel) => {
  const wrap = el("div", { class: `tb-pop-wrap${openPop === name ? " open" : ""}` }, [button, el("div", { class: "tb-pop", role: "group", "aria-label": button.title }, panel)]);
  button.dataset.act = "pop";
  button.dataset.value = name;
  button.setAttribute("aria-haspopup", "true");
  button.setAttribute("aria-expanded", String(openPop === name));
  return wrap;
};

// smart.js says what a selected card can be asked to do; it registers here to avoid an import cycle.
let cardOffers = () => null;
export function setCardOffers(fn) {
  cardOffers = fn;
  toolbarKey = "";
}

const smartButtons = (offered) => offered && el("div", { class: "tb-group" }, offered.map((offer) => smartButton(...offer)));

function toolbarContent(items) {
  const parts = [];
  const types = new Set(items.map((o) => o.type));
  const only = (type) => types.size === 1 && types.has(type);
  const group = (children) => el("div", { class: "tb-group" }, children);
  const paintable = items.every((o) => o.type === "note" || o.type === "shape");

  const tints = () => NOTE_COLORS.map((color) => el("button", { class: "swatch", dataset: { act: "color", value: color, color }, title: color, "aria-label": `${color} colour`, type: "button" }));
  if (only("shape")) {
    const props = items[0].props ?? {};
    const kind = props.kind ?? "rect";
    const custom = /^#[0-9a-f]{6}$/i.test(props.fill ?? "") ? props.fill : null;
    const pick = el("button", { class: "tb-btn tb-shape", title: `Shape: ${shapeLabel(kind)}`, type: "button", "aria-label": `Shape: ${shapeLabel(kind)}` }, [shapeGlyph(kind)]);
    const fill = el("button", { class: "tb-btn tb-paint", title: "Fill colour", type: "button" }, [
      el("i", { class: `tb-dot${props.fill === "none" ? " none" : ""}`, dataset: { color: props.color ?? "plain" }, style: custom ? `background: ${custom}` : "" }), el("span", { text: "Fill" }),
    ]);
    const line = el("button", { class: "tb-btn tb-paint", title: "Line colour", type: "button" }, [
      el("i", { class: "tb-dot line", style: `--line-ink: ${props.stroke ? displayInk(props.stroke) : "var(--shape-stroke)"}` }), el("span", { text: "Line" }),
    ]);
    parts.push(group([
      flyout("shapes", pick, SHAPES.map(([id, label]) =>
        el("button", { class: `tb-btn tb-shape${id === kind ? " on" : ""}`, dataset: { act: "shape", value: id }, title: label, type: "button", "aria-label": label }, [shapeGlyph(id)]))),
      flyout("fill", fill, [
        ...tints(),
        el("button", { class: "swatch none", dataset: { act: "fill", value: "none" }, title: "No fill", "aria-label": "No fill", type: "button" }),
        el("label", { class: "custom-color custom-fill", title: "Custom fill" }, [el("input", { type: "color", value: custom ?? "#ffffff", dataset: { field: "fill" }, "aria-label": "Custom fill" })]),
      ]),
      flyout("line", line, INK_COLORS.map((color) => el("button", { class: `ink-color small${props.stroke === color ? " active" : ""}`, style: `--ink:${displayInk(color)}`, dataset: { act: "stroke", value: color }, title: "Line colour", "aria-label": `Line colour ${color}`, type: "button" }))),
    ]));
  } else if (paintable) {
    parts.push(group(tints()));
  }
  if (only("code") && items.length === 1) {
    const lang = items[0].props?.lang ?? "javascript";
    parts.push(group([
      btn("lang", "JS", "JavaScript", "javascript", { cls: lang === "javascript" ? "on" : "" }),
      btn("lang", "Py", "Python", "python", { cls: lang === "python" ? "on" : "" }),
      btn("run", "▶ Run", shortcut("Run (Ctrl+Enter)")),
    ]));
  }
  if (only("frame")) {
    const paper = items[0].props?.paper ?? "none";
    parts.push(group(PAPERS.map(([value, label]) => btn("paper", label, `${label} paper`, value, { cls: paper === value ? "on" : "" }))));
  }
  if (only("arrow")) {
    const props = items[0].props ?? {};
    const route = props.route ?? "straight";
    const heads = headsOf(props);
    parts.push(group(ROUTES.map((value) => glyphBtn("route", `route-${value}`, { straight: "Straight line", curve: "Curved line", elbow: "Elbow line" }[value], value, route === value))));
    parts.push(group([
      glyphBtn("start-head", `head-${heads.start === "arrow" ? "arrow" : heads.start}`, `Start: ${heads.start}. Click to change`),
      glyphBtn("end-head", `head-${heads.end === "arrow" ? "arrow" : heads.end}`, `End: ${heads.end}. Click to change`),
      glyphBtn("dash", "dash", "Dashed", undefined, Boolean(props.dash)),
      glyphBtn("width", "width", `Thickness ${props.width ?? 2}. Click to change`),
      glyphBtn("label", "label", "Add or edit a label"),
    ]));
    parts.push(group(INK_COLORS.slice(0, 5).map((color) => el("button", { class: "ink-color small", style: `--ink:${displayInk(color)}`, dataset: { act: "arrow-color", value: color }, title: "Colour", "aria-label": `Line colour ${color}`, type: "button" }))));
  }
  if (only("portal") && items.length === 1) {
    const windowed = items[0].props?.style === "window";
    parts.push(group([
      btn("portal-target", "Destination…", "Choose the board this portal leads to"),
      btn("portal-spot", items[0].props?.spot ? "Landing spot ✓" : "Landing spot…", "Choose where on that board you arrive"),
    ]));
    parts.push(group([
      btn("portal-style", "◎ Ring", "A round portal", "ring", { cls: windowed ? "" : "on" }),
      btn("portal-style", "▣ Window", "A see-through window showing the destination", "window", { cls: windowed ? "on" : "" }),
      ...(windowed ? [btn("portal-lens", "−", "Show more of the destination", "out"), btn("portal-lens", "+", "Show the destination closer", "in")] : []),
    ]));
    parts.push(group([btn("portal-go", "Enter →", "Go through the portal")]));
  }
  const offered = smartButtons(cardOffers(items));
  if (offered) parts.push(offered);
  if (items.length === 1 && ["note", "text", "math", "plot", "code", "shape"].includes(items[0].type)) {
    parts.push(group([btn("edit", "Edit", "Edit (Enter)")]));
  }
  // Arranging needs cards that can move; connectors follow their cards on their own.
  const movable = items.filter((o) => o.type !== "arrow" && !o.props?.locked);
  const common = [];
  if (movable.length > 1) {
    common.push(flyout("arrange", glyphBtn("pop", "arrange", "Align, distribute and tidy up"), ARRANGE_ACTIONS.map(([value, label]) => glyphBtn("arrange", value.startsWith("match") ? "match-size" : value, label, value))));
  }
  if (items.length > 1 || items.some((o) => o.props?.group)) {
    const groups = new Set(items.map((o) => o.props?.group ?? null));
    const oneGroup = groups.size === 1 && !groups.has(null);
    if (!oneGroup) common.push(glyphBtn("group", "group", shortcut("Group (Ctrl+G)")));
    if (items.some((o) => o.props?.group)) common.push(glyphBtn("ungroup", "ungroup", shortcut("Ungroup (Ctrl+Shift+G)")));
  }
  if (common.length) parts.push(group(common));
  const locked = items.every((o) => o.props?.locked);
  parts.push(
    group([
      iconBtn("lock", locked ? "lock" : "unlock", locked ? "Unlock" : "Lock in place", locked ? "on" : ""),
      iconBtn("front", "front", "Bring to front"),
      iconBtn("back", "back", "Send to back"),
      iconBtn("duplicate", "duplicate", shortcut("Duplicate (Ctrl+D)")),
      iconBtn("delete", "trash", "Delete (Del)", "danger"),
    ]),
  );
  return parts;
}

let toolbarKey = "";
let openPop = "";
const ARROW_WIDTHS = [1.5, 2, 4, 6];

export function updateSelectionUI() {
  for (const id of selectedNodes) if (!app.selection.has(id)) nodes.get(id)?.classList.remove("selected");
  for (const id of app.selection) {
    if (!selectedNodes.has(id) || !nodes.get(id)?.classList.contains("selected")) nodes.get(id)?.classList.add("selected");
  }
  selectedNodes = new Set(app.selection);
  const bounds = selectionBounds();
  if (!bounds || app.mode !== "select" || document.body.classList.contains("presenting")) {
    frame.hidden = true;
    toolbar.hidden = true;
    toolbarKey = "";
    return;
  }
  // The frame and toolbar live in screen space so handles stay crisp at any zoom.
  const left = bounds.x * view.zoom + view.x;
  const top = bounds.y * view.zoom + view.y;
  const width = (bounds.r - bounds.x) * view.zoom;
  const height = (bounds.b - bounds.y) * view.zoom;
  const items = [...app.selection].map(object).filter(Boolean);
  const locked = items.some((o) => o.props?.locked);
  const arrowsOnly = items.every((o) => o.type === "arrow");
  frame.hidden = false;
  frame.classList.toggle("no-handles", locked || arrowsOnly || items.every((o) => o.type === "comment"));
  frame.classList.toggle("tiny", Math.min(width, height) < 44);
  frame.style.left = `${left}px`;
  frame.style.top = `${top}px`;
  frame.style.width = `${width}px`;
  frame.style.height = `${height}px`;

  const key = JSON.stringify([cardOffers(items)?.map((offer) => offer[0]), ...items.map((o) => [o.id, o.type, o.props?.kind, o.props?.lang, o.props?.paper, o.props?.head, o.props?.dash, o.props?.locked, o.props?.route, o.props?.startHead, o.props?.endHead, o.props?.width, o.props?.fill, o.props?.stroke, o.props?.group])]);
  const changed = key !== toolbarKey;
  if (changed) {
    toolbar.replaceChildren(...toolbarContent(items));
    toolbarKey = key;
  }
  const fresh = toolbar.hidden || changed;
  toolbar.hidden = false;
  // A single note or shape has plus handles around it; the bar stays clear of them.
  const handles = items.length === 1 && ["note", "shape"].includes(items[0].type) && !locked;
  placeBar(toolbar, { left, top, width, height }, { fresh, skip: app.selection, gap: handles ? HANDLE_ROOM : 14 });
}

/** Outline cards that collaborators have selected, in their colour. */
function renderPeerSelections() {
  const owners = new Map();
  for (const peer of app.peers.values()) {
    for (const id of peer.sel ?? []) if (!owners.has(id)) owners.set(id, peer);
    if (peer.editing && !owners.has(peer.editing)) owners.set(peer.editing, peer);
  }
  const tags = [];
  for (const [id, node] of nodes) {
    const peer = owners.get(id);
    node.classList.toggle("peer-selected", Boolean(peer));
    if (!peer) continue;
    node.style.setProperty("--peer", peer.color);
    const obj = object(id);
    if (!obj) continue;
    // Name tags live in their own layer so cards that clip overflow can't hide them.
    tags.push(
      el("span", {
        class: "peer-tag",
        style: `${peerStyle(peer.color)}; transform: translate(${obj.x + obj.w}px, ${obj.y - 6}px)`,
        text: peer.editing === id ? `${peer.name} is typing…` : peer.name,
      }),
    );
  }
  peerTagLayer().replaceChildren(...tags);
}

let tagLayer = null;
function peerTagLayer() {
  if (!tagLayer) {
    tagLayer = el("div", { class: "peer-tags" });
    world.append(tagLayer);
  }
  return tagLayer;
}

// -------------------------------------------------------------------- editing

export function startEdit(id, { enter = false } = {}) {
  const node = nodes.get(id);
  const obj = object(id);
  if (!node || !obj) return;
  // The first double-click on a grouped card opens the group; the next one edits.
  if (enter && obj.props?.group && obj.props.group !== enteredGroup && groupClosure([id]).groups.size) {
    select([id], { exact: true });
    return;
  }
  select([id], { exact: true });
  if (refuseEdit()) return;
  const custom = cardTypes.get(obj.type);
  if (custom?.edit) {
    custom.edit(node, obj);
    return;
  }
  const target = node.querySelector("textarea") ?? node.querySelector("input");
  if (!target) return;
  if (target.tagName === "TEXTAREA") target.readOnly = false;
  node.classList.add("editing");
  node._memo = null;
  render(node, obj);
  target.focus();
  if (target.tagName === "TEXTAREA") target.setSelectionRange(target.value.length, target.value.length);
}

export function stopEdit() {
  if (!app.editing) return;
  const node = nodes.get(app.editing);
  node?.querySelector("textarea")?.blur();
  app.editing = null;
}

// ------------------------------------------------------------------ creation

// The plus handles reach further out under a finger.
const HANDLE_ROOM = globalThis.matchMedia?.("(pointer: coarse)").matches ? 56 : 34;
const WINDOW_SIZE = { w: 380, h: 250 };
const RING_SIZE = { w: 180, h: 180 };

const WRITE_HINT = globalThis.matchMedia?.("(pointer: coarse)").matches ? "Tap twice to write" : "Double-click to write";

const SEED_TEXT = {
  code: "// Press Run to try it\nconsole.log('hello');",
  math: "x = 2\ny = x^3 + 1",
  plot: "a = 1\nf(x) = sin(a x)\nx: -2pi..2pi",
};

export function createObjectAt(type, point, extra = {}) {
  // A window is a rectangular portal that shows where it leads.
  if (type === "window") return createObjectAt("portal", point, { ...WINDOW_SIZE, ...extra, props: { style: "window", ...extra.props } });
  const size = defaultSize(type);
  const props = {
    ...(type === "note" ? { color: "yellow" } : {}),
    ...(type === "code" ? { lang: extra.lang ?? "javascript" } : {}),
    ...(extra.props ?? {}),
  };
  const obj = addObject({
    type,
    x: Math.round(point.x - (extra.w ?? size.w) / 2),
    y: Math.round(point.y - (extra.h ?? size.h) / 2),
    text: extra.text ?? SEED_TEXT[type] ?? "",
    ...extra,
    props,
  });
  syncObjects([obj.id]);
  select([obj.id]);
  if (!["image", "comment", "frame", "arrow", "portal"].includes(type) && extra.edit !== false) startEdit(obj.id);
  if (type !== "arrow" && extra.edit !== false) reveal(obj);
  if (type === "portal" && !props.boardId) emit("portal:pick", obj.id);
  if (type === "frame" && !props.page) toast("Frame added — frames become presentation slides");
  return obj;
}

/** Objects fully inside a frame move with it. */
export function childrenOfFrame(frameObj) {
  return objectList()
    .filter(
      (o) =>
        o.id !== frameObj.id &&
        o.x >= frameObj.x &&
        o.y >= frameObj.y &&
        o.x + o.w <= frameObj.x + frameObj.w &&
        o.y + o.h <= frameObj.y + frameObj.h,
    )
    .map((o) => o.id);
}

export function moveSelection(dx, dy) {
  const ids = new Set([...app.selection].filter((id) => !object(id)?.props?.locked));
  for (const id of [...ids]) {
    const obj = object(id);
    if (obj?.type === "frame") for (const child of childrenOfFrame(obj)) ids.add(child);
  }
  beginGesture();
  updateObjects([...ids], (o) => ({ x: o.x + dx, y: o.y + dy }), { history: false });
  endGesture();
}

/** Card under a board point (topmost first), for arrow attachment. */
export function objectAt(point, exclude = new Set()) {
  // One pass, no sorting: the topmost match wins, later cards beating earlier ones at the same height.
  let best = null;
  for (const o of Object.values(state.board?.objects ?? {})) {
    if (exclude.has(o.id) || o.type === "arrow" || o.type === "frame") continue;
    if (point.x < o.x || point.x > o.x + o.w || point.y < o.y || point.y > o.y + o.h) continue;
    if (!best || (o.z ?? 0) >= (best.z ?? 0)) best = o;
  }
  return best;
}
