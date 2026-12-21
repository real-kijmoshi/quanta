// Runs code cards away from the app's origin. A same-origin worker can open
// IndexedDB (every local board), localStorage and the app's network; in the
// P2P edition the code on a card may come from anyone holding the invite link.
// So the worker lives inside run-host.html, framed with sandbox="allow-scripts"
// and without allow-same-origin: an opaque origin with its own strict policy.
// Results come back over one MessagePort and are checked like any peer input.
import { resultSeries } from "../../../shared/result-series.js";

const START_TIMEOUT = 15000;
const MAX_TEXT = 512 * 1024;
const IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\r\n]*$/;

let host = null; // Promise<{ frame, port }>
const pending = new Map(); // run id -> { resolve, timer, onStatus }
let counter = 0;

/** The workers' code, read from the app's own files and handed to the sandbox. */
async function workerSources() {
  const text = (path) => fetch(new URL(path, import.meta.url)).then((response) => {
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return response.text();
  });
  const [js, py, harness] = await Promise.all([text("../js-worker.js"), text("../py-worker.js"), text("../../../shared/harness.py")]);
  return {
    // js-worker.js is a module worker for its one import; a blob worker in an
    // opaque origin cannot resolve it, so the helper travels with it.
    js: `${resultSeries}\n${js.replace(/^import .*;\n/gm, "")}`,
    py: `self.quantaHarness = ${JSON.stringify(harness)};\n${py}`,
  };
}

function settleAll(error) {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer);
    entry.resolve({ ok: false, error, logs: [] });
    pending.delete(id);
  }
}

function receive(message) {
  const entry = message && typeof message.id === "string" ? pending.get(message.id) : null;
  if (!entry) return;
  if (message.status != null && !message.done) {
    entry.onStatus?.(String(message.status).slice(0, 200));
    return;
  }
  if (!message.done) return;
  clearTimeout(entry.timer);
  pending.delete(message.id);
  entry.resolve(cleanResult(message.result));
}

function startHost() {
  host ??= new Promise((resolve, reject) => {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.setAttribute("aria-hidden", "true");
    frame.setAttribute("tabindex", "-1");
    frame.title = "Code sandbox";
    frame.style.cssText = "position:fixed;width:0;height:0;border:0;visibility:hidden;pointer-events:none";
    const fail = (error) => {
      clearTimeout(timer);
      removeEventListener("message", onMessage);
      frame.remove();
      host = null;
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error("The code sandbox did not start")), START_TIMEOUT);
    // Only our own frame may start the handshake; the window message carries no data.
    const onMessage = async (event) => {
      if (event.source !== frame.contentWindow || event.data?.quantaSandbox !== "ready") return;
      removeEventListener("message", onMessage);
      try {
        const sources = await workerSources();
        const channel = new MessageChannel();
        channel.port1.onmessage = (message) => {
          if (message.data?.ready) {
            clearTimeout(timer);
            resolve({ frame, port: channel.port1 });
          } else receive(message.data);
        };
        // The opaque origin has no name to target, hence "*": the frame is ours.
        frame.contentWindow.postMessage({ quantaSandbox: "init", sources }, "*", [channel.port2]);
      } catch (error) {
        fail(error);
      }
    };
    addEventListener("message", onMessage);
    frame.src = new URL("./run-host.html", import.meta.url).href;
    document.body.append(frame);
  });
  return host;
}

/** Throws the sandbox away, stopping every worker in it. */
export function resetSandbox() {
  const current = host;
  host = null;
  settleAll("Stopped");
  current?.then(({ frame }) => frame.remove(), () => {});
}

/** Bounded copies of the fields run.js reads; nothing from the sandbox is trusted. */
export function cleanResult(raw) {
  const result = raw && typeof raw === "object" ? raw : {};
  const text = (value) => (value == null ? undefined : String(value).slice(0, MAX_TEXT));
  const out = { ok: result.ok === true };
  for (const key of ["error", "stdout", "stderr"]) if (result[key] != null) out[key] = text(result[key]);
  if (result.value != null) out.value = text(typeof result.value === "string" ? result.value : JSON.stringify(result.value));
  if (Array.isArray(result.logs)) {
    out.logs = result.logs.slice(0, 1000).map((entry) => ({
      level: ["log", "warn", "error"].includes(entry?.level) ? entry.level : "log",
      text: text(entry?.text) ?? "",
    }));
  }
  if (Array.isArray(result.images)) out.images = result.images.slice(0, 8).filter((src) => typeof src === "string" && IMAGE.test(src));
  // resultChart checks series again before drawing it.
  if (Array.isArray(result.series) && result.series.length <= 256) out.series = result.series;
  if (Number.isFinite(result.ms)) out.ms = result.ms;
  return out;
}

/**
 * Runs one card in the sandbox: { lang: "javascript" | "python", code }.
 * Resolves with the same result shape the workers produce. A run that takes
 * longer than timeoutMs is stopped there (JavaScript) or stops Python.
 */
export async function runIsolated(lang, code, { timeoutMs = 8000, onStatus, timeoutError } = {}) {
  let port;
  try {
    ({ port } = await startHost());
  } catch (error) {
    return { ok: false, error: `Code sandbox unavailable: ${error.message}`, logs: [] };
  }
  const id = `run${++counter}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      port.postMessage({ op: "stop", id });
      resolve({ ok: false, error: timeoutError ?? `Stopped after ${timeoutMs / 1000} s`, logs: [] });
    }, timeoutMs);
    pending.set(id, { resolve, timer, onStatus });
    port.postMessage({ op: "run", id, lang: lang === "python" ? "python" : "javascript", code: String(code ?? "") });
  });
}
