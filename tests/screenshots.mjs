// Regenerates the README screenshots with made-up sites (all pages are served locally by the test).
// Usage: node tests/screenshots.mjs <extension-folder> <output-folder>
import { launch } from "./browser.mjs";
const [ext, out] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctx = await launch(ext, { width: 400, height: 640 });
const COLORS = ["#24292f", "#1a73e8", "#ea4335", "#ff0000", "#ff9900", "#2b6cb0", "#f48024", "#5f6368", "#0a66c2"];
await ctx.route(/^https?:\/\//, (route) => {
  const u = new URL(route.request().url());
  const t = u.searchParams.get("t") ?? u.hostname;
  const c = COLORS[[...u.hostname].reduce((a, ch) => a + ch.charCodeAt(0), 0) % COLORS.length];
  const icon = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="${c}"/><text x="8" y="12" font-size="10" font-family="Arial" font-weight="bold" fill="white" text-anchor="middle">${u.hostname.replace("www.", "")[0].toUpperCase()}</text></svg>`)}`;
  route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: `<title>${t}</title><link rel="icon" href="${icon}"><h1>${t}</h1>` });
});
let [sw] = ctx.serviceWorkers();
sw ??= await ctx.waitForEvent("serviceworker");
const id = new URL(sw.url()).host;
const win1 = [
  ["https://github.com/acme/api/pull/42", "Fix token refresh race · Pull Request #42 · acme/api"],
  ["https://github.com/acme/api/issues/38", "Login loops after password reset · Issue #38"],
  ["https://docs.google.com/document/d/1", "Q1 planning notes - Google Docs"],
  ["https://mail.google.com/mail/u/0/", "Inbox (12) - Gmail"],
  ["https://stackoverflow.com/questions/1", "How to debounce a function in JavaScript? - Stack Overflow"],
  ["https://www.youtube.com/watch?v=1", "Kubernetes explained in 15 minutes - YouTube"],
];
const win2 = [
  ["https://www.amazon.com/dp/B0", "Sony WH-1000XM5 Wireless Headphones : Amazon.com"],
  ["https://slickdeals.net/f/1", "Instant Pot Duo 7-in-1 $59.99 - Slickdeals.net"],
  ["https://www.amazon.com/dp/B1", "Anker USB-C Charger 100W : Amazon.com"],
];
for (const [u, t] of win1) { const p = await ctx.newPage(); await p.goto(`${u}${u.includes("?") ? "&" : "?"}t=${encodeURIComponent(t)}`); }
for (const [u, t] of win2) { const p = await ctx.newPage(); await p.goto(`${u}?t=${encodeURIComponent(t)}`); }
await sleep(800);
// move the shopping tabs into their own window
await sw.evaluate(async () => {
  const tabs = (await chrome.tabs.query({})).filter((t) => /amazon|slickdeals/.test(t.url));
  const w = await chrome.windows.create({ tabId: tabs[0].id });
  await chrome.tabs.move(tabs.slice(1).map((t) => t.id), { windowId: w.id, index: -1 });
});
await sleep(1500);
// close the blank first tab
await sw.evaluate(async () => { for (const t of await chrome.tabs.query({ url: "about:blank" })) await chrome.tabs.remove(t.id); });
if (process.env.DEBUG) console.log(await sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => `${t.title} | ${t.url.slice(0, 60)}`)));
const panel = await ctx.newPage();
await panel.goto(`chrome-extension://${id}/src/ui/sidepanel/panel.html`);
// pretend one tab was opened long ago and never looked at, so the Stale view has something in it
await panel.evaluate(async () => {
  const { db } = await import("/src/lib/db.js");
  const recs = (await db.all("tabs")).filter((r) => r.url.includes("stackoverflow") || r.url.includes("issues/38"));
  for (const r of recs) await db.put("tabs", { ...r, createdAt: Date.now() - 2 * 86400e3, lastLoadedAt: Date.now() - 2 * 86400e3, lastActivatedAt: r.url.includes("issues") ? Date.now() - 2 * 86400e3 : null, activationCount: r.url.includes("issues") ? 1 : 0 });
  const { dayKey } = await import("/src/lib/util.js");
  const { getConfig } = await import("/src/lib/config.js");
  const { config } = await getConfig();
  const M = 60000;
  const seed = [
    ["https://github.com/acme/api/pull/42", "github.com", "Fix token refresh race · Pull Request #42", { 9: 25, 10: 40, 11: 12, 14: 30, 15: 22 }],
    ["https://mail.google.com/mail/u/0/", "mail.google.com", "Inbox (12) - Gmail", { 8: 18, 9: 6, 13: 10, 17: 8 }],
    ["https://docs.google.com/document/d/1", "docs.google.com", "Q1 planning notes - Google Docs", { 10: 15, 11: 35, 16: 20 }],
    ["https://www.youtube.com/watch?v=1", "youtube.com", "Kubernetes explained in 15 minutes", { 12: 14, 20: 26 }],
    ["https://www.amazon.com/dp/B0", "amazon.com", "Sony WH-1000XM5 Wireless Headphones", { 21: 9 }],
    ["https://slickdeals.net/f/1", "slickdeals.net", "Instant Pot Duo 7-in-1 $59.99", { 21: 6 }],
    ["https://stackoverflow.com/questions/1", "stackoverflow.com", "How to debounce a function in JavaScript?", { 14: 7, 15: 5 }],
  ];
  const day = dayKey(Date.now(), config);
  for (const [url, domain, title, hrs] of seed) {
    const hours = Object.fromEntries(Object.entries(hrs).map(([h, m]) => [h, m * M]));
    await db.put("timelog", { day, url, domain, title, projectId: null, activeMs: Object.values(hours).reduce((a, b) => a + b, 0), hours });
  }
});
await panel.evaluate(() => localStorage.clear());
await panel.reload();
await sleep(1500);
await panel.screenshot({ path: `${out}/panel-windows.png` });
await panel.click('nav button[data-view="domain"]'); await sleep(500);
const head = panel.locator(".group-head", { hasText: "github.com" });
await head.hover();
const row = panel.locator(".row", { hasText: "Q1 planning" });
await panel.screenshot({ path: `${out}/panel-domain.png` });
await panel.click('nav button[data-view="stale"]'); await sleep(500);
await panel.screenshot({ path: `${out}/panel-stale.png` });
const stats = await ctx.newPage();
await stats.setViewportSize({ width: 1100, height: 900 });
await stats.goto(`chrome-extension://${id}/src/ui/stats/stats.html`);
await sleep(1500);
await stats.screenshot({ path: `${out}/stats.png`, fullPage: true });
await ctx.close();
console.log("screenshots written to", out);
