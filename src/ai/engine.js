// Runs in the side panel: embeds tab titles with the local model (in a worker),
// clusters them and stores project suggestions. Only runs while the panel is open.
import { db } from "../lib/db.js";
import { isIgnored } from "../lib/util.js";
import { buildSuggestions, urlPrefix } from "./cluster.js";

let worker;
let seq = 0;
const pending = new Map();

function call(msg, transfer) {
  worker ??= (() => {
    const w = new Worker(new URL("./embed-worker.js", import.meta.url), { type: "module" });
    w.onmessage = (e) => {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      e.data.ok ? p.resolve(e.data) : p.reject(new Error(e.data.error));
    };
    return w;
  })();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id }, transfer);
  });
}

export function textFor(rec) {
  return `${rec.title || ""} (${rec.domain})`.trim();
}

/** Embeddings for texts, using the IndexedDB cache. */
async function embedAll(texts) {
  const out = new Map();
  const missing = [];
  for (const t of new Set(texts)) {
    const hit = await db.get("embeddings", t);
    if (hit) out.set(t, hit.vec);
    else missing.push(t);
  }
  if (missing.length) {
    await call({ type: "init", base: chrome.runtime.getURL("") });
    const { vecs } = await call({ type: "embed", texts: missing });
    for (let i = 0; i < missing.length; i++) {
      out.set(missing[i], vecs[i]);
      await db.put("embeddings", { text: missing[i], vec: vecs[i], at: Date.now() });
    }
  }
  return out;
}

/**
 * Recompute suggestions. Returns { suggestions, error }.
 * error === "MODEL_MISSING" means the model files haven't been downloaded yet.
 */
export async function suggest(config) {
  const ai = config.ai;
  if (!ai.enabled) return { suggestions: [], error: null };
  const [recs, live, projects, fb, store] = await Promise.all([
    db.all("tabs"),
    chrome.tabs.query({}),
    db.all("projects"),
    db.all("feedback"),
    chrome.storage.local.get("dismissed"),
  ]);
  const liveIds = new Set(live.map((t) => t.id));
  const open = recs.filter((r) => r.status === "open" && liveIds.has(r.tabId) && !isIgnored(r.url, config) && r.title);
  if (!open.length) return { suggestions: [], error: null };

  let vecs;
  try {
    vecs = await embedAll(open.map(textFor));
  } catch (e) {
    return { suggestions: [], error: e.message.includes("MODEL_MISSING") ? "MODEL_MISSING" : e.message };
  }
  const items = open.map((r) => ({ id: r.id, url: r.url, title: r.title, domain: r.domain, projectId: r.projectId, vec: vecs.get(textFor(r)) }));
  const active = projects.filter((p) => !p.archived);
  const activeIds = new Set(active.map((p) => p.id));
  const unassigned = items.filter((i) => !i.projectId || !activeIds.has(i.projectId));
  const projInput = active.map((p) => ({ id: p.id, name: p.name, members: items.filter((i) => i.projectId === p.id) }));
  const feedback = new Map(fb.map((f) => [f.url, { projectId: f.projectId, prefix: f.prefix ?? urlPrefix(f.url) }]));

  const suggestions = buildSuggestions(unassigned, projInput, feedback, items, {
    threshold: ai.cluster_similarity ?? 0.45,
    minSize: ai.min_cluster_size ?? 2,
    dismissed: new Set(store.dismissed ?? []),
    categories: Object.entries(ai.categories ?? {})
      .filter(([, v]) => Array.isArray(v))
      .map(([name, domains]) => ({ name, domains })),
  }).map((s) => ({ ...s, items: s.items.map(({ vec, ...rest }) => rest) }));

  // Auto-apply very confident suggestions if the user opted in.
  const auto = ai.auto_apply_confidence;
  const keep = [];
  for (const s of suggestions) {
    if (typeof auto === "number" && s.confidence >= auto) {
      await chrome.runtime.sendMessage({ type: "acceptSuggestion", suggestion: s });
    } else keep.push(s);
  }
  await chrome.storage.local.set({ suggestions: keep, suggestionsAt: Date.now() });
  return { suggestions: keep, error: null };
}

// ---------- one-time model download (only when the user clicks the button) ----------
const MODEL_CACHE = "tabdoc-model-v1";
const CACHE_KEY = "https://model.invalid/all-MiniLM-L6-v2/";
const SOURCES = {
  "model_quantized.onnx": ["https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/onnx/model_quantized.onnx"],
  "vocab.txt": [
    "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/main/vocab.txt",
    "https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2/resolve/main/vocab.txt",
  ],
};

/**
 * Downloads the model files from Hugging Face into Cache Storage. Sends nothing about your tabs:
 * these are plain file downloads. onProgress(fraction 0..1).
 */
export async function downloadModel(onProgress = () => {}) {
  const cache = await caches.open(MODEL_CACHE);
  const files = Object.keys(SOURCES);
  const done = new Map(files.map((f) => [f, 0]));
  const sizes = new Map([["model_quantized.onnx", 23e6], ["vocab.txt", 232e3]]);
  const report = () => {
    let got = 0, total = 0;
    for (const f of files) { got += done.get(f); total += sizes.get(f); }
    onProgress(Math.min(1, got / total));
  };
  for (const f of files) {
    let lastErr;
    for (const url of SOURCES[f]) {
      try {
        const res = await fetch(url, { credentials: "omit", cache: "no-store" });
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        const len = Number(res.headers.get("content-length"));
        if (len) sizes.set(f, len);
        const reader = res.body.getReader();
        const chunks = [];
        for (;;) {
          const { done: end, value } = await reader.read();
          if (end) break;
          chunks.push(value);
          done.set(f, done.get(f) + value.length);
          report();
        }
        const blob = new Blob(chunks);
        if (f.endsWith(".onnx") && blob.size < 1e6) throw new Error("downloaded model is too small");
        await cache.put(CACHE_KEY + f, new Response(blob)); // Cache API keys must be http(s)
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        done.set(f, 0);
      }
    }
    if (lastErr) throw new Error(`Couldn't download ${f}: ${lastErr.message}`);
  }
  // Let the worker reload the model on next use.
  worker?.terminate();
  worker = undefined;
  onProgress(1);
}
