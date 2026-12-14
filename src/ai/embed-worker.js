// Dedicated worker: runs the bundled MiniLM model with onnxruntime-web (WASM, single thread).
// Loads files only from inside the extension package. No network.
import * as ort from "../../vendor/ort/ort.wasm.min.mjs";
import { WordPiece } from "./tokenizer.js";

let ready;
const MODEL_CACHE = "tabdoc-model-v1";
const CACHE_KEY = "https://model.invalid/all-MiniLM-L6-v2/";

async function init(base) {
  ort.env.wasm.wasmPaths = base + "vendor/ort/";
  ort.env.wasm.numThreads = 1; // extension pages aren't cross-origin isolated
  ort.env.wasm.proxy = false;
  const dir = base + "models/all-MiniLM-L6-v2/";
  // A missing file inside an extension makes fetch() throw rather than return 404.
  const get = (f) => fetch(dir + f).then((r) => (r.ok ? r : Promise.reject()), () => Promise.reject());
  let vocabRes, modelRes;
  try {
    // 1. Files placed in the extension folder (tools/fetch-model.ps1).
    [vocabRes, modelRes] = await Promise.all([get("vocab.txt"), get("model_quantized.onnx")]);
  } catch {
    // 2. Copy downloaded from the side panel, kept in the browser's Cache Storage.
    const cache = await caches.open(MODEL_CACHE);
    [vocabRes, modelRes] = await Promise.all([cache.match(CACHE_KEY + "vocab.txt"), cache.match(CACHE_KEY + "model_quantized.onnx")]);
    if (!vocabRes || !modelRes) throw new Error("MODEL_MISSING");
  }
  const tok = new WordPiece(await vocabRes.text());
  const session = await ort.InferenceSession.create(new Uint8Array(await modelRes.arrayBuffer()), {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });
  return { tok, session };
}

async function embed(texts) {
  const { tok, session } = await ready;
  const out = [];
  const B = 16;
  for (let i = 0; i < texts.length; i += B) {
    const { ids, mask, types, n, len } = tok.batch(texts.slice(i, i + B));
    const feeds = {
      input_ids: new ort.Tensor("int64", ids, [n, len]),
      attention_mask: new ort.Tensor("int64", mask, [n, len]),
    };
    if (session.inputNames.includes("token_type_ids")) feeds.token_type_ids = new ort.Tensor("int64", types, [n, len]);
    const res = await session.run(feeds);
    const h = res[session.outputNames[0]].data; // [n, len, 384]
    const dim = h.length / (n * len);
    for (let b = 0; b < n; b++) {
      const v = new Float32Array(dim);
      let count = 0;
      for (let t = 0; t < len; t++) {
        if (!mask[b * len + t]) continue;
        count++;
        const off = (b * len + t) * dim;
        for (let k = 0; k < dim; k++) v[k] += h[off + k];
      }
      let norm = 0;
      for (let k = 0; k < dim; k++) norm += (v[k] /= count) ** 2;
      norm = Math.sqrt(norm) || 1;
      for (let k = 0; k < dim; k++) v[k] /= norm;
      out.push(v);
    }
  }
  return out;
}

self.onmessage = async (e) => {
  const { id, type, base, texts } = e.data;
  try {
    if (type === "init") {
      ready ??= init(base);
      await ready;
      self.postMessage({ id, ok: true });
    } else if (type === "embed") {
      const vecs = await embed(texts);
      self.postMessage({ id, ok: true, vecs }, vecs.map((v) => v.buffer));
    }
  } catch (err) {
    if (type === "init") ready = undefined;
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
