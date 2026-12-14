// Model download button: with no bundled model, the panel offers a download; Hugging Face is
// simulated with local files (pass their folder as the 3rd arg) so this runs offline.
import http from "node:http";
import fs from "node:fs";
import { launch, tmp } from "./browser.mjs";
const [ext, out, modelDir] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  res.setHeader("content-type", "text/html");
  res.end(`<title>${u.searchParams.get("t")}</title>`);
}).listen(8767);
const ctx = await launch(ext, { width: 440, height: 800 });
const hits = [];
await ctx.route("https://huggingface.co/**", async (route) => {
  const url = route.request().url();
  hits.push(url);
  const file = url.endsWith(".onnx") ? "model_quantized.onnx" : "vocab.txt";
  const body = fs.readFileSync(`${modelDir}/${file}`);
  await route.fulfill({ status: 200, body, headers: { "content-length": String(body.length), "access-control-allow-origin": "*" } });
});
let [sw] = ctx.serviceWorkers();
sw ??= await ctx.waitForEvent("serviceworker");
const id = new URL(sw.url()).host;
for (const t of ["Kubernetes Helm chart values", "Deploying Helm to Kubernetes", "Tokyo flights", "Tokyo hotels Shinjuku"]) {
  const p = await ctx.newPage(); await p.goto(`http://127.0.0.1:8767/?t=${encodeURIComponent(t)}`);
}
const panel = await ctx.newPage();
const errors = [];
panel.on("pageerror", (e) => errors.push(e.message));
await panel.goto(`chrome-extension://${id}/src/ui/sidepanel/panel.html`);
await panel.waitForSelector("#download-model", { timeout: 20000 });
await panel.screenshot({ path: `${out}/dl-before.png` });
await panel.click("#download-model");
await panel.waitForSelector(".suggestion, .dl-error, .warning", { timeout: 60000 });
console.log("panel text:", (await panel.textContent("#list")).slice(0, 400));
console.log("hf requests:", hits);
console.log("suggestions:", await panel.$$eval(".suggestion", (els) => els.map((e) => e.querySelector(".s-name-input").value + ": " + [...e.querySelectorAll(".row .title")].map((t) => t.textContent).join(" | "))));
await panel.screenshot({ path: `${out}/dl-after.png` });
// reopen panel: model should load from cache without downloading again
hits.length = 0;
await panel.reload();
await panel.click("#suggest-btn");
await panel.waitForFunction(() => document.querySelector("#suggest-btn")?.textContent === "Suggest groups");
console.log("after reload: download card shown?", !!(await panel.$("#download-model")), "hf requests:", hits.length);
console.log("errors:", errors.length ? errors : "none");
await ctx.close(); srv.close();
