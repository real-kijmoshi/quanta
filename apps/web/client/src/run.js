// Code cards actually execute: JavaScript in a worker, Python as a local
// process on the server machine, or in the browser with Pyodide for everyone
// else. Output (text, values, and figures) is stored on the card, so every
// collaborator sees the same result.
//
// In the P2P edition a card's code can come from anyone holding the invite
// link, so browser runs go through sandbox/sandbox.js (an opaque-origin frame
// that cannot reach this origin's boards or storage), and on a shared board
// code someone else wrote runs only after the person confirms it.
import { app, el, identity, on, storageKey, uid } from "./core.js";
import { state, updateObject, uploadAsset } from "./doc.js";
import { closeModal, createDialog, openModal } from "./dialog.js";
import { runIsolated } from "./sandbox/sandbox.js";
import { createTrust } from "./sandbox/trust.js";

const JS_TIMEOUT = 8000;
const PY_TIMEOUT = 120000;

// isolate: run browser code in the sandbox (default: the static P2P/demo app,
// or a page opened from an invite link). confirm: ask before running untrusted
// code on every board, not only on boards that have been shared.
const policy = { isolate: null, confirm: false };

/** Integration sets this for P2P mode: setCodeCardPolicy({ isolate: true }). */
export function setCodeCardPolicy(patch) {
  Object.assign(policy, patch);
}

const fromInvite = () => /[#&]p2p=/.test(globalThis.location?.hash ?? "");

/** Whether browser runs go through the sandbox. */
export function isolating() {
  if (policy.isolate != null) return Boolean(policy.isolate);
  return Boolean(globalThis.document?.querySelector?.('meta[name="quanta-demo"]')) || fromInvite();
}

export function runJavaScript(code) {
  if (isolating()) return runIsolated("javascript", code, { timeoutMs: JS_TIMEOUT, timeoutError: `Stopped after ${JS_TIMEOUT / 1000} s (infinite loop?)` });
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(new URL("./js-worker.js", import.meta.url), { type: "module" });
    } catch (error) {
      resolve({ ok: false, error: `Worker unavailable: ${error.message}`, logs: [] });
      return;
    }
    const id = uid("run");
    const timer = setTimeout(() => {
      worker.terminate();
      resolve({ ok: false, error: `Stopped after ${JS_TIMEOUT / 1000} s (infinite loop?)`, logs: [] });
    }, JS_TIMEOUT);
    worker.onmessage = (event) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(event.data);
    };
    worker.onerror = (event) => {
      clearTimeout(timer);
      worker.terminate();
      resolve({ ok: false, error: event.message ?? "Worker error", logs: [] });
    };
    worker.postMessage({ code, id });
  });
}

// One long-lived Pyodide worker, so packages load once per tab.
let pyWorker = null;
const pyPending = new Map();

function pythonWorker() {
  if (pyWorker) return pyWorker;
  pyWorker = new Worker(new URL("./py-worker.js", import.meta.url));
  pyWorker.onmessage = (event) => {
    const entry = pyPending.get(event.data.id);
    if (!entry) return;
    if (event.data.status) {
      entry.onStatus?.(event.data.status);
      return;
    }
    if (event.data.done) {
      pyPending.delete(event.data.id);
      clearTimeout(entry.timer);
      entry.resolve(event.data);
    }
  };
  pyWorker.onerror = (event) => {
    for (const entry of pyPending.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: event.message ?? "Python worker failed" });
    }
    pyPending.clear();
    pyWorker = null;
  };
  return pyWorker;
}

export function runPythonInBrowser(code, onStatus) {
  if (isolating()) return runIsolated("python", code, { timeoutMs: PY_TIMEOUT, onStatus });
  return new Promise((resolve) => {
    const id = uid("py");
    const worker = pythonWorker();
    const timer = setTimeout(() => {
      pyPending.delete(id);
      worker.terminate();
      pyWorker = null;
      resolve({ ok: false, error: `Stopped after ${PY_TIMEOUT / 1000} s` });
    }, PY_TIMEOUT);
    pyPending.set(id, { resolve, timer, onStatus });
    worker.postMessage({ id, code });
  });
}

async function runOnServer(lang, code) {
  try {
    const response = await fetch("/api/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lang, code }),
    });
    const result = await response.json();
    if (!response.ok) return { ok: false, error: result.error ?? `${response.status}`, refused: response.status === 403 };
    return result;
  } catch (error) {
    return { ok: false, error: `Server unreachable: ${error.message}`, refused: true };
  }
}

function formatResult(result) {
  const clean = (text) => String(text).replaceAll("\r\n", "\n").replace(/\s+$/, "");
  const parts = [];
  for (const entry of result.logs ?? []) parts.push(entry.level === "log" ? entry.text : `${entry.level}: ${entry.text}`);
  if (result.stdout && clean(result.stdout)) parts.push(clean(result.stdout));
  if (result.stderr && clean(result.stderr)) parts.push(clean(result.stderr));
  if (result.value != null && result.value !== "null") parts.push(`→ ${result.value}`);
  if (result.error) parts.push(result.error);
  if (!parts.length) parts.push(result.ok ? (result.images?.length ? "" : "(no output)") : "failed");
  return parts.join("\n");
}

export const availableLanguages = () => ["javascript", "python"];

/** Where Python runs for this viewer. */
export const pythonWhere = () => (app.runtimes.python ? "local" : "browser");

async function storeImages(images = []) {
  const urls = [];
  for (const dataUrl of images.slice(0, 8)) {
    try {
      const blob = await fetch(dataUrl).then((r) => r.blob());
      urls.push(await uploadAsset(blob));
    } catch {
      urls.push(dataUrl);
    }
  }
  return urls;
}

// ------------------------------------------------------------ trusted code

let trust = null;
const trustStore = () => (trust ??= createTrust(globalThis.localStorage, storageKey("code-trust")));

/** A board other people write to (integration calls this when sharing starts). */
export function markBoardShared(boardId) {
  if (boardId) trustStore().markShared(boardId);
}

// Trust is earned only by what this person does here, never by a change event
// alone: a remote merge that forgot its `remote` flag must not trust a peer's code.
function watchCodeTrust() {
  on("board:opened", (doc) => {
    if (fromInvite()) markBoardShared(doc?.id);
  });
  // Only addObject emits this, so it is a card made on this device. A copy of
  // someone else's card keeps their name and stays untrusted.
  on("object:created", (obj) => {
    if (obj?.type === "code" && state.board && (obj.author ?? identity().name) === identity().name) trustStore().trust(state.board.id, obj.id, obj.text);
  });
  on("doc:changed", ({ ids = [], remote = false } = {}) => {
    const board = state.board;
    if (!board) return;
    if (remote) return markBoardShared(board.id);
    // Typing in a card trusts what was typed: the editor is open on it here.
    const obj = board.objects[app.editing];
    if (obj?.type === "code" && ids.includes(obj.id)) trustStore().trust(board.id, obj.id, obj.text);
  });
}
// Not in the trailer test's VM, which runs this file without a page.
if (typeof window !== "undefined" && globalThis.document) watchCodeTrust();

// One question at a time, even when several cards run together.
let asking = Promise.resolve();

function confirmRun(obj) {
  const ask = () => new Promise((resolve) => {
    const me = identity().name;
    const author = obj.author && obj.author !== me ? obj.author : null;
    const box = createDialog({ title: author ? `Run code from ${author}?` : "Run this code?", className: "narrow" });
    let answer = false;
    const preview = el("pre", { class: "code-preview", text: String(obj.text ?? "").split("\n").slice(0, 12).join("\n") });
    // Through CSSOM, which a strict style-src still allows.
    Object.assign(preview.style, { maxHeight: "14em", overflow: "auto", whiteSpace: "pre-wrap", fontFamily: "var(--font-mono, monospace)", fontSize: "var(--text-xs, 12px)" });
    box.append(
      el("p", { text: author
        ? `${author} added this card to a shared board. It runs in a sandbox that cannot read your boards, but check the code before you run it.`
        : "Someone else on this shared board may have changed this code. It runs in a sandbox that cannot read your boards, but check it before you run it." }),
      el("p", { class: "hint", text: "The name is the one shown on the board; anyone in the room can set it." }),
      preview,
      el("div", { class: "sheet-actions" }, [
        el("button", { class: "ghost-btn", type: "button", text: "Cancel", onclick: () => closeModal(box) }),
        el("button", { class: "solid-btn", type: "button", text: "Run", onclick: () => { answer = true; closeModal(box); } }),
      ]),
    );
    openModal(box, { focus: "button.ghost-btn", onClose: () => resolve(answer) });
  });
  const result = asking.then(ask, ask);
  asking = result;
  return result;
}

/** Whether this card may run now; asks once for code this person did not write. */
async function allowRun(obj) {
  if (!isolating()) return true;
  const board = state.board;
  if (!board || (!policy.confirm && !trustStore().isShared(board.id))) return true;
  const text = obj.text ?? "";
  if (trustStore().isShared(board.id)) return confirmRun(obj);
  if (await trustStore().trusted(board.id, obj.id, text)) return true;
  if (!(await confirmRun(obj))) return false;
  // runCodeObject runs this same text, the one shown, even if the card changed since.
  await trustStore().trust(board.id, obj.id, text);
  return true;
}

/** Runs a code object and stores the output on the object itself. */
export async function runCodeObject(id) {
  const obj = state.board?.objects[id];
  if (!obj || obj.type !== "code") return null;
  if (isolating() && obj.props?.lang === "python") return null;
  const board = state.board;
  if (!(await allowRun(obj)) || state.board !== board || board.objects[id] !== obj) return null;
  const lang = obj.props?.lang || "javascript";
  const setOutput = (output) => {
    if (state.board !== board) return;
    const current = state.board?.objects[id];
    if (current) updateObject(id, { props: { ...current.props, output } }, { history: false });
  };
  setOutput({ running: true, text: lang === "python" && pythonWhere() === "browser" ? "Starting Python in your browser…" : "Running…" });

  let result;
  let where = lang === "javascript" ? "browser" : "local";
  const inBrowser = () => {
    where = "browser";
    return runPythonInBrowser(obj.text, (status) => setOutput({ running: true, text: status }));
  };
  if (lang === "javascript") result = await runJavaScript(obj.text);
  else if (lang === "python" && pythonWhere() === "local") {
    result = await runOnServer("python", obj.text);
    // An installed Python without the advertised scientific packages should
    // use the browser runtime, which loads its packages automatically.
    const missingPackage = /ModuleNotFoundError: No module named ['"](?:numpy|sympy|matplotlib|scipy)(?:\.[^'"]+)?['"]/.test(result.stderr || "");
    if (result.refused || (!result.ok && missingPackage)) result = await inBrowser();
  } else if (lang === "python") result = await inBrowser();
  else result = await runOnServer(lang, obj.text);

  const output = {
    ok: Boolean(result.ok),
    text: formatResult(result),
    series: result.ok ? result.series ?? null : null,
    images: await storeImages(result.images),
    ms: result.ms ?? null,
    at: Date.now(),
    where,
  };
  setOutput(output);
  return output;
}
