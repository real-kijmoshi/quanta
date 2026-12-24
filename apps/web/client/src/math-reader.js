// Reads handwritten maths from the strokes themselves, on this device, with the CoMER model
// (through ink-on). Nothing is uploaded; the model is fetched once and kept by the browser.
import { strokeBounds } from "./stroke.js";
import { inkLines } from "./recognition-model.js";

let worker = null;
let idleTimer = null;
let busy = false;

/** Is the model part of this build? A build made offline leaves it out. */
export async function readerAvailable() {
  try { return (await fetch(new URL("../vendor/comer/models/vocab.json", import.meta.url))).ok; } catch { return false; }
}

const isBar = (item) => item.r - item.x >= 24 && item.b - item.y <= (item.r - item.x) * 0.25;

/**
 * Lines of writing, with a fraction kept in one piece: a bar that is as wide as what is above
 * and below it joins the three bands, where plain line-splitting would cut them apart.
 */
export function mathLines(strokes) {
  const lines = inkLines(strokes).map((line) => ({ ...line, items: line.strokes.map((stroke) => ({ stroke, ...strokeBounds(stroke) })) }));
  const width = (line) => line.r - line.x;
  for (let i = 0; i < lines.length - 1; ) {
    const [above, below] = [lines[i], lines[i + 1]];
    const overlap = Math.min(above.r, below.r) - Math.max(above.x, below.x);
    const bar = [...above.items, ...below.items].filter(isBar).sort((a, b) => b.r - b.x - (a.r - a.x))[0];
    const others = (line) => line.items.filter((item) => item !== bar);
    const span = (items) => (items.length ? Math.max(...items.map((item) => item.r)) - Math.min(...items.map((item) => item.x)) : 0);
    // The bar is a fraction bar when it reaches across both of the neighbours it sits between.
    const reaches = bar && overlap > 0.5 * Math.min(width(above), width(below)) && bar.r - bar.x >= 0.8 * Math.max(span(others(above)), span(others(below)));
    // A bar in the lower band needs something above it, and the other way round.
    const sits = bar && (above.items.includes(bar) ? others(above).length === 0 || others(below).length > 0 : others(above).length > 0);
    if (reaches && sits) {
      lines.splice(i, 2, {
        x: Math.min(above.x, below.x), y: Math.min(above.y, below.y), r: Math.max(above.r, below.r), b: Math.max(above.b, below.b),
        strokes: [...above.strokes, ...below.strokes], items: [...above.items, ...below.items],
      });
    } else i += 1;
  }
  return lines;
}

const GLYPH = 45; // the size of a typical stroke, in the reader's pixels
const DOT = 5; // the width a decimal point is drawn at, so it is still there after the reader scales the line down

/**
 * The strokes of one line as the reader wants them: at one size, whatever size they were written at,
 * and with every dot drawn. A tap is a stroke of a single point, which the reader would paint as
 * nothing, and 3.45 would silently become 345.
 */
export function readerStrokes(strokes) {
  const sizes = strokes.map((stroke) => {
    const xs = stroke.points.map((p) => p[0]);
    const ys = stroke.points.map((p) => p[1]);
    return { x: Math.min(...xs), y: Math.min(...ys), r: Math.max(...xs), b: Math.max(...ys) };
  }).map((box) => ({ ...box, size: Math.max(box.r - box.x, box.b - box.y) }));
  const large = Math.max(...sizes.map((box) => box.size));
  // Dots say nothing about how large the writing is.
  const glyphs = sizes.map((box) => box.size).filter((size) => size > large * 0.08).sort((a, b) => a - b);
  const typical = glyphs[glyphs.length >> 1] || 1;
  const scale = GLYPH / typical;
  return strokes.map((stroke, i) => {
    const box = sizes[i];
    if (box.size < typical * 0.12) {
      const [x, y] = [(box.x + box.r) / 2 * scale, (box.y + box.b) / 2 * scale];
      return { points: [{ x: x - 1, y }, { x: x + 1, y }], lineWidth: DOT };
    }
    return { points: stroke.points.map(([x, y]) => ({ x: x * scale, y: y * scale })), lineWidth: 3 };
  });
}

/** One entry of LaTeX per line of writing. */
export async function readMath(strokes, progress = () => {}) {
  if (busy) throw new Error("Still reading the last selection");
  const lines = mathLines(strokes);
  if (!lines.length) throw new Error("Select handwriting to read.");
  if (lines.length > 12) throw new Error("Select up to 12 lines at a time.");
  const { preprocessStrokes } = await import("../vendor/comer/core.js");
  const inputs = lines.map((line) => preprocessStrokes(readerStrokes(line.strokes)));
  busy = true;
  clearTimeout(idleTimer);
  try {
    return await new Promise((resolve, reject) => {
      worker ??= new Worker(new URL("./math-reader-worker.js", import.meta.url), { type: "module" });
      const id = Math.random();
      worker.onmessage = ({ data }) => {
        if (data.id !== id) return;
        if (data.type === "progress") progress(data.message);
        else if (data.type === "result") resolve(data.lines);
        else reject(new Error(data.message));
      };
      worker.onerror = (event) => reject(new Error(event.message || "The handwriting reader could not start"));
      worker.postMessage({ id, inputs }, inputs.flatMap((input) => [input.tensor.buffer, input.mask.buffer]));
    });
  } catch (error) {
    worker?.terminate();
    worker = null;
    throw error;
  } finally {
    busy = false;
    idleTimer = setTimeout(() => { worker?.terminate(); worker = null; }, 120000);
  }
}
