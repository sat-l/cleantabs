import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { launch, tmp, checker } from "./browser.mjs";
const ext = path.resolve(process.argv[2] ?? ".");
const out = process.argv[3] ?? tmp("cleantabs-e2e");
fs.mkdirSync(out, { recursive: true });
const t = checker("e2e (step 1)");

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
t.ok(info.focused && info.idle === "active", "window focused and user active");
t.ok(info.cur?.url === "http://127.0.0.1:8765/a", "the active tab is being timed");
t.ok(Array.isArray(info.warn) && info.warn.length === 0, "config.yaml loads without warnings");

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
t.ok(after.log.some((l) => l.startsWith("localhost ") && parseFloat(l.split(" ").at(-1)) >= 1800), "time on localhost was added to today's log");
t.ok(after.notes.some((n) => n.startsWith("stats|domain|localhost|")), "crossing 30 minutes on a domain shows the stats notification");
t.ok(Object.values(after.alerts).some((a) => a["domain:localhost"] === 30), "the crossing is recorded so it fires once");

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
t.ok(/Never viewed/.test(staleText) && staleText.includes("/b") && !staleText.includes("/docs"), "the never-viewed tab is listed as stale, others are not");
await panel.screenshot({ path: `${out}/panel-stale.png` });
// park the stale tab
await panel.locator("#list input[type=checkbox]").first().check();
await panel.locator("#toolbar button", { hasText: "Park" }).click();
await panel.waitForTimeout(800);
await panel.click('nav button[data-view="parked"]'); await panel.waitForTimeout(400);
const parkedText = await panel.locator("#list").innerText();
console.log("parked view:", parkedText.replace(/\n/g, " | "));
t.ok(parkedText.includes("/b") && /parked just now/.test(parkedText), "parking moves the tab to the Parked view");
t.ok(!(await sw.evaluate(async () => (await chrome.tabs.query({})).map((x) => x.url))).includes("http://127.0.0.1:8765/b"), "parking closes the browser tab");
await panel.screenshot({ path: `${out}/panel-parked.png` });
// reopen it
await panel.locator("#list .row").first().click(); await panel.waitForTimeout(800);
const reopened = await sw.evaluate(async () => (await chrome.tabs.query({})).map((x) => x.url));
console.log("tabs after reopen:", reopened.join(", "));
t.ok(reopened.includes("http://127.0.0.1:8765/b"), "clicking a parked tab reopens it");
const recB = await helper.evaluate(async () => {
  const { db } = await import("/src/lib/db.js");
  return (await db.all("tabs")).filter((r) => r.url === "http://127.0.0.1:8765/b").map((r) => r.status);
});
t.ok(JSON.stringify(recB) === '["open"]', `reopened tab has exactly one open record (${JSON.stringify(recB)})`);

// close a tab from the panel
await panel.click('nav button[data-view="domain"]'); await panel.waitForTimeout(400);
const docsRow = panel.locator(".row", { hasText: "/docs" });
await docsRow.hover();
await docsRow.locator("button.close").click();
await panel.waitForTimeout(800);
const afterClose = await helper.evaluate(async () => {
  const { db } = await import("/src/lib/db.js");
  return { tabs: (await chrome.tabs.query({})).map((x) => x.url), status: (await db.all("tabs")).filter((r) => r.url.endsWith("/docs")).map((r) => r.status) };
});
t.ok(!afterClose.tabs.includes("http://localhost:8765/docs") && afterClose.status.includes("closed") && !afterClose.status.includes("open"), "the close button closes the tab and marks it closed");

const stats = await ctx.newPage();
stats.on("pageerror", (e) => errors.push("stats: " + e.message));
await stats.setViewportSize({ width: 900, height: 700 });
await stats.goto(`chrome-extension://${id}/src/ui/stats/stats.html?focus=domain:localhost`);
await stats.waitForTimeout(1200);
const statsText = await stats.locator(".wrap").innerText();
console.log("stats:", statsText.slice(0, 300).replace(/\n/g, " | "));
t.ok(statsText.includes("You've spent 30m on localhost today."), "stats page focused on a domain (as the notification opens it) explains why");
t.ok(/Top site\s*localhost/.test(statsText), "stats page shows the top site");
await stats.screenshot({ path: `${out}/stats.png` });

console.log("errors:", errors.length ? errors : "none");
t.ok(errors.length === 0, "no errors in the service worker, panel or stats page");
await ctx.close(); srv.close();
t.done();
