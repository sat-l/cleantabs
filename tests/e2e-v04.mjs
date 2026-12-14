// v0.4: projects off by default, Windows default view, per-tab Park button, domain -> own window, stats charts.
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { launch, tmp, checker } from "./browser.mjs";
const ext = path.resolve(process.argv[2] ?? ".");
const out = process.argv[3] ?? tmp("cleantabs-e2e");
fs.mkdirSync(out, { recursive: true });
const t = checker("e2e (v0.4)");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  res.setHeader("content-type", "text/html");
  res.end(`<title>${u.searchParams.get("t")}</title>`);
}).listen(8768);
const ctx = await launch(ext, { width: 440, height: 760 });
let [sw] = ctx.serviceWorkers();
sw ??= await ctx.waitForEvent("serviceworker");
const id = new URL(sw.url()).host;
const errors = [];
const pages = [["127.0.0.1", "Docs A"], ["localhost", "Mail"], ["127.0.0.1", "Docs B"], ["localhost", "Calendar"], ["127.0.0.1", "Docs C"]];
for (const [h, t] of pages) { const p = await ctx.newPage(); await p.goto(`http://${h}:8768/${t.replace(" ", "")}?t=${encodeURIComponent(t)}`); }
await sleep(1000);
const panel = await ctx.newPage();
panel.on("pageerror", (e) => errors.push("panel: " + e.message));
await panel.goto(`chrome-extension://${id}/src/ui/sidepanel/panel.html`);
await sleep(1200);
const nav = await panel.$$eval("nav button", (b) => b.map((x) => x.textContent.trim() + (x.classList.contains("active") ? "*" : "")));
console.log("nav:", nav.join(" | "));
t.ok(nav[0] === "Windows*" || nav.some((n) => /^Windows\*$/.test(n)), "Windows is the default view");
t.ok(!nav.some((n) => /^Projects/.test(n)), "no Projects tab while features.projects is false");
t.ok((await panel.$$eval("select.move", (s) => s.length)) === 0, "no Move-to menus while projects are off");
await panel.screenshot({ path: `${out}/v04-windows.png` });

// park a single tab via its icon
const before = await panel.$$eval(".row", (r) => r.length);
const row = panel.locator(".row", { hasText: "Mail" });
await row.hover();
await row.locator("button.park").click();
await sleep(800);
const parked = await panel.textContent("#parked-count");
const afterPark = await panel.$$eval(".row", (r) => r.length);
console.log(`park icon: rows ${before} -> ${afterPark}, parked badge "${parked}"`);
t.ok(afterPark === before - 1 && parked === "1", "the per-tab Park icon parks one tab");

// domain -> own window
await panel.click('nav button[data-view="domain"]');
await sleep(400);
const head = panel.locator(".group-head", { hasText: "127.0.0.1" });
await head.hover();
await head.locator("button", { hasText: "Own window" }).click();
await sleep(1200);
const wins = await sw.evaluate(async () => (await chrome.windows.getAll({ populate: true })).map((w) => w.tabs.map((t) => t.title).join(", ")));
console.log("windows after Own window:", JSON.stringify(wins));
t.ok(wins.some((w) => w.split(", ").sort().join() === "Docs A,Docs B,Docs C"), "Own window moves all of a domain's tabs into one new window");
await panel.click('nav button[data-view="window"]');
await sleep(600);
console.log("windows view:", await panel.$$eval(".group .name", (n) => n.map((x) => x.textContent)));
console.log("row classes:", await panel.$$eval(".row", (r) => r.map((x) => x.className + ":" + x.querySelector(".title").textContent + ":" + getComputedStyle(x.querySelector(".title")).fontWeight)));
await panel.screenshot({ path: `${out}/v04-windows-after.png` });

// stats: seed a realistic day so the charts have something to show
await panel.evaluate(async () => {
  const { db } = await import("/src/lib/db.js");
  const { dayKey } = await import("/src/lib/util.js");
  const { getConfig } = await import("/src/lib/config.js");
  const { config } = await getConfig();
  const day = dayKey(Date.now(), config);
  const M = 60000;
  const seed = [
    ["https://github.com/acme/api/pull/42", "github.com", "Fix auth refresh by sam · Pull Request #42", { 9: 25, 10: 40, 11: 12, 14: 30, 15: 22 }],
    ["https://mail.google.com/mail/u/0/", "mail.google.com", "Inbox (12)", { 8: 18, 9: 6, 13: 10, 17: 8 }],
    ["https://docs.google.com/document/d/x", "docs.google.com", "Q1 planning notes", { 10: 15, 11: 35, 16: 20 }],
    ["https://www.youtube.com/watch?v=1", "youtube.com", "Kubernetes in 100 seconds", { 12: 14, 20: 26 }],
    ["https://www.amazon.com/dp/B0", "amazon.com", "Sony WH-1000XM5 Headphones", { 21: 9 }],
    ["https://slickdeals.net/f/1", "slickdeals.net", "Instant Pot Duo $59", { 21: 6 }],
    ["https://stackoverflow.com/q/1", "stackoverflow.com", "How to debounce in JS", { 14: 7, 15: 5 }],
    ["https://news.ycombinator.com/", "news.ycombinator.com", "Hacker News", { 13: 9 }],
  ];
  for (const [url, domain, title, hrs] of seed) {
    const hours = Object.fromEntries(Object.entries(hrs).map(([h, m]) => [h, m * M]));
    await db.put("timelog", { day, url, domain, title, projectId: null, activeMs: Object.values(hours).reduce((a, b) => a + b, 0), hours });
  }
  const y = new Date(Date.now() - 86400e3);
  for (let i = 1; i <= 6; i++) {
    const d = dayKey(Date.now() - i * 86400e3, config);
    await db.put("timelog", { day: d, url: "https://github.com/x", domain: "github.com", title: "x", projectId: null, activeMs: (40 + ((i * 37) % 90)) * M, hours: {} });
    await db.put("timelog", { day: d, url: "https://mail.google.com/x", domain: "mail.google.com", title: "x", projectId: null, activeMs: (20 + ((i * 23) % 40)) * M, hours: {} });
  }
});
const stats = await ctx.newPage();
stats.on("pageerror", (e) => errors.push("stats: " + e.message));
await stats.setViewportSize({ width: 1100, height: 1000 });
await stats.goto(`chrome-extension://${id}/src/ui/stats/stats.html`);
await sleep(1500);
// Today's seeded log adds up to 5h 17m (plus any real time the test itself accrued, under a minute).
const hero = await stats.textContent("#hero-value");
t.ok(/^5h 1[78]m$/.test(hero), `today's total matches the time log (${hero})`);
t.ok((await stats.$$eval("#domains .bar-row", (r) => r.length)) >= 8, "every domain gets a bar");
t.ok((await stats.textContent("#kpis")).includes("github.com"), "top site is github.com");
t.ok((await stats.$$eval("#activity svg .hit", (r) => r.length)) === 24, "hourly chart has 24 columns");
await stats.screenshot({ path: `${out}/v04-stats-today.png`, fullPage: true });
await stats.click('#ranges button[data-range="last7"]');
await sleep(1000);
await stats.screenshot({ path: `${out}/v04-stats-week.png`, fullPage: true });
await stats.hover("#activity svg .hit:nth-of-type(3)");
const tipText = await stats.textContent("#tip");
console.log("tooltip:", tipText);
t.ok(/\d/.test(tipText ?? ""), "chart tooltip shows a value");
const weekHero = await stats.textContent("#hero-value");
t.ok(weekHero !== "0s", `last-7-days total is shown (${weekHero})`);
await stats.emulateMedia({ colorScheme: "dark" });
await stats.screenshot({ path: `${out}/v04-stats-dark.png`, fullPage: true });
t.ok(await stats.$eval("#projects-card", (e) => e.hidden), "projects card is hidden while projects are off");
console.log("errors:", errors.length ? errors : "none");
t.ok(errors.length === 0, "no errors in the panel or stats page");
await ctx.close(); srv.close();
t.done();
