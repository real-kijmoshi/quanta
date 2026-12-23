// Solve and Plot on handwriting, on this device: the handwriting model reads each line, the
// person checks what it read, and the board's own engine does the maths. Nothing is uploaded.
import { toast } from "./core.js";
import { state } from "./doc.js";
import { connectAssistant } from "./smart.js";
import { paintStroke } from "./stroke.js";
import { inkLines } from "./recognition-model.js";
import { runLocalModel } from "./local-models.js";

function crop(line) {
  const pad = 12;
  const w = Math.max(1, line.r - line.x + pad * 2);
  const h = Math.max(1, line.b - line.y + pad * 2);
  const scale = Math.min(3, 1800 / w, 500 / h);
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(w * scale);
  canvas.height = Math.ceil(h * scale);
  const c = canvas.getContext("2d");
  c.fillStyle = "#fff";
  c.fillRect(0, 0, canvas.width, canvas.height);
  c.setTransform(scale, 0, 0, scale, (-line.x + pad) * scale, (-line.y + pad) * scale);
  for (const stroke of line.strokes) paintStroke(c, { ...stroke, color: "#111111" });
  return canvas;
}

async function read(_picture, selection) {
  const strokes = structuredClone(selection.strokeIds.map((id) => state.board.strokes[id]).filter(Boolean));
  const lines = inkLines(strokes);
  if (!lines.length) throw new Error("Select handwriting to read, or use “To text” for a picture.");
  if (lines.length > 12) throw new Error("Select up to 12 lines at a time.");
  const images = lines.map(crop).map((canvas) => ({ width: canvas.width, height: canvas.height, data: canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data }));
  let text;
  try {
    text = await runLocalModel("handwriting", { images }, (message) => toast(message));
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    // The recognition models are not part of this build, so say what works instead of asking for a connection.
    throw new Error("This edition cannot read handwriting yet. Type the formula in a card and select that, or use the Quanta app with an assistant.");
  }
  return {
    lines: String(text).split("\n").map((line) => line.trim()).filter(Boolean),
    // This model reads writing, not formulas, so what it read is always shown to be checked.
    unsure: true,
    note: "Read on this device. It is good at words and weaker at formulas: check every symbol.",
  };
}

export function mountSmartLocal() {
  connectAssistant({ ready: () => true, read });
}
