// Solve and Plot on handwriting, on this device: a model reads the strokes as maths, and the
// board's own engine does the working. The model is a large download, so it is asked for first,
// and what it read is only questioned in doubt.
import { el, prefs, setPrefs, toast } from "./core.js";
import { state } from "./doc.js";
import { connectAssistant } from "./smart.js";
import { parseReading, plotText, solveText } from "./solve.js";
import { readMath, readerAvailable } from "./math-reader.js";

const AGREED = "handwritingReader";

function askToDownload() {
  return new Promise((resolve) => {
    let agreed = false;
    const box = el("dialog", { class: "sheet-box narrow smart-confirm", "aria-label": "Read handwriting on this device" });
    const go = el("button", { class: "solid-btn", type: "button", text: "Download 256 MB", onclick: () => { agreed = true; box.close(); } });
    box.append(
      el("header", {}, [el("h2", { text: "Read your handwriting?" })]),
      el("p", { text: "This needs a reader that is downloaded once, 256 MB, and kept in this browser. Wi-Fi is best. What you write stays on this device." }),
      el("p", { class: "hint", text: "Formulas typed in a card work without it." }),
      el("div", { class: "smart-confirm-actions" }, [
        el("button", { class: "ghost-btn", type: "button", text: "Not now", onclick: () => box.close() }),
        go,
      ]),
    );
    box.addEventListener("keydown", (event) => event.stopPropagation());
    box.addEventListener("close", () => { box.remove(); resolve(agreed); });
    document.body.append(box);
    box.showModal();
    go.focus();
  });
}

async function prepare() {
  // A build made without the reader says so, instead of asking for a connection.
  if (!(await readerAvailable())) throw new Error("This build cannot read handwriting. Type the formula in a card and select that, or use the Quanta app with an assistant.");
  if (!prefs(AGREED, false) && !(await askToDownload())) throw new Error("Cancelled");
}

async function read(_picture, selection) {
  const strokes = selection.strokeIds.map((id) => state.board.strokes[id]).filter(Boolean);
  if (!strokes.length) throw new Error("Select handwriting to read.");
  const latex = await readMath(structuredClone(strokes), (message) => toast(message, "", { hold: true }));
  setPrefs(AGREED, true); // only once it has worked
  const { lines } = parseReading(JSON.stringify({ lines: latex }));
  const unsure = !lines.length || lines.some((line) => !(solveText(line).ok || plotText(line).ok));
  return { lines, unsure, note: unsure ? "Some of this did not make sense as maths. Check what was read." : "" };
}

export function mountSmartLocal() {
  connectAssistant({ ready: () => true, prepare, read });
}
