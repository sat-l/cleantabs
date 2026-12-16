import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";
import nodePath from "node:path";
// Repo root: first argument, or the folder above tests/. Made absolute so `node tests/unit.mjs .` works.
const rootDir = nodePath.resolve(process.argv[2] && !process.argv[2].startsWith("-") ? process.argv[2] : fileURLToPath(new URL("..", import.meta.url)));
const root = pathToFileURL(rootDir).href;
const yamlText = (await import("node:fs")).readFileSync(rootDir + "/config.yaml", "utf8");
globalThis.chrome = { runtime: { getURL: (p) => p } };
let body = yamlText;
globalThis.fetch = async () => ({ text: async () => body });
const { loadConfig, parseDuration } = await import(root + "/src/lib/config.js");
const { groupByRecency, findStale, groupByDomain } = await import(root + "/src/lib/views.js");
const { dayKey, inQuietHours, domainOf } = await import(root + "/src/lib/util.js");

assert.equal(parseDuration("10m"), 600000);
assert.equal(parseDuration("1d"), 86400000);
assert.equal(parseDuration("abc"), null);

let { config, warnings } = await loadConfig();
assert.deepEqual(warnings, [], "shipped config.yaml should load cleanly: " + warnings.join("; "));
assert.equal(config.stats.auto_open.threshold_min, 30);
assert.equal(config.ai.model, "all-MiniLM-L6-v2");

body = "stale:\n  inactive_after: soon\nbogus: 1\ntracking:\n  idle_threshold_sec: '60'\n";
({ config: config, warnings } = await loadConfig());
assert.equal(config.stale.inactive_after, "1d");
assert.equal(warnings.length, 3, warnings.join("\n"));
body = ": : bad yaml [";
({ warnings } = await loadConfig());
assert.match(warnings[0], /could not be read/);
body = yamlText;
({ config } = await loadConfig());

assert.equal(domainOf("https://www.github.com/x"), "github.com");
assert.equal(dayKey(new Date(2026, 11, 14, 3, 0).getTime(), config), "2026-12-13"); // before 04:00 counts as previous day
assert.equal(dayKey(new Date(2026, 11, 14, 5, 0).getTime(), config), "2026-12-14");
assert.ok(inQuietHours(new Date(2026, 0, 1, 23, 0).getTime(), { start: "22:00", end: "07:00" }));
assert.ok(!inQuietHours(new Date(2026, 0, 1, 12, 0).getTime(), { start: "22:00", end: "07:00" }));

const now = Date.now(), M = 60000;
const rec = (id, domain, ageMin, activated, extra = {}) => ({ id, tabId: id, url: `https://${domain}/${id}`, domain, createdAt: now - ageMin * M, lastLoadedAt: now - ageMin * M, lastActivatedAt: activated == null ? null : now - activated * M, activationCount: activated == null ? 0 : 1, ...extra });
const recs = [rec(1, "a.com", 5, 5), rec(2, "a.com", 30, 30), rec(3, "b.com", 200, null), rec(4, "b.com", 3000, 2000), rec(5, "c.com", 3000, 3), rec(6, "d.com", 90, null)];
const rg = groupByRecency(recs, config, now);
assert.deepEqual(rg.map((g) => [g.name, g.items.map((r) => r.id)]), [["Last 10m", [5, 1]], ["Last 1h", [2]], ["Last 6h", [6, 3]], ["Older than 1d", [4]]]);
assert.deepEqual(groupByDomain(recs).map((g) => g.name), ["a.com", "b.com", "c.com", "d.com"]);

const live = new Map(recs.map((r) => [r.tabId, { id: r.tabId, active: false, pinned: r.id === 6, audible: false }]));
let st = findStale(recs, live, config, {}, now);
assert.deepEqual(st.map((g) => g.items.map((r) => r.id)), [[3], [4]]); // 6 is pinned
st = findStale(recs, live, config, { "https://b.com/3": now + M }, now);
assert.deepEqual(st.map((g) => g.items.map((r) => r.id)), [[4]]);
console.log("unit tests passed");

// ---------- step 2: tokenizer + clustering ----------
const { WordPiece } = await import(root + "/src/ai/tokenizer.js");
const fs = await import("node:fs");
const vocabPath = rootDir + "/models/all-MiniLM-L6-v2/vocab.txt";
if (fs.existsSync(vocabPath)) {
  const wp = new WordPiece(fs.readFileSync(vocabPath, "utf8"));
  const ids = wp.encode("Hello, World! unaffable");
  const inv = new Map([...wp.vocab].map(([k, v]) => [v, k]));
  assert.deepEqual(ids.map((i) => inv.get(i)), ["[CLS]", "hello", ",", "world", "!", "una", "##ffa", "##ble", "[SEP]"]);
  assert.equal(wp.encode("Café résumé")[1], wp.vocab.get("cafe"));
}
const { agglomerate, buildSuggestions, nameCluster, urlPrefix } = await import(root + "/src/ai/cluster.js");
const unit = (arr) => { const v = Float32Array.from(arr); const n = Math.hypot(...v); return v.map((x) => x / n); };
const vA = [unit([1, 0.1, 0]), unit([0.95, 0.2, 0]), unit([0.9, 0, 0.1])];
const vB = [unit([0, 1, 0.1]), unit([0.1, 0.9, 0])];
const vC = [unit([0, 0, 1])];
const cl = agglomerate([...vA, ...vB, ...vC], 0.55).map((c) => c.members.sort());
assert.deepEqual(cl.sort((a, b) => a[0] - b[0]), [[0, 1, 2], [3, 4], [5]]);
const mk = (id, title, domain, vec, url) => ({ id, title, domain, url: url ?? `https://${domain}/${id}`, vec });
const items = [
  mk("a1", "Kubernetes helm chart values", "github.com", vA[0]), mk("a2", "Helm chart docs Kubernetes", "helm.sh", vA[1]), mk("a3", "Kubernetes ingress helm", "k8s.io", vA[2]),
  mk("b1", "Flight to Tokyo", "kayak.com", vB[0]), mk("b2", "Tokyo hotels", "booking.com", vB[1]),
  mk("c1", "Random news", "news.com", vC[0], "https://news.com/world/1"),
];
assert.match(nameCluster(items.slice(0, 3), items), /Helm|Kubernetes/);
let sug = buildSuggestions(items, [], new Map(), items, { threshold: 0.55, minSize: 2, dismissed: new Set() });
assert.deepEqual(sug.map((s) => [s.kind, s.items.map((i) => i.id).sort()]), [["new", ["a1", "a2", "a3"]], ["new", ["b1", "b2"]]]);
// existing project + feedback
const proj = [{ id: "P", name: "Trip", members: [{ vec: vB[0] }] }];
const fb = new Map([["https://news.com/world/9", { projectId: "P", prefix: urlPrefix("https://news.com/world/9") }]]);
sug = buildSuggestions([items[4], items[5]], proj, fb, items, { threshold: 0.55, minSize: 2, dismissed: new Set() });
assert.deepEqual(sug.map((s) => [s.kind, s.projectId, s.items.map((i) => i.id).sort()]), [["add", "P", ["b2", "c1"]]]);
// dismissed suggestions stay away
const sig = buildSuggestions(items, [], new Map(), items, { threshold: 0.55, minSize: 2, dismissed: new Set() })[1].sig;
sug = buildSuggestions(items, [], new Map(), items, { threshold: 0.55, minSize: 2, dismissed: new Set([sig]) });
assert.equal(sug.length, 1);
console.log("step 2 unit tests passed");

// ---------- windows view ----------
const { groupByWindow } = await import(root + "/src/lib/views.js");
{
  const recs = [{ id: "1", tabId: 1, domain: "a.com" }, { id: "2", tabId: 2, domain: "b.com", projectId: "P" }, { id: "3", tabId: 3, domain: "b.com", projectId: "P" }];
  const live = new Map([[1, { windowId: 10, index: 0 }], [2, { windowId: 20, index: 1 }], [3, { windowId: 20, index: 0 }]]);
  const g = groupByWindow(recs, live, [{ id: 10, focused: false }, { id: 20, focused: true }], new Map([["P", "Trip"]]));
  assert.deepEqual(g.map((x) => [x.name, x.items.map((r) => r.id)]), [["Window 1 · a.com", ["1"]], ["Window 2 · Trip (this window)", ["3", "2"]]]);
}
console.log("windows view tests passed");

// ---------- categories ----------
{
  const { categoryFor, buildSuggestions: bs } = await import(root + "/src/ai/cluster.js");
  const cats = Object.entries(config.ai.categories).map(([name, domains]) => ({ name, domains }));
  assert.equal(categoryFor("amazon.com", cats), "Shopping");
  assert.equal(categoryFor("smile.amazon.co.uk", cats), "Shopping");
  assert.equal(categoryFor("slickdeals.net", cats), "Shopping");
  assert.equal(categoryFor("notamazon.com", cats), null);
  assert.equal(categoryFor("github.com", cats), null);
  const u = (arr) => { const v = Float32Array.from(arr); const n = Math.hypot(...v); return v.map((x) => x / n); };
  const it = (id, domain, vec) => ({ id, title: id, domain, url: `https://${domain}/${id}`, vec: u(vec) });
  const items = [
    it("headphones", "amazon.com", [1, 0, 0, 0]),       // unrelated products: no topic cluster
    it("instantpot-deal", "slickdeals.net", [0, 1, 0, 0]),
    it("k8s-1", "github.com", [0, 0, 1, 0.1]),
    it("k8s-video", "youtube.com", [0, 0, 1, 0]),       // stays with its topic, not "Video"
    it("k8s-2", "k8s.io", [0, 0, 0.95, 0.1]),
  ];
  const opts = { threshold: 0.45, minSize: 2, dismissed: new Set(), categories: cats };
  let s = bs(items, [], new Map(), items, opts);
  assert.deepEqual(s.map((x) => [x.name.startsWith("K8s") || x.items.some((i) => i.id === "k8s-1") ? "topic" : x.name, x.items.map((i) => i.id).sort()]),
    [["topic", ["k8s-1", "k8s-2", "k8s-video"]], ["Shopping", ["headphones", "instantpot-deal"]]]);
  // an existing project called "Shopping" gets an "add" suggestion instead
  s = bs(items.slice(0, 1), [{ id: "S", name: "Shopping", members: [] }], new Map(), items, opts);
  assert.deepEqual(s.map((x) => [x.kind, x.projectId]), [["add", "S"]]);
}
console.log("category tests passed");

// active tab timer (issue #2)
{
  const { formatClock, liveTodayMs } = await import(root + "/src/lib/util.js");
  assert.equal(formatClock(0), "0:00");
  assert.equal(formatClock(42_900), "0:42");
  assert.equal(formatClock(12 * 60e3 + 5e3), "12:05");
  assert.equal(formatClock(3600e3 + 3 * 60e3 + 9e3), "1:03:09");
  assert.equal(formatClock(-5), "0:00");
  const now = 1_000_000;
  // counted tab: saved time plus time since the last save
  assert.deepEqual(liveTodayMs(60e3, { tabId: 7, since: now - 5e3 }, 7, now), { ms: 65e3, ticking: true });
  // another tab is counted (or idle / unfocused): show saved time, paused
  assert.deepEqual(liveTodayMs(60e3, { tabId: 8, since: now - 5e3 }, 7, now), { ms: 60e3, ticking: false });
  assert.deepEqual(liveTodayMs(60e3, null, 7, now), { ms: 60e3, ticking: false });
  // clock skew never makes time go backwards
  assert.deepEqual(liveTodayMs(60e3, { tabId: 7, since: now + 5e3 }, 7, now), { ms: 60e3, ticking: true });
}
console.log("timer tests passed");
