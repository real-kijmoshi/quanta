// Select it, and it works: Solve, Plot and Ask on whatever is selected.
//
// A formula in a card is worked out by the same engine the cards use. Handwriting
// is first read by the assistant (when one is connected), and then handed to that
// same engine, so the numbers on the board come from a calculator, not from a guess.
// What cannot be done on the spot goes to the assistant as a question.
import { app, el, emit, on, toast } from "./core.js";
import { api, object, objectList, state, strokeList, updateObject } from "./doc.js";
import { inkSelection } from "./ink.js";
import { createObjectAt, select, setCardOffers } from "./objects.js";
import { boxesTouch, paintStroke, strokeBounds } from "./stroke.js";
import { looksMathy, plotText, readable, solveText, suggest } from "./solve.js";
import { stripComment } from "./math.js";
import { connectTutor } from "./solution-view.js";
import { solutionOf } from "./solution.js";
import { reveal, viewportWorldRect } from "./view.js";

/** Cards whose text can be a formula. Code is code, even when it contains an equals sign. */
const TEXT_TYPES = new Set(["math", "plot", "text", "note"]);

/** What the assistant side can do. agent.js fills it in when the panel starts. */
let assistant = { ready: () => false, read: null, ask: null };
export function connectAssistant(hooks) {
  assistant = { ...assistant, ...hooks };
}

// What was last read or solved: the assistant is told this, so it need not read the picture again.
let lastWork = null;
/** What was worked out for what is selected right now; nothing once the selection has moved on. */
export const currentWork = () => (lastWork && lastWork.key === gather().key ? lastWork : null);

const union = (boxes) => boxes.filter(Boolean).reduce((a, b) => (a ? { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), r: Math.max(a.r, b.r), b: Math.max(a.b, b.b) } : { ...b }), null);
const cardBox = (o) => ({ x: o.x, y: o.y, r: o.x + o.w, b: o.y + o.h });

// ---------------------------------------------------------------- the selection

/** The formulas written in cards: one per line, without comments, ranges or prose. */
export function typedLines(card) {
  const text = String(card.text ?? "");
  const lines = [];
  for (const raw of text.split("\n")) {
    const { code } = stripComment(raw);
    if (!code || /^[xyt]\s*:/.test(code)) continue;
    if (card.type === "math" || card.type === "plot" || looksMathy(code)) lines.push(code.replace(/^[-*]\s+/, ""));
  }
  return lines;
}

/** Everything the person has selected, with a lasso or by clicking cards. */
export function gather() {
  const ink = inkSelection();
  // A lasso is what the person just did; clicked cards are what they did before it.
  const ids = [...new Set(ink ? ink.objectIds : app.selection)];
  const all = ids.map(object).filter(Boolean);
  // An answer this made is not part of the question, unless it is all that is selected.
  const asked = all.filter((o) => !o.props?.smart);
  const cards = asked.length || (ink?.strokeIds?.length ?? 0) ? asked : all;
  const strokeIds = (ink?.strokeIds ?? []).filter((id) => state.board?.strokes[id]);
  const images = cards.filter((o) => o.type === "image" && o.props?.src);
  // A card somebody wrote on is the paper for that writing, not another formula in the question.
  const marks = strokeIds.map((id) => strokeBounds(state.board.strokes[id]));
  const isPaper = (o) => marks.some((m) => (m.x + m.r) / 2 > o.x && (m.x + m.r) / 2 < o.x + o.w && (m.y + m.b) / 2 > o.y && (m.y + m.b) / 2 < o.y + o.h);
  const typed = cards.filter((o) => TEXT_TYPES.has(o.type) && !isPaper(o)).flatMap(typedLines);
  const bounds = union([ink?.bounds, ...cards.map(cardBox)]);
  const stamp = strokeIds.map((id) => `${id}@${state.board.strokes[id].updatedAt ?? 0}`).sort();
  return { cards, strokeIds, images, typed, bounds, key: [...cards.map((c) => c.id).sort(), ...strokeIds.sort()].join(",") || "none", stamp: [...stamp, ...cards.map((c) => `${c.id}@${c.updatedAt ?? 0}`)].join(",") };
}

/** Whether a selection holds something this can work on at all. */
export const canWork = (selection = gather()) => selection.typed.length > 0 || selection.strokeIds.length > 0 || selection.images.length > 0;

// ----------------------------------------------------------- reading handwriting

const SIDE = 1400;

/** A white picture of only the selected handwriting, for the assistant to read. */
export async function selectionPicture(selection, { side = SIDE, jpeg = false } = {}) {
  const strokes = selection.strokeIds.map((id) => state.board.strokes[id]).filter((s) => s && s.tool !== "highlighter");
  const boxes = strokes.map(strokeBounds);
  const loaded = await Promise.all(selection.images.slice(0, 4).map((card) => new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve({ card, image });
    image.onerror = () => resolve(null);
    image.src = card.props.src;
    setTimeout(() => resolve(null), 4000);
  })));
  const pictures = loaded.filter(Boolean);
  boxes.push(...pictures.map(({ card }) => cardBox(card)));
  const area = union(boxes);
  if (!area) return null;
  const pad = 24;
  const box = { x: area.x - pad, y: area.y - pad, r: area.r + pad, b: area.b + pad };
  const [w, h] = [box.r - box.x, box.b - box.y];
  const scale = Math.min(3, side / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const c = canvas.getContext("2d");
  c.fillStyle = "#fff";
  c.fillRect(0, 0, canvas.width, canvas.height);
  c.setTransform(scale, 0, 0, scale, -box.x * scale, -box.y * scale);
  for (const { card, image } of pictures) c.drawImage(image, card.x, card.y, card.w, card.h);
  for (const stroke of strokes) paintStroke(c, stroke, { minWidth: 1.4 / scale });
  if (jpeg) return canvas.toDataURL("image/jpeg", 0.8);
  const url = canvas.toDataURL("image/png");
  return url.length < 3_000_000 ? url : canvas.toDataURL("image/jpeg", 0.88);
}

// ------------------------------------------------- telling other assistants (MCP)

let shareTimer = 0;
let shared = "";

/**
 * Tell the server what is selected, so an assistant working beside the person over MCP
 * (get_selection) can see it, handwriting included. It stays in the server's memory for a while.
 */
async function shareSelection() {
  if (!state.board || state.serverless) return;
  const selection = gather();
  const stamp = `${state.board.id}|${selection.key}|${selection.stamp}`;
  if (stamp === shared) return;
  shared = stamp;
  const body = { boardId: state.board.id, objectIds: selection.cards.map((c) => c.id), strokes: selection.strokeIds.length };
  try {
    if (selection.strokeIds.length || selection.images.length) body.picture = await selectionPicture(selection, { side: 1100, jpeg: true });
    if (lastWork?.text && selection.key === lastWork.key) body.reading = lastWork.text;
    await api("/api/selection", { method: "POST", body });
  } catch {
    shared = ""; // this is a courtesy to other programs; the board works without it
  }
}

const scheduleShare = () => {
  clearTimeout(shareTimer);
  shareTimer = setTimeout(shareSelection, 700);
};

const readings = new Map(); // what was read from the same ink, so Solve then Plot reads it once

/** After a change of reader, the same ink is read again. */
export const forgetReadings = () => readings.clear();

async function read(selection) {
  const cached = readings.get(selection.stamp);
  if (cached) return cached;
  const picture = await selectionPicture(selection);
  if (!picture) return { lines: [], unsure: true };
  const result = await assistant.read(picture, selection);
  readings.set(selection.stamp, result);
  if (readings.size > 20) readings.delete(readings.keys().next().value);
  return result;
}

// ----------------------------------------------------------------- placing cards

function obstacles(except = new Set()) {
  return [...objectList().filter((o) => o.type !== "frame" && o.type !== "arrow" && o.type !== "comment" && !except.has(o.id)).map(cardBox), ...strokeList().map(strokeBounds)];
}

/** The nearest free spot for a card of this size, preferring the right of what was selected, then below. */
export function freeSpot(near, w, h, except = new Set()) {
  const taken = obstacles(except);
  const gap = 36;
  const clear = (x, y) => !taken.some((box) => boxesTouch({ x: x - 12, y: y - 12, r: x + w + 12, b: y + h + 12 }, box));
  const base = near ?? { x: 0, y: 0, r: 0, b: 0 };
  const beside = [base.r + gap, base.y];
  const below = [base.x, base.b + gap];
  // On a phone there is rarely room beside it.
  const seen = viewportWorldRect();
  const narrow = base.r - base.x + gap + w > seen.r - seen.x;
  const tries = [
    ...(narrow ? [below, beside] : [beside, below]),
    [base.x - w - gap, base.y],
    [base.x, base.y - h - gap],
  ];
  for (let ring = 0; ring < 6; ring += 1) {
    for (const [x, y] of tries) if (clear(x + ring * 0, y + ring * (h + gap))) return { x: Math.round(x), y: Math.round(y + ring * (h + gap)) };
    for (const [x, y] of tries) if (clear(x + ring * (w + gap), y)) return { x: Math.round(x + ring * (w + gap)), y: Math.round(y) };
  }
  return { x: Math.round(base.r + gap), y: Math.round(base.y) };
}

const rowsOf = (text) => text.split("\n").filter((line) => line.trim()).length;

/** Put the answer on the board, or refresh the card an earlier answer to the same selection made. */
function place(type, text, selection, extra = {}) {
  const same = objectList().find((o) => o.type === type && o.props?.smart?.key === selection.key);
  if (same) {
    updateObject(same.id, { text, ...(extra.h ? { h: Math.max(same.h, extra.h) } : {}), props: { ...same.props, smart: { ...same.props.smart, ...extra.smart } } });
    if (inkSelection()) select([]);
    else select([same.id]);
    show(same.id);
    return same;
  }
  const w = extra.w ?? (type === "plot" ? 420 : 380);
  const h = extra.h ?? (type === "plot" ? 300 : Math.min(720, rowsOf(text) * 32 + 40));
  const at = freeSpot(selection.bounds, w, h, new Set(selection.cards.map((c) => c.id)));
  const made = createObjectAt(type, { x: at.x + w / 2, y: at.y + h / 2 }, { x: at.x, y: at.y, w, h, text, edit: false, props: { smart: { key: selection.key, ...extra.smart } } });
  // Handwriting stays selected, so Solve and then Plot work on the same ink without two bars on top of each other.
  if (inkSelection()) select([]);
  show(made?.id);
  return made;
}

/** An answer nobody can see is no answer: slide it into sight, once its card and the bars have their final size. */
function show(id) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const card = object(id);
    if (card) reveal(card);
  }));
}

/** A card from an answer in the chat, next to what is selected, or in the middle of what is in view. */
export function putOnBoard(type, text) {
  if (!state.board) return null;
  const selection = gather();
  const area = viewportWorldRect();
  const centre = { x: (area.x + area.r) / 2, y: (area.y + area.b) / 2 };
  const near = selection.bounds ?? { x: centre.x - 40, y: centre.y - 40, r: centre.x, b: centre.y };
  const w = type === "plot" ? 420 : 380;
  const h = type === "plot" ? 300 : Math.min(720, rowsOf(text) * 32 + 40);
  const at = freeSpot(near, w, h, new Set(selection.cards.map((c) => c.id)));
  return createObjectAt(type, { x: at.x + w / 2, y: at.y + h / 2 }, { x: at.x, y: at.y, w, h, text, edit: false, props: { smart: { from: "chat" } } });
}

// ------------------------------------------------------------------- the actions

const oneLine = (text) => text.replace(/\s+/g, " ").trim();
let working = false;

function busy(on) {
  working = on;
  for (const button of document.querySelectorAll("[data-act='smart']")) {
    button.disabled = on;
    button.setAttribute("aria-busy", String(on));
  }
}

/** What was read, in a box to correct before anything is worked out. Null when cancelled, "again" to use the other reader. */
function confirmReading({ lines, note, alternative }) {
  return new Promise((resolve) => {
    const box = el("dialog", { class: "sheet-box narrow smart-confirm", "aria-label": "Check what was read" });
    const input = el("textarea", { class: "folder-input", rows: Math.min(8, Math.max(2, lines.length + 1)), spellcheck: "false", "aria-label": "What was written, one line each" });
    input.value = lines.map(readable).join("\n");
    let answer = null;
    const done = (value) => { answer = value; box.close(); };
    box.append(
      el("header", {}, [el("h2", { text: "Is this what you wrote?" })]),
      el("p", { class: "hint", text: note || "Handwriting can be read two ways. Fix anything that is wrong, then go on." }),
      input,
      alternative ? el("button", { class: "ghost-btn smart-confirm-other", type: "button", text: alternative.label, onclick: () => done("again") }) : null,
      el("div", { class: "smart-confirm-actions" }, [
        el("button", { class: "ghost-btn", type: "button", text: "Cancel", onclick: () => done(null) }),
        el("button", { class: "solid-btn", type: "button", text: "Use this", onclick: () => done(input.value.split("\n").map((line) => line.trim()).filter(Boolean)) }),
      ]),
    );
    box.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) done(input.value.split("\n").map((line) => line.trim()).filter(Boolean));
    });
    box.addEventListener("close", () => { box.remove(); resolve(answer?.length ? answer : null); });
    document.body.append(box);
    box.showModal();
    input.focus();
  });
}

const NEEDS_ASSISTANT = "Handwriting needs the assistant to read it. Connect one in the Assistant panel, or type the expression in a card.";

/**
 * Dots that were written and are not in what was read. A decimal point is the easiest mark to
 * miss and the worst one to lose: 3.45 becomes 345 and solves without complaint.
 */
export function lostDots(strokes, lines) {
  const boxes = strokes.filter((stroke) => stroke.tool !== "highlighter").map((stroke) => {
    const xs = stroke.points.map((p) => p[0]);
    const ys = stroke.points.map((p) => p[1]);
    return { size: Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) };
  });
  const large = Math.max(0, ...boxes.map((box) => box.size));
  const sizes = boxes.map((box) => box.size).filter((size) => size > large * 0.08).sort((a, b) => a - b);
  const typical = sizes[sizes.length >> 1] ?? 0;
  const dots = boxes.filter((box) => box.size < typical * 0.12).length;
  if (!dots) return 0;
  // Dots that belong to something else: a times dot, a division sign, i, j, ! and a colon.
  const text = lines.join("\n").replace(/\\cdot|·|⋅/g, ".").replace(/\\div|÷|:/g, "..").replace(/\\?(?:pi|xi|psi|phi|chi)(?![a-z])/gi, "");
  const read = (text.match(/[.,!ij]/g) ?? []).length;
  return Math.max(0, dots - read);
}

/** Better to ask than to solve the wrong problem: a doubtful reading is shown first, to be fixed. */
async function settle(reading, selection) {
  if (!reading.checked && reading.lines.length && lostDots(selection.strokeIds.map((id) => state.board.strokes[id]).filter(Boolean), reading.lines)) {
    reading = { ...reading, unsure: true, note: "You wrote a dot that is missing here. Is there a decimal point?" };
  }
  if (!reading.unsure || !reading.lines.length) return reading;
  toast(""); // the question takes over
  const checked = await confirmReading(reading);
  if (checked === null) throw new Error("Cancelled");
  if (checked === "again") return settle(await reading.alternative.run(), selection);
  return { ...reading, lines: checked, unsure: false, checked: true };
}

async function source(selection, action) {
  let handwriting = null;
  const wantsInk = selection.strokeIds.length > 0 || selection.images.length > 0;
  if (wantsInk && assistant.ready()) {
    toast("Reading your handwriting…", "", { hold: true });
    handwriting = await read(selection);
    if (!handwriting.lines.length && !selection.typed.length) throw new Error("I could not read that. Select just the expression, or write it a little bigger.");
    handwriting = await settle(handwriting, selection);
    readings.set(selection.stamp, handwriting);
  } else if (wantsInk && !selection.typed.length) {
    assistant.needSetup?.();
    throw new Error(NEEDS_ASSISTANT);
  }
  const lines = [...selection.typed, ...(handwriting?.lines ?? [])];
  return { text: lines.join("\n"), handwriting, action };
}

export async function runSmart(action) {
  if (working || !state.board) return;
  const selection = gather();
  if (!canWork(selection)) return toast("Select something you wrote, or a card with a formula.");
  if (action === "ask" || action === "explain" || action === "check") return askAbout(action, selection);
  busy(true);
  try {
    const { text, handwriting } = await source(selection, action);
    if (!text.trim()) throw new Error("There is nothing to work on in that selection.");
    let result = action === "plot" ? plotText(text) : solveText(text);
    // Two unknowns and one equation cannot be solved: that is a curve, so draw it.
    if (action === "solve" && result.ok && result.kind === "relation") {
      const drawn = plotText(text);
      if (drawn.ok) { action = "plot"; result = drawn; }
    }
    const said = handwriting ? `Read “${oneLine(handwriting.lines.map(readable).join(" ; "))}”. ` : "";
    if (!result.ok) {
      if (assistant.ask && assistant.ready()) {
        toast(`${said}${result.error} Asking the assistant…`);
        return askAbout(action === "plot" ? "plot" : "solve", selection, { read: text });
      }
      throw new Error(`${said}${result.error}`);
    }
    lastWork = { text, answers: result.answers ?? [], kind: result.kind, action, key: selection.key };
    if (action === "plot") {
      place("plot", result.text, selection, { smart: { from: "plot" }, ...(result.implicit ? { w: 360, h: 360 } : {}) });
      toast(`${said}Plotted${result.points ? ` · ${result.points} solution${result.points === 1 ? "" : "s"} marked` : ""}`);
    } else {
      const body = result.lines.join("\n");
      // A solution card shows the problem, the answer and two buttons, so it needs room for them.
      place("math", body, selection, { smart: { from: "solve", read: Boolean(handwriting) }, ...(solutionOf(body) ? { w: 340, h: 184 } : {}) });
      toast(`${said}${result.answers.join(", ") || "Done"}`);
    }
    emit("smart:done", { action, text });
  } catch (error) {
    if (error.message === "Cancelled") toast("Cancelled");
    else toast(error.message, "bad");
  } finally {
    busy(false);
  }
}

const PROMPTS = {
  solve: "Solve this fully, step by step, and explain each step. Use the working I already have on the board if there is any.",
  plot: "Plot this on the board.",
  explain: "Explain how to get this answer, step by step, in simple words. Do not skip a step.",
  check: "Check my work line by line. Tell me where the first mistake is, if there is one. Do not give the answer.",
  ask: "",
};

/** Hand the selection to the assistant, with the question in the box. */
async function askAbout(action, selection, { read: reading } = {}) {
  if (!assistant.ask) return toast("The assistant is not available here.", "bad");
  const work = reading ?? (selection.typed.join("\n") || lastWork?.text || "");
  lastWork = { ...(lastWork ?? {}), text: work, action, key: selection.key };
  await assistant.ask({ prompt: PROMPTS[action] ?? "", send: Boolean(PROMPTS[action]), mode: action === "plot" ? "do" : "teach", work });
}

// ------------------------------------------------------------------------ the UI

/** What to offer on a selected card: null when it holds nothing to work on. */
export function cardOffer(items) {
  if (!items.length || !items.every((o) => TEXT_TYPES.has(o.type))) return null;
  const lines = items.flatMap(typedLines);
  if (!lines.length) return null;
  const what = suggest(lines.join("\n"));
  const offer = [];
  if (what.solve && !(items.length === 1 && items[0].type === "math" && items[0].props?.smart?.from === "solve")) offer.push(["solve", "Solve", "Work out the answer, step by step on a new card"]);
  if (what.plot && items.every((o) => o.type !== "plot" || o.props?.smart?.from !== "plot")) offer.push(["plot", "Plot", "Graph it"]);
  if (items.length === 1 && items[0].props?.smart?.from === "solve" && assistant.ask && assistant.ready()) offer.push(["explain", "Explain", "Ask the assistant to explain these steps"]);
  return offer.length ? offer : null;
}

export function mountSmart() {
  setCardOffers(cardOffer);
  connectTutor({
    ready: () => Boolean(assistant.ask && assistant.ready()),
    ask: (prompt, work) => assistant.ask({ prompt, send: true, mode: "teach", work }),
  });
  document.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-act='smart']");
    if (!button) return;
    event.stopPropagation();
    runSmart(button.dataset.value);
  }, true);
  on("smart:run", (action) => runSmart(action));
  // New handwriting makes the cached reading stale on its own: the stamp changes with the strokes.
  on("board:opened", () => {
    readings.clear();
    lastWork = null;
  });
  on("ink:selection", (count) => { if (!count) lastWork = null; });
  for (const event of ["selection", "ink:selection", "board:opened"]) on(event, scheduleShare);
}
