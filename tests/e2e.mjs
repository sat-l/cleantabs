import http from "node:http";
import { launch, tmp } from "./browser.mjs";
const ext = process.argv[2];
const out = process.argv[3];

const srv = http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(`<title>Page ${req.headers.host} ${req.url}</title><h1>${req.url}</h1>`);
}).listen(8765);

const ctx = await launch(ext, { width: 420, height: 720 });
let [sw] = ctx.serviceWorkers();
sw ??= await ctx.waitForEvent("serviceworker");
const id = new URL(sw.url()).host;
const errors = [];
sw.on("console", (m) => m.type() === "error" && errors.push("sw: " + m.text()));

const pages = [];
for (const u of ["http://127.0.0.1:8765/a", "http://127.0.0.1:8765/b", "http://localhost:8765/docs"]) {
  const p = await ctx.newPage(); await p.goto(u); pages.push(p);
}
await pages[0].bringToFront();
await new Promise((r) => setTimeout(r, 2500));

const info = await sw.evaluate(async () => {
  const idle = await chrome.idle.queryState(60);
  const win = await chrome.windows.getLastFocused();
  const cur = (await chrome.storage.session.get("current")).current;
  const warn = (await chrome.storage.session.get("configWarnings")).configWarnings;
  return { idle, focused: win.focused, cur, warn };
});
console.log("state:", JSON.stringify(info));

// Make an old never-viewed tab and a long-unused tab, and push 29.9 min onto localhost today.
const helper = await ctx.newPage();
await helper.goto(`chrome-extension://${id}/icons/icon16.png`);
const res = await helper.evaluate(async () => {
  const { db } = await import("/src/lib/db.js");
  const { dayKey } = await import("/src/lib/util.js");
  const { getConfig } = await import("/src/lib/config.js");
  const { config } = await getConfig();
  const recs = (await db.all("tabs")).filter((r) => r.status === "open");
  const b = recs.find((r) => r.url.endsWith("/b"));
  await db.put("tabs", { ...b, createdAt: Date.now() - 3 * 3600e3, activationCount: 0, lastActivatedAt: null, lastLoadedAt: Date.now() - 3 * 3600e3 });
  const day = dayKey(Date.now(), config);
  await db.put("timelog", { day, url: "http://localhost:8765/docs", domain: "localhost", title: "Docs", projectId: null, activeMs: 29.95 * 60000 });
  return recs.map((r) => `${r.domain} ${r.url} act=${r.activationCount}`);
});
console.log("records:", res);

await pages[2].bringToFront();
await new Promise((r) => setTimeout(r, 6000));
await pages[0].bringToFront(); // commit time on localhost -> crosses 30 min
await new Promise((r) => setTimeout(r, 1500));
const after = await helper.evaluate(async () => {
  const { db } = await import("/src/lib/db.js");
  const log = await db.all("timelog");
  const alerts = await chrome.storage.local.get(null);
  const notes = await chrome.notifications.getAll();
  return { log: log.map((l) => `${l.domain} ${l.url} ${(l.activeMs / 1000).toFixed(1)}s`), alerts, notes: Object.keys(notes) };
});
console.log("after:", JSON.stringify(after, null, 1));

const panel = await ctx.newPage();
panel.on("pageerror", (e) => errors.push("panel: " + e.message));
await panel.goto(`chrome-extension://${id}/src/ui/sidepanel/panel.html`);
await panel.waitForTimeout(1200);
await panel.screenshot({ path: `${out}/panel-domain.png` });
await panel.click('nav button[data-view="recency"]'); await panel.waitForTimeout(400);
await panel.screenshot({ path: `${out}/panel-recency.png` });
await panel.click('nav button[data-view="stale"]'); await panel.waitForTimeout(400);
const staleText = await panel.locator("#list").innerText();
console.log("stale view:", staleText.replace(/\n/g, " | "));
await panel.screenshot({ path: `${out}/panel-stale.png` });
// park the stale tab
await panel.locator("#list input[type=checkbox]").first().check();
await panel.locator("#toolbar button", { hasText: "Park" }).click();
await panel.waitForTimeout(800);
await panel.click('nav button[data-view="parked"]'); await panel.waitForTimeout(400);
console.log("parked view:", (await panel.locator("#list").innerText()).replace(/\n/g, " | "));
await panel.screenshot({ path: `${out}/panel-parked.png` });
// reopen it
await panel.locator("#list .row").first().click(); await panel.waitForTimeout(800);
console.log("tabs after reopen:", (await sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => t.url))).join(", "));

const stats = await ctx.newPage();
stats.on("pageerror", (e) => errors.push("stats: " + e.message));
await stats.setViewportSize({ width: 900, height: 700 });
await stats.goto(`chrome-extension://${id}/src/ui/stats/stats.html?focus=domain:localhost`);
await stats.waitForTimeout(1200);
console.log("stats:", (await stats.locator(".wrap").innerText()).slice(0, 300).replace(/\n/g, " | "));
await stats.screenshot({ path: `${out}/stats.png` });

console.log("errors:", errors.length ? errors : "none");
await ctx.close(); srv.close();
