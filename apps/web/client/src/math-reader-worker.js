// Runs the handwritten-maths model off the main thread. The page has already turned each
// expression into the tensor the model takes, so this only loads the model and decodes.
import * as ort from "../vendor/comer/ort/ort.wasm.min.mjs";
import { InferenceEngine, loadVocab } from "../vendor/comer/core.js";

ort.env.wasm.wasmPaths = new URL("../vendor/comer/ort/", import.meta.url).href;
ort.env.wasm.numThreads = 1;
let ready = null;

function load(progress) {
  ready ??= (async () => {
    progress("Loading the handwriting reader (about 8 MB, kept after the first time)…");
    const base = new URL("../vendor/comer/models/", import.meta.url).href;
    const vocab = await loadVocab(base + "vocab.json");
    const engine = new InferenceEngine({ encoderUrl: base + "encoder_int8.onnx", decoderUrl: base + "decoder_int8.onnx", beamWidth: 3, executionProvider: "wasm" });
    await engine.init();
    return { engine, vocab };
  })().catch((error) => { ready = null; throw error; });
  return ready;
}

self.onmessage = async ({ data: { id, inputs } }) => {
  const progress = (message) => self.postMessage({ id, type: "progress", message });
  try {
    const { engine, vocab } = await load(progress);
    const lines = [];
    for (let i = 0; i < inputs.length; i += 1) {
      if (inputs.length > 1) progress(`Reading line ${i + 1} of ${inputs.length}…`);
      lines.push((await engine.recognize(inputs[i], vocab, "auto")).latex);
    }
    self.postMessage({ id, type: "result", lines });
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || "The handwriting reader could not run" });
  }
};
