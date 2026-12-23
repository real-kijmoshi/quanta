// Solve and Plot on handwriting, on this device: the model reads the strokes as maths, and the
// board's own engine does the working. A line that makes no sense is shown to be corrected first.
import { toast } from "./core.js";
import { state } from "./doc.js";
import { connectAssistant } from "./smart.js";
import { parseReading, plotText, solveText } from "./solve.js";
import { readMath, readerAvailable } from "./math-reader.js";

async function read(_picture, selection) {
  const strokes = selection.strokeIds.map((id) => state.board.strokes[id]).filter(Boolean);
  if (!strokes.length) throw new Error("Select handwriting to read.");
  // A build made without the model says so, instead of asking for a connection.
  if (!(await readerAvailable())) throw new Error("This build cannot read handwriting. Type the formula in a card and select that, or use the Quanta app with an assistant.");
  const latex = await readMath(structuredClone(strokes), (message) => toast(message));
  const { lines } = parseReading(JSON.stringify({ lines: latex }));
  const unsure = !lines.length || lines.some((line) => !(solveText(line).ok || plotText(line).ok));
  return { lines, unsure, note: unsure ? "Some of this did not make sense as maths. Check what was read." : "" };
}

export function mountSmartLocal() {
  connectAssistant({ ready: () => true, read });
}
