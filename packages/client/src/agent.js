// The assistant panel plus the window.Quanta console API.
import { $, app, copyText, el, emit, identity, on, prefs, setPrefs, toast } from "./core.js";
import { account } from "./account.js";
import { PROVIDERS, saveKey } from "./assistants.js";
import { addObject, adoptStep, health, object, objectList, state, strokeList, undoStep, updateObject, removeObjects, undo, redo } from "./doc.js";
import { createObjectAt, select, selectionBounds } from "./objects.js";
import { inkSelection } from "./ink.js";
import { evaluateCard, formatNumber } from "./math.js";
import { buildPlot, renderPlot } from "./plot.js";
import { parseReading } from "./solve.js";
import { connectAssistant, currentWork, putOnBoard } from "./smart.js";
import { openPanel } from "./ui.js";
import { renderRich } from "./rich.js";
import { boxesTouch } from "./stroke.js";
import { boardPicture } from "./picture.js";
import { runCodeObject } from "./run.js";
import { centerOn, fitBoard, fitRect, glideTo, shellRect, usableRect, view, viewportWorldRect } from "./view.js";

let messages = []; // { role, content, did }, kept per board on this device
let busy = false;
let requestController;
let selectedProvider = prefs("aiProvider", "");
let mode = prefs("aiMode", "teach");
const modelChoices = prefs("aiModels", {});

const SUGGESTIONS = {
  teach: [
    ["Give me a hint", "Give me a hint for the next step, without the answer."],
    ["Check my work", "Check my work line by line. Tell me where the first mistake is, if there is one."],
    ["Explain this", "Explain this in simple words, with one small example."],
    ["Show a graph", "Draw a graph that helps me see this."],
    ["Practice problem", "Give me one practice problem like this, without the answer. Wait for my attempt before giving feedback."],
  ],
  do: [
    ["Summarise the board", "Summarise this board in a note."],
    ["Plot it", "Plot the functions on this board in a plot card."],
    ["Solve it step by step", "Solve this step by step and put the steps on the board."],
    ["Tidy up", "Arrange the cards on this board neatly, without changing what they say."],
    ["Fix mistakes", "Find mistakes on this board and fix them. Tell me what you changed."],
  ],
};

export async function mountAgent() {
  const info = await health();
  if (info) {
    app.runtimes = { javascript: true, ...info.runtimes };
    app.ai = info.ai ?? { available: false };
    emit("health", info);
    emit("runtimes", app.runtimes);
  }
  renderProviderChoices();
  $("#aiSettings").open = !currentProvider()?.available;
  $("#aiProvider").addEventListener("change", () => {
    selectedProvider = $("#aiProvider").value;
    setPrefs("aiProvider", selectedProvider);
    renderModelChoices();
  });
  $("#aiModel").addEventListener("change", () => {
    modelChoices[selectedProvider] = $("#aiModel").value.trim();
    setPrefs("aiModels", modelChoices);
    renderAiState();
  });
  $("#aiRefresh").addEventListener("click", refreshConnections);
  document.addEventListener("quanta:assistants-changed", refreshConnections);

  $("#aiSend").addEventListener("click", () => send());
  $("#aiInput").addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!busy) send();
    }
  });
  $("#aiSuggest").addEventListener("click", (event) => {
    const button = event.target.closest("[data-prompt]");
    if (!button || busy) return;
    const input = $("#aiInput");
    input.value = [input.value.trim(), button.dataset.prompt].filter(Boolean).join("\n\n");
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
  for (const button of document.querySelectorAll("#aiPanel [data-mode]")) {
    button.addEventListener("click", () => {
      mode = button.dataset.mode;
      setPrefs("aiMode", mode);
      renderMode();
    });
  }
  $("#aiClear").addEventListener("click", () => {
    requestController?.abort();
    messages = [];
    remember();
    renderChat();
  });
  on("panel:open", (id) => {
    if (id !== "aiPanel") return;
    renderScope();
    $("#aiInput").focus();
  });
  for (const event of ["selection", "ink:selection"]) on(event, renderScope);
  on("katex:ready", () => {
    for (const node of document.querySelectorAll("#aiChat .ai-text")) renderAnswer(node, node.source ?? "");
  });

  exposeConsoleApi();
  renderMode();
  connectAssistant({
    ready: () => Boolean(currentProvider()?.available),
    read: readHandwriting,
    ask: askFromBoard,
    needSetup: () => {
      openPanel("aiPanel");
      $("#aiSettings").open = true;
    },
  });
  on("board:opened", openChat);
  if (state.board) openChat();
}

// ------------------------------------------------------------- connection

function currentProvider() { return app.ai.providers?.find((p) => p.id === selectedProvider); }

function renderProviderChoices() {
  const providers = app.ai.providers ?? [];
  if (!providers.some((p) => p.id === selectedProvider)) selectedProvider = app.ai.provider ?? providers[0]?.id ?? "";
  // Somebody who never chose, and can use nothing yet, starts where pasting a key is enough.
  if (!app.ai.available && !prefs("aiProvider") && providers.some((p) => p.id === "anthropic")) selectedProvider = "anthropic";
  $("#aiProvider").replaceChildren(...providers.map((p) => el("option", { value: p.id, text: `${p.name}${p.available ? "" : " · setup needed"}` })));
  $("#aiProvider").value = selectedProvider;
  renderModelChoices();
}

const onThisComputer = () => /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(location.hostname);

function renderKey() {
  const provider = currentProvider();
  const meta = PROVIDERS[provider?.id];
  const box = $("#aiKey");
  box.hidden = !meta || !(account.enabled || onThisComputer()) || (provider.available && !provider.own);
  if (box.hidden) return;
  const input = el("input", { type: "password", autocomplete: "off", spellcheck: "false", maxlength: 400, placeholder: provider.own ? "Connected · paste a new key to replace it" : meta.placeholder, "aria-label": `${meta.name} API key` });
  const button = el("button", { class: "ghost-btn small", type: "submit", text: provider.own ? "Replace" : "Connect" });
  const form = el("form", {}, [input, button]);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!input.value.trim()) return;
    button.disabled = true;
    button.textContent = "Checking…";
    try {
      await saveKey(provider.id, input.value);
      setPrefs("aiProvider", (selectedProvider = provider.id));
      await refreshConnections();
      $("#aiSettings").open = false;
      toast(`${meta.name} connected`);
      $("#aiInput").focus();
    } catch (error) {
      toast(error.message, "bad");
      button.disabled = false;
      button.textContent = "Connect";
    }
  });
  const remove = provider.own ? el("button", { class: "mini danger", type: "button", text: "Disconnect", onclick: async () => {
    try { await saveKey(provider.id, null); await refreshConnections(); } catch (error) { toast(error.message, "bad"); }
  } }) : null;
  box.replaceChildren(form, el("p", {}, [`${meta.note} It is stored encrypted${account.enabled ? " on the server" : " on this computer"}. `, el("a", { href: meta.url, target: "_blank", rel: "noopener noreferrer", text: "Get a key" })]), ...(remove ? [remove] : []));
}

function renderModelChoices() {
  const provider = currentProvider();
  const terminal = ["codex", "claude-code"].includes(provider?.id);
  $("#aiModel").value = modelChoices[selectedProvider] ?? provider?.model ?? "";
  $("#aiModel").placeholder = terminal ? "Default from your CLI login" : "Enter or choose a model ID";
  $("#aiModels").replaceChildren(...(provider?.models ?? []).map((m) => el("option", { value: m.id, text: m.name })));
  $("#aiModelHint").textContent = terminal ? "Uses your terminal login. Optional model override." : provider?.discoveryError ?? ((provider?.models?.length ?? 0) ? `${provider.models.length} models · clear the field to see them all` : "Enter the ID of a model that can use tools.");
  renderKey();
  renderAiState();
}

async function refreshConnections() {
  const button = $("#aiRefresh");
  button.disabled = true;
  button.textContent = "Checking…";
  try {
    const response = await fetch("/api/ai/providers?refresh=1");
    if (!response.ok) throw new Error("Could not check the connections");
    app.ai = await response.json();
    renderProviderChoices();
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; button.textContent = "Check again"; }
}

function renderAiState() {
  const node = $("#aiState");
  const provider = currentProvider();
  const available = Boolean(provider?.available);
  const model = provider?.models?.find((m) => m.id === $("#aiModel").value)?.name ?? $("#aiModel").value;
  node.className = `ai-state ${available ? "on" : "off"}`;
  node.replaceChildren(
    el("span", { class: "dot" }),
    el("span", { text: available ? [provider.name, model].filter(Boolean).join(" · ") : !$("#aiKey").hidden ? "Not connected yet" : provider?.hint ?? "Start the Quanta server to connect an assistant." }),
  );
  $("#aiInput").disabled = !available;
  $("#aiSend").disabled = !available && !busy;
  for (const button of $("#aiSuggest").children) button.disabled = !available;
  if (!messages.length && !busy) renderChat();
}

// ------------------------------------------------------------------- chat

const CHATS = 12; // boards to keep a chat for, so that this never fills the browser's storage

function remember() {
  const id = state.board?.id;
  if (!id) return;
  const chats = prefs("aiChats", []).filter((chat) => chat.id !== id);
  let letters = 0;
  const recent = messages.slice(-60).reverse().filter((message) => (letters += message.content.length) < 40_000).reverse();
  if (recent.length) chats.unshift({ id, messages: recent });
  setPrefs("aiChats", chats.slice(0, CHATS));
  $("#aiClear").hidden = !messages.length;
}

function openChat() {
  requestController?.abort();
  messages = prefs("aiChats", []).find((chat) => chat.id === state.board?.id)?.messages ?? [];
  renderChat();
  renderScope();
}

function renderChat() {
  $("#aiClear").hidden = !messages.length;
  $("#aiChat").replaceChildren();
  if (!messages.length) return $("#aiChat").append(welcome());
  for (const message of messages) {
    if (message.role === "user") userBubble(message.content);
    else {
      const reply = replyBubble();
      reply.text(message.content);
      for (const label of message.did ?? []) reply.did(label);
      reply.finish(message.content);
    }
  }
  scrollDown();
}

function welcome() {
  if (currentProvider()?.available) {
    return el("div", { class: "ai-setup" }, [
      el("p", {}, [el("strong", { text: mode === "teach" ? "Stuck on something? " : "What should be on the board? " }), mode === "teach" ? "Select your work, handwriting too, and ask. Get hints in chat without changing your board." : "The assistant makes the change right away. You can undo a whole answer in one click."]),
    ]);
  }
  return el("div", { class: "ai-setup" }, [
    el("p", {}, [el("strong", { text: "Connect a tutor. " }), "It reads this board, checks your work and gives hints."]),
    el("p", { text: "Choose a provider above and paste an API key. The provider charges you for what you use, usually a few cents per question." }),
    onThisComputer() ? el("p", { text: "Without paying per question: install Ollama, which runs a model on this computer, or sign in to Claude Code or Codex here with a subscription you already have. Then press “Check again”." }) : null,
  ]);
}

// On a phone held sideways the panel scrolls instead of the chat.
const scrollDown = () => { for (const box of [$("#aiChat"), $("#aiPanel")]) box.scrollTop = box.scrollHeight; };

function userBubble(text) {
  $("#aiChat").append(el("div", { class: "ai-msg user" }, [el("p", { text })]));
}

/** Models also write formulas as \( … \) and \[ … \]. */
const rich = (text) => renderRich(text.replace(/\\\[([\s\S]+?)\\\]/g, (_, tex) => `$$${tex.trim()}$$`).replace(/\\\((.+?)\\\)/g, (_, tex) => `$${tex.trim()}$`));

// A fenced block marked plot is drawn, and one marked math is calculated, right in the answer.
// Either can be put on the board with one click. The numbers come from the same engine as the
// cards, so a student sees a calculator's result next to what the model says.
const LIVE = /```(plot|math)[ \t]*\n([\s\S]*?)```/g;
const liveCache = new Map();

function liveBlock(kind, code) {
  const key = `${kind}\n${code}`;
  if (liveCache.has(key)) return liveCache.get(key);
  const add = el("button", { class: "mini", type: "button", text: "Add to board", title: kind === "plot" ? "Put this graph on the board as a plot card" : "Put this on the board as a math card", onclick: () => {
    const card = putOnBoard(kind, code);
    if (card) toast(kind === "plot" ? "Graph added to the board" : "Calculation added to the board");
  } });
  let content;
  if (kind === "plot") {
    const model = buildPlot(code);
    const drawn = renderPlot(model, 340, 210);
    content = drawn.errors.length && !model.curves.length
      ? el("pre", { text: code })
      : el("div", { class: "ai-plot", html: drawn.svg, role: "img", "aria-label": `Graph of ${model.curves.map((c) => c.label).filter(Boolean).join(", ") || "the function"}` });
  } else {
    const rows = evaluateCard(code).filter((line) => line.kind !== "blank");
    content = el("div", { class: "ai-calc", role: "group", "aria-label": "Calculated" }, rows.map((line) => {
      if (line.kind === "comment") return el("div", { class: "ai-calc-row note", text: line.comment });
      if (line.kind === "error") return el("div", { class: "ai-calc-row bad", title: line.error }, [el("code", { text: line.text.trim() }), el("span", { text: line.error })]);
      if (line.kind === "function") return el("div", { class: "ai-calc-row" }, [el("code", { text: line.text.trim() })]);
      return el("div", { class: "ai-calc-row" }, [el("code", { text: line.text.trim() }), el("strong", { text: `= ${formatNumber(line.value)}` })]);
    }));
  }
  const node = el("figure", { class: `ai-live ${kind}` }, [content, el("figcaption", {}, [el("span", { text: kind === "plot" ? "Graph" : "Calculated" }), add])]);
  liveCache.set(key, node);
  if (liveCache.size > 60) liveCache.delete(liveCache.keys().next().value);
  return node;
}

function renderAnswer(body, source) {
  const parts = [];
  let last = 0;
  for (const match of source.matchAll(LIVE)) {
    parts.push({ text: source.slice(last, match.index) }, { kind: match[1], code: match[2].trim() });
    last = match.index + match[0].length;
  }
  parts.push({ text: source.slice(last) });
  body.replaceChildren(...parts.flatMap((part) => {
    if (part.kind) return part.code ? [liveBlock(part.kind, part.code)] : [];
    if (!part.text.trim()) return [];
    return [el("div", { class: "ai-prose", html: rich(part.text) })];
  }));
}

function replyBubble(join = null) {
  const body = el("div", { class: "ai-text" });
  const wait = el("p", { class: "ai-wait", text: "…" });
  const done = el("div", { class: "ai-done" });
  const acts = el("div", { class: "ai-acts" });
  const node = el("div", { class: "ai-msg assistant" }, [body, wait, done, acts]);
  $("#aiChat").append(node);
  let frame = 0;
  const draw = () => {
    frame = 0;
    renderAnswer(body, body.source ?? "");
    scrollDown();
  };
  const act = (text, title, run) => el("button", { class: "mini", type: "button", text, title, onclick: run });
  return {
    node,
    wait: (text) => { wait.textContent = text; wait.hidden = !text; scrollDown(); },
    text: (text) => { body.source = text; wait.hidden = true; frame ||= requestAnimationFrame(draw); },
    did: (label, bad = false) => { done.append(el("span", { class: `ai-tool${bad ? " bad" : ""}`, text: label })); scrollDown(); },
    note: (text) => acts.before(el("p", { class: "ai-note", text })),
    finish(answer, { added = [], changed = false } = {}) {
      wait.hidden = true;
      if (frame) { cancelAnimationFrame(frame); draw(); }
      acts.replaceChildren(
        ...[
          changed ? act("Undo changes", "Take back everything this answer changed", (event) => { if (undoStep(join)) event.target.remove(); else toast("These changes were already undone"); }) : null,
          added.length ? act("Show on board", "Go to the new cards", () => showCards(added)) : null,
          answer ? act("Copy", "Copy this answer", async () => toast((await copyText(answer)) ? "Copied" : "Copy failed")) : null,
          answer && !added.length ? act("Add as note", "Put this answer on the board", () => addAsNote(answer)) : null,
        ].filter(Boolean),
      );
      scrollDown();
    },
    fail(text, retry) {
      wait.hidden = true;
      acts.before(el("p", { class: "ai-error", role: "alert", text }));
      if (retry) acts.prepend(act("Try again", "Ask the same question again", retry));
      scrollDown();
    },
  };
}

function addAsNote(text) {
  const area = viewportWorldRect();
  const w = text.length > 400 ? 420 : 320;
  const lines = text.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil((line.length * 7.4) / (w - 32))), 0);
  const note = createObjectAt("note", { x: area.x + (area.r - area.x) / 2, y: area.y + (area.b - area.y) / 3 }, { text, w, h: Math.min(900, lines * 22 + 60), edit: false });
  if (note) select([note.id]);
}

// -------------------------------------------------------- what it looks at

const union = (boxes) => boxes.filter(Boolean).reduce((a, b) => (a ? { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), r: Math.max(a.r, b.r), b: Math.max(a.b, b.b) } : b), null);
const asRect = (box) => box && { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.r - box.x), h: Math.round(box.b - box.y) };

function looking() {
  const ink = inkSelection();
  const ids = [...new Set([...app.selection, ...(ink?.objectIds ?? [])])].filter(object);
  return { ids, strokes: ink?.strokeIds?.length ?? 0, focus: union([app.selection.size ? selectionBounds() : null, ink?.bounds]) };
}

/** What math cards show next to each line; only the browser works that out. */
function mathResults(ids) {
  const results = {};
  const wanted = new Set(ids);
  const cards = objectList().filter((o) => o.type === "math").sort((a, b) => wanted.has(b.id) - wanted.has(a.id)).slice(0, 100);
  for (const card of cards) {
    const lines = evaluateCard(card.text).flatMap((line) => {
      if (line.kind === "error") return [`${line.text ?? ""} → error: ${line.error}`];
      if (line.value === undefined) return [];
      return [`${line.text ?? line.name ?? ""} → ${formatNumber(line.value)}`];
    });
    if (lines.length) results[card.id] = lines.join("\n");
  }
  return results;
}

async function look() {
  const { ids, focus } = looking();
  const area = viewportWorldRect();
  let picture = null;
  // With some room around a selection: people write next to what they select.
  const around = focus && { x: focus.x - 160, y: focus.y - 160, r: focus.r + 160, b: focus.b + 160 };
  try { picture = await boardPicture(around ?? area); } catch { /* the text of the board is still there */ }
  const work = currentWork();
  // What was read from the handwriting and worked out by the calculator, so the answer builds on it.
  const reading = work?.text ? { text: work.text.slice(0, 2000), answers: (work.answers ?? []).slice(0, 12) } : undefined;
  return { teach: mode === "teach", selection: ids, focus: asRect(focus), view: asRect(area), results: mathResults(ids), reading, picture };
}

function renderScope() {
  const { ids, strokes } = looking();
  const parts = [ids.length ? `${ids.length} card${ids.length === 1 ? "" : "s"}` : "", strokes ? "your handwriting" : ""].filter(Boolean);
  $("#aiScope").textContent = parts.length ? `About what you selected: ${parts.join(" and ")}.` : strokeList().length ? "Tip: select your work first, handwriting too, to ask about just that." : "";
}

function renderMode() {
  for (const button of document.querySelectorAll("#aiPanel [data-mode]")) button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
  $("#aiSuggest").replaceChildren(...SUGGESTIONS[mode].map(([label, prompt]) => el("button", { type: "button", text: label, title: prompt, dataset: { prompt } })));
  $("#aiInput").placeholder = mode === "teach" ? "Ask about your work…" : "Tell the assistant what to add or change…";
  renderAiState();
}

// ---------------------------------------------------------------- answers

const NAMES = { note: "note", text: "text", code: "code card", math: "math card", plot: "plot", shape: "shape", frame: "frame", kanban: "kanban board", table: "table" };

/** What a tool call did, in words for the person. Reading the board is not worth a line. */
function toolLabel({ name, input = {} }) {
  const type = NAMES[input?.type] ?? "card";
  const labels = {
    add_object: `Added a ${type}`,
    add_cards: `Added ${input?.cards?.length ?? "several"} cards`,
    update_object: input?.text === undefined && input?.color === undefined ? "Moved a card" : "Changed a card",
    update_objects: `Changed ${input?.updates?.length ?? "several"} cards`,
    arrange_cards: `Arranged ${input?.objectIds?.length ?? "several"} cards`,
    delete_object: "Deleted a card",
    connect_cards: "Connected two cards",
    set_color: "Changed a colour",
  };
  return labels[name] ?? null;
}

function showCards(ids) {
  const cards = ids.map(object).filter(Boolean);
  const box = union(cards.map((o) => ({ x: o.x, y: o.y, r: o.x + o.w, b: o.y + o.h })));
  if (!box) return;
  const area = visibleArea();
  const fits = (box.r - box.x) * view.zoom < area.r - area.x && (box.b - box.y) * view.zoom < area.b - area.y;
  // The panel covers part of the board; aim for the middle of what is left.
  const shift = (usableRect().cx - (area.x + area.r) / 2) / view.zoom;
  if (fits) glideTo({ zoom: view.zoom, centre: { x: (box.x + box.r) / 2 + shift, y: (box.y + box.b) / 2 } }, 260);
  else fitRect(box, 120, view.zoom, { animate: true });
}

/** The part of the board area, in screen pixels, that bars and this panel leave free. */
function visibleArea() {
  const area = usableRect();
  const left = $("#aiPanel").getBoundingClientRect().left - shellRect().left;
  const covered = !$("#aiPanel").hidden && left > area.left + 200 && left < area.right;
  return { x: area.left, y: area.top, r: covered ? left - 12 : area.right, b: area.bottom };
}

function inSight(ids) {
  const area = visibleArea();
  return ids.map(object).filter(Boolean).every((o) => boxesTouch(
    { x: o.x * view.zoom + view.x, y: o.y * view.zoom + view.y, r: (o.x + o.w) * view.zoom + view.x, b: (o.y + o.h) * view.zoom + view.y },
    { x: area.x + 40, y: area.y + 40, r: area.r - 40, b: area.b - 40 },
  ));
}

async function send() {
  if (busy) { requestController?.abort(); return; }
  if (!currentProvider()?.available || !state.board) return;
  const input = $("#aiInput");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  if (!messages.length) $("#aiChat").replaceChildren();
  messages.push({ role: "user", content: text });
  userBubble(text);
  remember();
  await ask();
}

async function ask() {
  const requestBoard = state.board.id;
  const chat = messages;
  const join = `ai:${Date.now()}:${Math.random()}`;
  const reply = replyBubble(join);
  const here = { x: view.x, y: view.y, zoom: view.zoom };
  const did = [];
  const added = [];
  let changed = false;
  let answer = "";
  let failure = null;
  busy = true;
  for (const button of document.querySelectorAll("#aiPanel [data-mode]")) button.disabled = busy;
  const controller = (requestController = new AbortController());
  $("#aiSend").textContent = "■";
  $("#aiSend").title = "Stop reply";
  $("#aiSend").setAttribute("aria-label", "Stop reply");
  $("#aiProvider").disabled = $("#aiModel").disabled = true;
  reply.wait("Looking at the board…");

  const take = (payload) => {
    if (payload.type === "text") {
      answer += payload.text;
      // The server puts a mark after "<" in card text; a model may quote it.
      reply.text(answer.replaceAll("<\u200b", "<").trim());
    } else if (payload.type === "tool") {
      const label = toolLabel(payload);
      const bad = Boolean(payload.output?.error);
      // A refused step is something the model corrects by itself; it is no news for the person.
      if (label && !bad) { did.push(label); reply.did(label); }
      if (payload.changes && state.board?.id === requestBoard) {
        adoptStep(payload.changes, join);
        changed = true;
        for (const [id, change] of Object.entries(payload.changes)) if (!change.before) added.push(id);
      }
    } else if (payload.type === "status") {
      if (!answer) reply.wait(payload.text);
    } else if (payload.type === "note") reply.note(payload.text);
    else if (payload.type === "error") failure = payload.error;
  };

  try {
    const body = { boardId: requestBoard, messages: chat.slice(-100).map(({ role, content }) => ({ role, content: content.slice(0, 40_000) })), provider: selectedProvider, model: $("#aiModel").value.trim(), look: await look() };
    const response = await fetch("/api/ai", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: controller.signal });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}));
      throw new Error(detail.error ?? `The server answered ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let payload;
        try { payload = JSON.parse(line); } catch { continue; }
        take(payload);
      }
    }
  } catch (error) {
    failure = error.name === "AbortError" ? "Stopped." : error instanceof TypeError ? "Lost the connection to Quanta. Check that it is still running, then try again." : error.message;
  } finally {
    busy = false;
    for (const button of document.querySelectorAll("#aiPanel [data-mode]")) button.disabled = false;
    if (requestController === controller) requestController = null;
    $("#aiSend").textContent = "↑";
    $("#aiSend").title = "Send (Enter)";
    $("#aiSend").setAttribute("aria-label", "Send message");
    $("#aiProvider").disabled = $("#aiModel").disabled = false;
    // Another board was opened, or this chat was cleared: the answer has no place any more.
    const current = chat === messages && state.board?.id === requestBoard;
    answer = answer.trim();
    if (current) {
      if (answer || did.length) {
        chat.push({ role: "assistant", content: answer || `(${did.join(", ")})`, did });
        remember();
      }
      if (!answer && !did.length && !failure) failure = "No answer came back. Try again, or choose another model.";
      reply.finish(answer, { added, changed });
      if (failure) reply.fail(failure, () => {
        if (busy) return;
        // The same question once more. Half an answer goes; what it did on the board stays listed.
        if (!changed) {
          if (chat.at(-1)?.role === "assistant") chat.pop();
          reply.node.remove();
        }
        ask();
      });
      const still = here.x === view.x && here.y === view.y && here.zoom === view.zoom;
      if (added.length && still && !inSight(added)) showCards(added);
    }
    renderAiState();
  }
}

// ------------------------------------------------------- reading, and asking from the board

/** The assistant reads handwriting from a picture, as lines of plain maths. Nothing is changed. */
async function readHandwriting(picture) {
  const provider = currentProvider();
  if (!provider?.available || !state.board) throw new Error("Connect an assistant first");
  const body = { boardId: state.board.id, messages: [{ role: "user", content: "Read the handwriting in the picture." }], provider: selectedProvider, model: $("#aiModel").value.trim(), look: { read: true, picture } };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  let text = "";
  try {
    const response = await fetch("/api/ai", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: controller.signal });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? `The server answered ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const rows = buffer.split("\n");
      buffer = rows.pop() ?? "";
      for (const row of rows) {
        let payload;
        try { payload = JSON.parse(row); } catch { continue; }
        if (payload.type === "text") text += payload.text;
        else if (payload.type === "error") throw new Error(payload.error);
      }
    }
  } catch (error) {
    throw new Error(error.name === "AbortError" ? "Reading took too long. Try again with less selected." : error.message);
  } finally {
    clearTimeout(timer);
  }
  return parseReading(text);
}

/** Open the panel with a question about the selection, and send it when it is ready to go. */
async function askFromBoard({ prompt = "", send: sendNow = false, mode: wanted } = {}) {
  openPanel("aiPanel");
  if (!currentProvider()?.available) {
    $("#aiSettings").open = true;
    return toast("Connect an assistant first", "bad");
  }
  if (busy) return;
  if (wanted && wanted !== mode) {
    mode = wanted;
    setPrefs("aiMode", mode);
    renderMode();
  }
  const input = $("#aiInput");
  if (prompt) input.value = prompt;
  input.focus();
  if (sendNow && prompt) await send();
}

// ----------------------------------------------------- browser-agent surface

function boardSnapshot() {
  return {
    id: state.board?.id,
    name: state.board?.name,
    rev: state.board?.rev,
    selection: [...app.selection],
    strokes: Object.keys(state.board?.strokes ?? {}).length,
    zoom: Number(view.zoom.toFixed(2)),
    you: identity().name,
    objects: objectList().map(({ id, type, x, y, w, h, text, props }) => ({
      id,
      type,
      x,
      y,
      w,
      h,
      text,
      lang: props?.lang,
      output: props?.output?.text,
    })),
  };
}

const actions = {
  get_board() {
    return boardSnapshot();
  },
  add_card({ type = "note", text = "", x, y, w, h, lang, color } = {}) {
    if (!state.board) throw new Error("No board is open");
    const cards = objectList().filter((o) => o.type !== "frame");
    const position = { x: x ?? (cards.length ? Math.max(...cards.map((o) => o.x + o.w)) + 60 : 120), y: y ?? (cards.length ? Math.min(...cards.map((o) => o.y)) : 120) };
    const obj = createObjectAt(type, position, { ...position, text, ...(w === undefined ? {} : { w }), ...(h === undefined ? {} : { h }), lang, props: color ? { color } : {}, edit: false });
    return { id: obj.id, type: obj.type, x: obj.x, y: obj.y };
  },
  async run_card({ id } = {}) {
    const target = object(id);
    if (!target || target.type !== "code") throw new Error("Specify a code card ID");
    const output = await runCodeObject(target.id);
    return { id: target.id, ...output };
  },
  focus({ id } = {}) {
    const target = object(id);
    if (!target) throw new Error(`No object ${id}`);
    centerOn(target.x + target.w / 2, target.y + target.h / 2);
    select([id]);
    return { focused: id };
  },
  fit() {
    fitBoard();
    return { zoom: view.zoom };
  },
  update_card({ id, ...patch }) {
    if (!object(id)) throw new Error(`No object ${id}`);
    return updateObject(id, patch);
  },
  delete_card({ id }) {
    if (!object(id)) throw new Error(`No object ${id}`);
    removeObjects([id]);
    select([...app.selection].filter((selected) => selected !== id));
    return { deleted: id };
  },
  search_cards({ query, type }) {
    return { objects: boardSnapshot().objects.filter((o) => (!type || o.type === type) && (o.text ?? "").toLowerCase().includes(query.toLowerCase())) };
  },
  get_selection() { return { objects: boardSnapshot().objects.filter((o) => app.selection.has(o.id)) }; },
  focus_object(input) { return actions.focus(input); },
  fit_board() { return actions.fit(); },
  undo() { return { changed: undo() }; },
  redo() { return { changed: redo() }; },
};

function exposeConsoleApi() {
  window.Quanta = {
    ...actions,
    board: () => state.board,
    objects: objectList,
    addObject,
    toast,
  };
}
