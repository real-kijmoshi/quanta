// The quick handwriting reader, run off the main thread: BTTR (MIT, see apps/web/reader), a small
// model that learned from pen strokes. It reads each line from both ends and keeps the reading both
// directions agree on best. Its files come with the site, on first use, and are kept for offline use.
import * as ort from "../vendor/quick/ort.wasm.min.mjs";

const FOLDER = new URL("../vendor/quick/", import.meta.url).href;
const KEPT = "quanta-quick-reader-1"; // raise the number when a file below changes
const FILES = { runtime: "ort-wasm-simd-threaded.wasm", encoder: "encoder.onnx", decoder: "decoder.onnx" };
const BYTES = 21_900_000; // the three together, unpacked
const SYMBOLS = String.raw`! ' ( ) + , - . / 0 1 2 3 4 5 6 7 8 9 < = > A B C E F G H I L M N P R S T V X Y [ \Delta \alpha \beta \cdot \cdots \cos \div \exists \forall \frac \gamma \geq \in \infty \int \lambda \ldots \leq \lim \limits \log \mu \neq \phi \pi \pm \prime \rightarrow \sigma \sin \sqrt \sum \tan \theta \times \{ \} ] ^ _ a b c d e f g h i j k l m n o p q r s t u v w x y z { | }`.split(" ");
const [FORWARD, BACKWARD, OFFSET] = [1, 2, 3]; // where a line starts from the left, from the right, and where symbols begin
const ids = (symbols) => symbols.split(" ").map((symbol) => SYMBOLS.indexOf(symbol) + OFFSET);
const [x, X, y, Y, z, TIMES, SUBSCRIPT] = ids("x X y Y z \\times _");
const DIGITS = new Set(ids("0 1 2 3 4 5 6 7 8 9"));
// Next to these there is nothing to multiply; the start and the end of a line (below OFFSET) count too.
const [OPENS, CLOSES] = [new Set(ids("( { [ = + < > \\leq \\geq")), new Set(ids(") } ] = + < > ^ _ \\leq \\geq"))];
/** A times sign with nothing on one side is an x. */
const dangling = (before, after) => (after === TIMES && (before < OFFSET || OPENS.has(before)))
  || (before === TIMES && (after < OFFSET || CLOSES.has(after)));
/** A number has no subscript: 75x is not 75 with a small x. */
const impossible = (before, after) => after === SUBSCRIPT && DIGITS.has(before);
const NEVER = 50;
const Z_FOR_2 = 8; // many people write 2 like a z, and far more of them mean 2
const together = (a, b) => Math.max(a, b) + Math.log1p(Math.exp(-Math.abs(a - b)));
const BEAM = 3;
const LONGEST = 160;
let ready = null;

async function kept(name, arrived) {
  const url = FOLDER + name;
  const store = await caches.open(KEPT).catch(() => null); // a private window may refuse; it reads all the same
  const found = await store?.match(url);
  if (found) return found.arrayBuffer();
  const response = await fetch(url).catch(() => null);
  if (!response?.ok) throw new Error("The handwriting reader could not be downloaded. Check the connection and try again.");
  const parts = [];
  for (const body = response.body.getReader(); ;) {
    const { done, value } = await body.read();
    if (done) break;
    parts.push(value);
    arrived(value.length);
  }
  const blob = new Blob(parts);
  await store?.put(url, new Response(blob)).catch(() => {});
  return blob.arrayBuffer();
}

function load(progress) {
  ready ??= (async () => {
    let bytes = 0;
    let said = -1;
    const arrived = (more) => {
      const percent = Math.min(100, Math.floor((bytes += more) / BYTES * 10) * 10);
      if (percent > said) progress(`Getting the handwriting reader: ${(said = percent)}% of 12 MB, only the first time`);
    };
    const [runtime, encoder, decoder] = await Promise.all(Object.values(FILES).map((name) => kept(name, arrived)));
    ort.env.wasm.wasmPaths = FOLDER;
    ort.env.wasm.wasmBinary = runtime;
    ort.env.wasm.numThreads = 1;
    const options = { executionProviders: ["wasm"] };
    return { encoder: await ort.InferenceSession.create(encoder, options), decoder: await ort.InferenceSession.create(decoder, options) };
  })().catch((error) => { ready = null; throw error; });
  return ready;
}

/** How likely each symbol is after every place in these equally long rows. */
async function score(decoder, feature, rows) {
  const width = rows[0].length;
  const tokens = new ort.Tensor("int64", BigInt64Array.from(rows.flat(), BigInt), [rows.length, width]);
  const { scores } = await decoder.run({ feature, tokens });
  const symbols = scores.dims[2];
  const raw = (row, place, symbol) => scores.data[(row * width + place) * symbols + symbol];
  // Large and small x are one shape: what speaks for either speaks for x, and likewise for y.
  const at = (row, place, symbol) => {
    if (symbol === X || symbol === Y) return -NEVER;
    if (symbol === x) return together(raw(row, place, x), raw(row, place, X));
    if (symbol === y) return together(raw(row, place, y), raw(row, place, Y));
    return raw(row, place, symbol) - (symbol === z ? Z_FOR_2 : 0);
  };
  return { symbols, at };
}

/** The few best readings from one end to the other. */
async function search(decoder, feature, start, stop) {
  let open = [{ row: [start], sum: 0 }];
  const done = [];
  while (open.length && done.length < BEAM && open[0].row.length <= LONGEST) {
    const scores = await score(decoder, feature, open.map((one) => one.row));
    const next = [];
    open.forEach(({ row, sum }, i) => {
      const [last, place] = [row.at(-1), row.length - 1];
      const pair = (symbol) => (start === FORWARD ? [last, symbol] : [symbol, last]);
      for (let symbol = 0; symbol < scores.symbols; symbol += 1) {
        let step = scores.at(i, place, symbol);
        if (impossible(...pair(symbol)) || dangling(...pair(symbol))) step -= NEVER;
        else if (symbol === x && dangling(...pair(TIMES))) step = together(step, scores.at(i, place, TIMES));
        next.push({ row, symbol, sum: sum + step });
      }
    });
    next.sort((a, b) => b.sum - a.sum);
    open = [];
    for (const { row, symbol, sum } of next.slice(0, BEAM - done.length)) {
      if (symbol === stop) done.push({ row: row.slice(1), sum });
      else open.push({ row: [...row, symbol], sum });
    }
  }
  return done;
}

/** One line as LaTeX. */
async function readLine({ encoder, decoder }, { data, width, height }) {
  const { feature } = await encoder.run({ image: new ort.Tensor("float32", data, [1, 1, height, width]) });
  let best = { row: [], certainty: 0 };
  for (const [start, stop] of [[FORWARD, BACKWARD], [BACKWARD, FORWARD]]) {
    for (const { row, sum } of await search(decoder, feature, start, stop)) {
      if (!row.length) continue;
      // The same reading, judged from its other end.
      const back = [...row].reverse();
      const scores = await score(decoder, feature, [[stop, ...back]]);
      const agreed = [...back, start].reduce((total, symbol, place) => total + scores.at(0, place, symbol), sum);
      const certainty = Math.exp(agreed / row.length);
      if (certainty > best.certainty) best = { row: start === FORWARD ? row : back, certainty };
    }
  }
  return best.row.map((symbol) => SYMBOLS[symbol - OFFSET] ?? "").join(" ");
}

self.onmessage = async ({ data: { id, inputs } }) => {
  const progress = (message) => self.postMessage({ id, type: "progress", message });
  try {
    const reader = await load(progress);
    const lines = [];
    for (let i = 0; i < inputs.length; i += 1) {
      progress(inputs.length > 1 ? `Reading line ${i + 1} of ${inputs.length}…` : "Reading your handwriting…");
      lines.push(await readLine(reader, inputs[i]));
    }
    self.postMessage({ id, type: "result", lines });
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || "The handwriting reader could not run" });
  }
};
