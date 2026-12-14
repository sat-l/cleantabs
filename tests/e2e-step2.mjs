// Step 2 end-to-end: AI suggestions -> accept -> native tab group -> tab-strip changes sync back.
import http from "node:http";
import { launch, tmp } from "./browser.mjs";
const [srcExt, out] = process.argv.slice(2);
// Projects are switched off by default (features.projects); test them on a copy with the flag on.
import fs from "node:fs";
const ext = tmp("cleantabs-projects-on");
fs.rmSync(ext, { recursive: true, force: true });
fs.cpSync(srcExt, ext, { recursive: true });
fs.writeFileSync(`${ext}/config.yaml`, fs.readFileSync(`${ext}/config.yaml`, "utf8").replace("projects: false", "projects: true"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(`<title>${u.searchParams.get("t") ?? u.pathname}</title><h1>${u.searchParams.get("t")}</h1>`);
}).listen(8766);

const titles = [
  "Kubernetes Helm chart values reference",
  "Deploying a Helm chart to a Kubernetes cluster",
  "Kubernetes Ingress controller configuration",
  "Cheap flights to Tokyo in April",
  "Best hotels in Shinjuku, Tokyo",
  "Tokyo travel itinerary: 7 days in Japan",
  "Easy sourdough bread recipe for beginners",
  "How to feed a sourdough starter",
  "Quarterly tax payment deadlines",
];
const ctx = await launch(ext, { width: 440, height: 900 });
let [sw] = ctx.serviceWorkers();
sw ??= await ctx.waitForEvent("serviceworker");
const id = new URL(sw.url()).host;
const errors = [];
const external = [];
// Count only requests that aren't the test pages themselves (which the browser loads, not cleantabs).
ctx.on("request", (r) => { const u = r.url(); if (!/^(chrome-extension:|data:|https?:\/\/(127\.0\.0\.1|localhost|www\.amazon\.com|slickdeals\.net)[:/])/.test(u)) external.push(u); });

// Fake shopping sites, served locally.
await ctx.route(/^http:\/\/(www\.amazon\.com|slickdeals\.net)\//, (route) => {
  const t = new URL(route.request().url()).searchParams.get("t");
  route.fulfill({ status: 200, contentType: "text/html", body: `<title>${t}</title>` });
});
for (const [host, t] of [["www.amazon.com", "Sony WH-1000XM5 Wireless Noise Canceling Headphones : Electronics"], ["slickdeals.net", "Instant Pot Duo 7-in-1 $59.99 + Free Shipping"]]) {
  const p = await ctx.newPage();
  await p.goto(`http://${host}/x?t=${encodeURIComponent(t)}`);
}
for (const [i, t] of titles.entries()) {
  const p = await ctx.newPage();
  await p.goto(`http://${i % 2 ? "localhost" : "127.0.0.1"}:8766/p${i}?t=${encodeURIComponent(t)}`);
}
await sleep(1500);
const panel = await ctx.newPage();
panel.on("pageerror", (e) => errors.push("panel: " + e.message));
panel.on("console", (m) => m.type() === "error" && errors.push("panel console: " + m.text()));
await panel.goto(`chrome-extension://${id}/src/ui/sidepanel/panel.html`);
await panel.click('nav button[data-view="project"]');
await panel.waitForSelector("#suggest-btn");
const t0 = Date.now();
await panel.click("#suggest-btn");
await panel.waitForFunction(() => !document.querySelector("#suggest-btn")?.disabled && document.querySelector("#suggest-btn")?.textContent === "Suggest groups", null, { timeout: 60000 });
console.log(`suggest took ${Date.now() - t0} ms`);
const sugs = await panel.$$eval(".suggestion", (els) => els.map((e) => ({ name: e.querySelector(".s-name-input")?.value ?? e.querySelector(".s-name")?.textContent, conf: e.querySelector(".conf").textContent, tabs: [...e.querySelectorAll(".row .title")].map((t) => t.textContent) })));
console.log("suggestions:", JSON.stringify(sugs, null, 1));
const warn = await panel.$$eval(".warning", (els) => els.map((e) => e.textContent));
if (warn.length) console.log("warnings:", warn);
await panel.screenshot({ path: `${out}/s2-suggestions.png`, fullPage: true });

// rename the first suggestion and accept it
const k8sCard = panel.locator(".suggestion", { hasText: "Kubernetes Ingress" });
await k8sCard.locator(".s-name-input").fill("K8s work");
await k8sCard.locator(".s-actions button.primary").click();
await sleep(1500);
const groups = await sw.evaluate(async () => (await chrome.tabGroups.query({})).map((g) => ({ id: g.id, title: g.title, color: g.color })));
console.log("native groups after accept:", JSON.stringify(groups));

// accept the rest
while (await panel.$(".suggestion .s-actions button.primary")) { await panel.click(".suggestion .s-actions button.primary"); await sleep(1200); }
const groups2 = await sw.evaluate(async () => Promise.all((await chrome.tabGroups.query({})).map(async (g) => ({ title: g.title, color: g.color, tabs: (await chrome.tabs.query({ groupId: g.id })).map((t) => t.title) }))));
console.log("all groups:", JSON.stringify(groups2, null, 1));

// user drags a tab out of the group in the tab strip -> should become Unsorted
const k8sTab = await sw.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.title.startsWith("Kubernetes Ingress")).id);
await sw.evaluate(async (tid) => chrome.tabs.ungroup(tid), k8sTab);
await sleep(1000);
// user renames a group in the tab strip -> project renamed
await sw.evaluate(async () => { const [g] = await chrome.tabGroups.query({ title: "K8s work" }); await chrome.tabGroups.update(g.id, { title: "Kubernetes" }); });
await sleep(1000);
await panel.reload();
await panel.click('nav button[data-view="project"]');
await panel.waitForSelector(".group-head");
await sleep(800);
const proj = await panel.$$eval(".group", (els) => els.map((e) => `${e.querySelector(".name").textContent} [${e.querySelector(".count").textContent}]: ${[...e.querySelectorAll(".row .title")].map((t) => t.textContent).join(" | ")}`));
console.log("projects view:", JSON.stringify(proj, null, 1));
await panel.screenshot({ path: `${out}/s2-projects.png`, fullPage: true });

// collapse / expand all
await panel.click("#collapse-all");
const collapsedN = await panel.$$eval(".group.collapsed", (e) => e.length);
const btn1 = await panel.textContent("#collapse-all");
await panel.screenshot({ path: `${out}/s2-collapsed.png` });
await panel.click("#collapse-all");
const collapsedN2 = await panel.$$eval(".group.collapsed", (e) => e.length);
console.log(`collapse all -> ${collapsedN} collapsed, button "${btn1}"; expand all -> ${collapsedN2} collapsed`);

// re-suggest: the dragged-out tab should NOT be suggested back to Kubernetes
await panel.click("#suggest-btn");
await panel.waitForFunction(() => document.querySelector("#suggest-btn")?.textContent === "Suggest groups", null, { timeout: 60000 });
const sugs2 = await panel.$$eval(".suggestion", (els) => els.map((e) => (e.querySelector(".s-name-input")?.value ?? e.querySelector(".s-name")?.textContent) + ": " + [...e.querySelectorAll(".row .title")].map((t) => t.textContent).join(" | ")));
console.log("suggestions after drag-out:", sugs2);

// open a new related tab -> should be suggested as "Add to Kubernetes"
const np = await ctx.newPage();
await np.goto(`http://127.0.0.1:8766/new?t=${encodeURIComponent("Kubernetes pod autoscaling with Helm")}`);
await panel.bringToFront();
await sleep(500);
await panel.click("#suggest-btn");
await panel.waitForFunction(() => document.querySelector("#suggest-btn")?.textContent === "Suggest groups", null, { timeout: 60000 });
const sugs3 = await panel.$$eval(".suggestion", (els) => els.map((e) => (e.querySelector(".s-name-input")?.value ?? e.querySelector(".s-name")?.textContent) + ": " + [...e.querySelectorAll(".row .title")].map((t) => t.textContent).join(" | ")));
console.log("suggestions after new tab:", sugs3);

// windows view: open a second window with two tabs
await sw.evaluate(async () => {
  const w = await chrome.windows.create({ url: "http://127.0.0.1:8766/w1?t=Second%20window%20page%20one" });
  await chrome.tabs.create({ windowId: w.id, url: "http://localhost:8766/w2?t=Second%20window%20page%20two" });
});
await sleep(1500);
await panel.bringToFront();
await panel.click('nav button[data-view="window"]');
await sleep(800);
console.log("windows view:", await panel.$$eval(".group", (els) => els.map((e) => `${e.querySelector(".name").textContent} [${e.querySelector(".count").textContent}]`)));
await panel.screenshot({ path: `${out}/s3-windows.png`, fullPage: true });

// project time + stats
const stats = await ctx.newPage();
stats.on("pageerror", (e) => errors.push("stats: " + e.message));
await stats.setViewportSize({ width: 900, height: 800 });
const k8 = await sw.evaluate(async () => (await chrome.tabs.query({})).find((t) => t.title.startsWith("Deploying")).id);
await sw.evaluate(async (tid) => chrome.tabs.update(tid, { active: true }), k8);
await sleep(4000);
await stats.goto(`chrome-extension://${id}/src/ui/stats/stats.html`);
await sleep(1500);
console.log("stats projects:", (await stats.textContent("#projects")).replace(/\s+/g, " "));
await stats.screenshot({ path: `${out}/s2-stats.png` });

console.log("external requests:", external.length ? external : "none");
console.log("errors:", errors.length ? errors : "none");
await ctx.close(); srv.close();
