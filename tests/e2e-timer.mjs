// Issue #2: the active tab is highlighted in the side panel with a live timer of today's active
// time on it; no other row shows a timer.
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { launch, tmp, checker } from "./browser.mjs";
const ext = path.resolve(process.argv[2] ?? ".");
const out = process.argv[3] ?? tmp("cleantabs-e2e");
fs.mkdirSync(out, { recursive: true });
const t = checker("e2e (active tab timer)");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  res.setHeader("content-type", "text/html");
  res.end(`<title>${u.searchParams.get("t")}</title>`);
}).listen(8769);
const ctx = await launch(ext, { width: 440, height: 600 });
let [sw] = ctx.serviceWorkers();
sw ??= await ctx.waitForEvent("serviceworker");
const id = new URL(sw.url()).host;
const errors = [];
for (const name of ["Alpha", "Beta", "Gamma"]) { const p = await ctx.newPage(); await p.goto(`http://127.0.0.1:8769/${name}?t=${name}`); }
await sleep(800);

// The panel runs as a page here; tab activation is driven from the service worker. Without a
// tracked active tab in its own window, the panel highlights the tab the worker is counting.
const panel = await ctx.newPage();
panel.on("pageerror", (e) => errors.push("panel: " + e.message));
await panel.goto(`chrome-extension://${id}/src/ui/sidepanel/panel.html`);
await sleep(800);

async function activate(title) {
  await sw.evaluate(async (title) => {
    const [tab] = await chrome.tabs.query({ title });
    await chrome.tabs.update(tab.id, { active: true });
    // Headless windows don't report focus reliably; point the counter at the tab directly.
    await chrome.storage.session.set({ current: { tabId: tab.id, url: tab.url, domain: "127.0.0.1", title: tab.title, projectId: null, since: Date.now() } });
  }, title);
}
const timers = () => panel.$$eval(".live-timer", (ts) => ts.map((x) => ({ row: x.closest(".row").querySelector(".title").textContent, text: x.textContent, paused: x.classList.contains("paused"), current: x.closest(".row").classList.contains("current") })));

// seed some time already spent on Beta today
await panel.evaluate(async () => {
  const { db } = await import("/src/lib/db.js");
  const { dayKey } = await import("/src/lib/util.js");
  const { getConfig } = await import("/src/lib/config.js");
  const { config } = await getConfig();
  const [tab] = await chrome.tabs.query({ title: "Beta" });
  await db.put("timelog", { day: dayKey(Date.now(), config), url: tab.url, domain: "127.0.0.1", title: "Beta", projectId: null, activeMs: 5 * 60e3, hours: {} });
});
await activate("Beta");
await panel.reload();
await sleep(1200);
let ts = await timers();
console.log("timers:", JSON.stringify(ts));
t.ok(ts.length === 1, "exactly one row shows a timer");
t.ok(ts[0]?.row === "Beta" && ts[0].current, "the timer is on the active tab's highlighted row");
t.ok(/^5:0\d$/.test(ts[0]?.text ?? ""), `timer starts from today's saved time (${ts[0]?.text})`);
t.ok(!ts[0]?.paused, "timer is live while the tab is being counted");
const first = ts[0]?.text;
await sleep(2200);
ts = await timers();
t.ok(ts[0]?.text !== first, `timer ticks without a refresh (${first} -> ${ts[0]?.text})`);
const style = await panel.$eval(".row.current", (r) => getComputedStyle(r).boxShadow);
t.ok(style && style !== "none", "active row has the accent bar");
const betaMeta = await panel.$eval(".row.current .meta", (m) => m.textContent);
t.ok(!/today/.test(betaMeta), "active row doesn't repeat today's time in its meta line");
await panel.screenshot({ path: `${out}/timer-active.png` });
await panel.emulateMedia({ colorScheme: "dark" });
await panel.screenshot({ path: `${out}/timer-active-dark.png` });
await panel.emulateMedia({ colorScheme: "light" });

// switch tabs: highlight and timer follow
await activate("Gamma");
await sleep(1200); // no reload: the panel follows the change on its own
ts = await timers();
console.log("after switch:", JSON.stringify(ts));
t.ok(ts.length === 1 && ts[0].row === "Gamma", "timer moves to the newly active tab");

// idle: nothing is counted -> timer shows paused
await sw.evaluate(() => chrome.storage.session.set({ current: null }));
await sleep(1500);
ts = await timers();
console.log("idle:", JSON.stringify(ts));
t.ok(ts.length === 1 && ts[0].paused, "with nothing being counted the timer shows as paused");

console.log("errors:", errors.length ? errors : "none");
t.ok(errors.length === 0, "no errors in the panel");
await ctx.close(); srv.close();
t.done();
