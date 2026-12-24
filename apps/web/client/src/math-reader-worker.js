// The accurate handwriting reader: TexTeller, run off the main thread. Its weights (256 MB) are
// fetched from Hugging Face when somebody asks for it and kept by the browser; nothing is uploaded.
import { AutoTokenizer, env, Tensor, VisionEncoderDecoderModel } from "../vendor/reader/transformers.min.js";

const MODEL = "onnx-community/TexTeller3-ONNX";
const REVISION = "ed90c6164810242882ca90863bb85697a76f4841";
env.allowLocalModels = false;
env.backends.onnx.wasm.wasmPaths = new URL("../vendor/reader/", import.meta.url).href;
let ready = null;

function load(progress) {
  ready ??= (async () => {
    progress("Loading the accurate reader…");
    const files = new Map();
    let said = -1;
    const model = await VisionEncoderDecoderModel.from_pretrained(MODEL, {
      revision: REVISION, dtype: "q4", device: "wasm",
      progress_callback: (event) => {
        if (event.status !== "progress" || !event.file.endsWith(".onnx")) return;
        files.set(event.file, event.loaded);
        const megabytes = Math.floor([...files.values()].reduce((a, b) => a + b, 0) / 10e6) * 10;
        if (megabytes > said) progress(`Loading the accurate reader: ${(said = megabytes)} of 256 MB (kept after the first time)`);
      },
    });
    return { model, tokenizer: await AutoTokenizer.from_pretrained(MODEL, { revision: REVISION }) };
  })().catch((error) => { ready = null; throw error; });
  return ready;
}

self.onmessage = async ({ data: { id, inputs, side } }) => {
  const progress = (message) => self.postMessage({ id, type: "progress", message });
  try {
    const { model, tokenizer } = await load(progress);
    const lines = [];
    for (let i = 0; i < inputs.length; i += 1) {
      progress(`Reading${inputs.length > 1 ? ` line ${i + 1} of ${inputs.length}` : ""} your handwriting, this can take a little while…`);
      const output = await model.generate({ inputs: new Tensor("float32", inputs[i], [1, 1, side, side]), max_new_tokens: 160 });
      lines.push(tokenizer.batch_decode(output, { skip_special_tokens: true })[0]);
    }
    self.postMessage({ id, type: "result", lines });
  } catch (error) {
    self.postMessage({ id, type: "error", message: error?.message || "The handwriting reader could not run" });
  }
};
