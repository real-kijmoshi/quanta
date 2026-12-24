// Solve and Plot on handwriting, on this device: a model reads the strokes as maths, and the
// board's own engine does the working. Two readers: a small one that is right about half the time, so
// its reading is always shown to be checked, and a large one somebody can choose to download from
// there, which is only questioned in doubt.
import { on, prefs, setPrefs, toast } from "./core.js";
import { state } from "./doc.js";
import { connectAssistant, forgetReadings } from "./smart.js";
import { parseReading, plotText, solveText } from "./solve.js";
import { readMath, readerAvailable } from "./math-reader.js";

const ACCURATE = "handwritingReader"; // set once the accurate reader has worked in this browser

async function readWith(kind, selection) {
  const strokes = selection.strokeIds.map((id) => state.board.strokes[id]).filter(Boolean);
  if (!strokes.length) throw new Error("Select handwriting to read.");
  // A build made without the reader says so, instead of asking for a connection.
  if (!(await readerAvailable(kind))) throw new Error("This build cannot read handwriting. Type the formula in a card and select that, or use the Quanta app with an assistant.");
  const latex = await readMath(structuredClone(strokes), (message) => toast(message, "", { hold: true }), kind);
  const { lines } = parseReading(JSON.stringify({ lines: latex }));
  const nonsense = !lines.length || lines.some((line) => !(solveText(line).ok || plotText(line).ok));
  const doubt = nonsense ? "Some of this did not make sense as maths. Check what was read." : "";
  if (kind === "accurate") {
    setPrefs(ACCURATE, true);
    return { lines, unsure: nonsense, note: doubt };
  }
  return {
    lines,
    unsure: true,
    note: doubt || "The quick reader often gets a symbol wrong. Fix anything that differs, then go on.",
    alternative: (await readerAvailable("accurate")) ? { label: "Use the accurate reader (256 MB, once)", run: () => readWith("accurate", selection) } : null,
  };
}

async function read(_picture, selection) {
  if (!prefs(ACCURATE, false)) return readWith("quick", selection);
  // The browser may have dropped the large model, and there may be no connection to fetch it again.
  return readWith("accurate", selection).catch(() => readWith("quick", selection));
}

export function mountSmartLocal() {
  connectAssistant({ ready: () => true, read });
  on("reader:toggle", () => {
    const accurate = !prefs(ACCURATE, false);
    setPrefs(ACCURATE, accurate);
    forgetReadings();
    toast(accurate ? "Handwriting: the accurate reader. It downloads 256 MB the first time." : "Handwriting: the quick reader.");
  });
}
