// Service-worker tests: active-time tracking, the 30-minute stats notification and quiet hours,
// park / close / reopen, startup reconcile and housekeeping. Runs the real src/background/sw.js
// against fake chrome.* APIs (tests/helpers/fake-chrome.mjs) and fake-indexeddb.
import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { installFakeChrome, loadServiceWorker, clearDb, EXT } from "./helpers/fake-chrome.mjs";

const fake = installFakeChrome();
const { chrome, state } = fake;
const { db } = await import("../src/lib/db.js");
const { getConfig } = await import("../src/lib/config.js");
const { dayKey } = await import("../src/lib/util.js");
await loadServiceWorker();
const { config } = await getConfig();
const pristine = structuredClone(config);

const S = 1000, M = 60 * S, H = 60 * M;
const START = new Date(2026, 11, 14, 10, 0, 0).getTime(); // Monday 10:00 local
const today = () => dayKey(Date.now(), config);
const log = async () => (await db.all("timelog")).sort((a, b) => a.url.localeCompare(b.url));
const logFor = async (url) => (await db.all("timelog")).find((r) => r.url === url && r.day === today());
const recs = async () => db.all("tabs");
const notes = () => [...state.notifications.entries()];

/** Spends `ms` of active time in steps no longer than the flush interval (like the real alarm). */
async function spend(ms) {
  const step = config.tracking.flush_interval_sec * S;
  while (ms > 0) {
    const d = Math.min(step, ms);
    fake.advance(d);
    ms -= d;
    await fake.alarm("flush");
    await fake.settle();
  }
}

async function boot() {
  await chrome.runtime.onInstalled.fire({ reason: "install" });
  await fake.settle();
}

beforeEach(async () => {
  for (const k of Object.keys(config)) config[k] = structuredClone(pristine[k]);
  fake.reset(START);
  await clearDb();
});
after(() => fake.restoreClock());

describe("setup", () => {
  it("creates the flush and prune alarms, sets the side panel behaviour and stores config warnings", async () => {
    await boot();
    assert.deepEqual(state.alarms.get("flush"), { periodInMinutes: 0.5 });
    assert.equal(state.alarms.get("prune").periodInMinutes, 1440);
    assert.deepEqual(state.panelBehavior, { openPanelOnActionClick: true });
    assert.equal(state.idleInterval, 60);
    assert.deepEqual((await chrome.storage.session.get("configWarnings")).configWarnings, []);
  });
});

describe("active-time tracking", () => {
  it("counts time on the active tab of the focused window, per day and per hour", async () => {
    const t = fake.openTab("https://www.github.com/acme/api", { title: "acme/api" });
    await boot();
    await spend(5 * M);
    const row = await logFor(t.url);
    assert.equal(row.activeMs, 5 * M);
    assert.equal(row.domain, "github.com", "www. is stripped");
    assert.equal(row.title, "acme/api");
    assert.equal(row.projectId, null);
    assert.deepEqual(row.hours, { 10: 5 * M });
  });

  it("moves the clock to the newly activated tab", async () => {
    const a = fake.openTab("https://a.com/1");
    await boot();
    fake.advance(40 * S);
    const b = fake.openTab("https://b.com/1", { fire: true });
    await fake.settle();
    await spend(20 * S);
    assert.equal((await logFor(a.url)).activeMs, 40 * S);
    assert.equal((await logFor(b.url)).activeMs, 20 * S);
    const rb = (await recs()).find((r) => r.tabId === b.id);
    assert.equal(rb.activationCount, 1);
    assert.equal(rb.lastActivatedAt, Date.now() - 20 * S);
  });

  it("does not count time while the browser window is unfocused", async () => {
    const t = fake.openTab("https://a.com/1");
    await boot();
    await spend(1 * M);
    await fake.focusWindow(null);
    await fake.settle();
    await spend(10 * M);
    assert.equal((await logFor(t.url)).activeMs, 1 * M);
    assert.equal((await chrome.storage.session.get("current")).current, null);
    await fake.focusWindow(t.windowId);
    await fake.settle();
    await spend(1 * M);
    assert.equal((await logFor(t.url)).activeMs, 2 * M);
  });

  for (const idle of ["idle", "locked"]) {
    it(`does not count time while the machine is ${idle}`, async () => {
      const t = fake.openTab("https://a.com/1");
      await boot();
      await spend(1 * M);
      await fake.setIdle(idle);
      await fake.settle();
      await spend(10 * M);
      assert.equal((await logFor(t.url)).activeMs, 1 * M);
      await fake.setIdle("active");
      await fake.settle();
      await spend(30 * S);
      assert.equal((await logFor(t.url)).activeMs, 1.5 * M);
    });
  }

  it("never counts ignored pages such as chrome:// and the extension's own pages", async () => {
    fake.openTab("chrome://settings/");
    await boot();
    await spend(2 * M);
    fake.openTab(EXT + "src/ui/stats/stats.html", { fire: true });
    await fake.settle();
    await spend(2 * M);
    assert.deepEqual(await log(), []);
  });

  it("caps a gap with no events (sleep or hibernate) instead of counting all of it", async () => {
    const t = fake.openTab("https://a.com/1");
    await boot();
    fake.advance(8 * H);
    await fake.alarm("flush");
    await fake.settle();
    const cap = (config.tracking.flush_interval_sec + config.tracking.idle_threshold_sec) * 2 * S;
    assert.equal((await logFor(t.url)).activeMs, cap);
  });

  it("ignores slivers under one second", async () => {
    fake.openTab("https://a.com/1");
    await boot();
    fake.advance(500);
    await fake.send({ type: "flush" });
    assert.deepEqual(await log(), []);
  });

  it("splits days at stats.day_starts_at, so late-night work counts toward the previous day", async () => {
    fake.clock.now = new Date(2026, 11, 15, 3, 50).getTime();
    const t = fake.openTab("https://a.com/1");
    await boot();
    await spend(10 * M); // 03:50 to 04:00; each 30 s flush counts toward the day it lands in
    await spend(1 * M);
    const rows = (await log()).filter((r) => r.url === t.url).map((r) => [r.day, r.activeMs]);
    assert.deepEqual(rows.sort(), [["2026-12-14", 9.5 * M], ["2026-12-15", 1.5 * M]]);
  });

  it("keeps counting across a service-worker restart (state is persisted, not in memory)", async () => {
    const t = fake.openTab("https://a.com/1");
    await boot();
    await spend(1 * M);
    fake.dropListeners();
    await loadServiceWorker(); // worker was suspended and started again; no install/startup event
    fake.advance(30 * S);
    await fake.alarm("flush");
    await fake.settle();
    assert.equal((await logFor(t.url)).activeMs, 1.5 * M);
  });

  it("the flush message (sent by the panel and stats page) saves time so far", async () => {
    const t = fake.openTab("https://a.com/1");
    await boot();
    fake.advance(12 * S);
    assert.deepEqual(await fake.send({ type: "flush" }), { ok: true });
    assert.equal((await logFor(t.url)).activeMs, 12 * S);
  });
});

describe("tab records", () => {
  it("tracks loads, URL changes and activations", async () => {
    await boot();
    const t = fake.openTab("https://a.com/1", { fire: true, status: "loading" });
    await fake.settle();
    let r = (await recs()).find((x) => x.tabId === t.id);
    assert.equal(r.lastLoadedAt, null);
    assert.equal(r.activationCount, 1);
    fake.advance(M);
    Object.assign(state.tabs.get(t.id), { url: "https://www.b.com/2", status: "complete", title: "B" });
    await chrome.tabs.onUpdated.fire(t.id, { url: "https://www.b.com/2", status: "complete", title: "B" }, { ...state.tabs.get(t.id) });
    await fake.settle();
    r = (await recs()).find((x) => x.tabId === t.id);
    assert.equal(r.url, "https://www.b.com/2");
    assert.equal(r.domain, "b.com");
    assert.equal(r.title, "B");
    assert.equal(r.lastLoadedAt, Date.now());
    // the clock moved with the URL change: the minute on a.com was saved
    assert.equal((await logFor("https://a.com/1")).activeMs, M);
  });

  it("marks a record closed when its tab is closed, and follows replaced tab ids", async () => {
    const a = fake.openTab("https://a.com/1");
    const b = fake.openTab("https://b.com/1", { active: false });
    await boot();
    await chrome.tabs.onReplaced.fire(999, b.id);
    await fake.settle();
    assert.equal((await recs()).find((r) => r.url === b.url).tabId, 999);
    fake.closeTab(a.id);
    await fake.settle();
    const ra = (await recs()).find((r) => r.url === a.url);
    assert.equal(ra.status, "closed");
    assert.equal(ra.closedAt, Date.now());
  });

  it("on startup re-attaches records to restored tabs by URL and closes records whose tab is gone", async () => {
    await db.put("tabs", { id: "keep", tabId: 1, url: "https://a.com/1", domain: "a.com", title: "A", status: "open", activationCount: 5, projectId: "P", createdAt: START - H });
    await db.put("tabs", { id: "gone", tabId: 2, url: "https://gone.com/", domain: "gone.com", status: "open", activationCount: 1, createdAt: START - H });
    await db.put("tabs", { id: "recent", tabId: 3, url: "https://c.com/", domain: "c.com", status: "closed", closedAt: START - H, activationCount: 2, createdAt: START - 2 * H });
    const a = fake.openTab("https://a.com/1"); // new ids after a browser restart
    const c = fake.openTab("https://c.com/", { active: false });
    const n = fake.openTab("https://new.com/", { active: false });
    await chrome.runtime.onStartup.fire();
    await fake.settle();
    const by = Object.fromEntries((await recs()).map((r) => [r.url, r]));
    assert.equal(by["https://a.com/1"].id, "keep");
    assert.equal(by["https://a.com/1"].tabId, a.id);
    assert.equal(by["https://a.com/1"].projectId, "P", "project and history survive the restart");
    assert.equal(by["https://c.com/"].id, "recent");
    assert.equal(by["https://c.com/"].status, "open");
    assert.equal(by["https://c.com/"].tabId, c.id);
    assert.equal(by["https://gone.com/"].status, "closed");
    assert.equal(by["https://new.com/"].tabId, n.id);
    assert.equal(by["https://new.com/"].activationCount, 0);
    assert.equal((await recs()).length, 4, "no duplicate records");
  });
});

describe("30-minute stats notification", () => {
  async function workOn(url, ms) {
    if (!state.tabs.size) {
      fake.openTab(url);
      await boot();
    }
    await spend(ms);
  }

  it("fires once when today's time on a domain crosses the threshold", async () => {
    await workOn("https://github.com/a", 29 * M);
    assert.equal(notes().length, 0);
    await spend(1 * M);
    assert.equal(notes().length, 1);
    const [id, n] = notes()[0];
    assert.match(id, /^stats\|domain\|github\.com\|/);
    assert.equal(n.title, "30m on github.com today");
    assert.equal(n.iconUrl, EXT + "icons/icon128.png");
    assert.deepEqual((await chrome.storage.local.get(`alerts:${today()}`))[`alerts:${today()}`], { "domain:github.com": 30 });
  });

  it("adds up all pages on the domain", async () => {
    const a = fake.openTab("https://github.com/a");
    await boot();
    await spend(20 * M);
    fake.openTab("https://github.com/b", { windowId: a.windowId, fire: true });
    await fake.settle();
    await spend(10 * M);
    assert.equal(notes().length, 1);
  });

  it("repeats only after another repeat_every_min on the same domain", async () => {
    await workOn("https://github.com/a", 30 * M);
    await spend(29 * M);
    assert.equal(notes().length, 1);
    await spend(1 * M);
    assert.equal(notes().length, 2);
    assert.match(notes()[1][1].title, /^1h 00m on github.com today$/);
  });

  it("starts over on a new day", async () => {
    await workOn("https://github.com/a", 30 * M);
    fake.clock.now = new Date(2026, 11, 15, 9, 0).getTime();
    await fake.send({ type: "flush" });
    await spend(30 * M);
    assert.equal(notes().length, 2);
  });

  it("stays silent during quiet hours and doesn't fire a backlog afterwards", async () => {
    config.stats.auto_open.quiet_hours = { start: "09:00", end: "10:30" };
    await workOn("https://github.com/a", 30 * M); // 10:00-10:30, crossing at 10:30 is outside
    assert.equal(notes().length, 1, "10:30 is the end of quiet hours, so this one shows");
    state.notifications.clear();

    config.stats.auto_open.quiet_hours = { start: "10:00", end: "12:00" };
    await spend(30 * M); // crosses 1h at 11:00, inside quiet hours
    assert.equal(notes().length, 0);
    assert.equal((await chrome.storage.local.get(`alerts:${today()}`))[`alerts:${today()}`]["domain:github.com"], 60, "crossing recorded");
    fake.clock.now = new Date(2026, 11, 14, 12, 0).getTime(); // quiet hours over, no event in between
    await fake.send({ type: "flush" });
    await spend(1 * M);
    assert.equal(notes().length, 0, "no backlog right after quiet hours");
    await spend(29 * M);
    assert.equal(notes().length, 1, "next repeat fires normally");
  });

  it("quiet hours can wrap past midnight", async () => {
    config.stats.auto_open.quiet_hours = { start: "22:00", end: "07:00" };
    fake.clock.now = new Date(2026, 11, 14, 23, 0).getTime();
    await workOn("https://github.com/a", 31 * M);
    assert.equal(notes().length, 0);
  });

  it("does nothing when auto_open is disabled", async () => {
    config.stats.auto_open.enabled = false;
    await workOn("https://github.com/a", 31 * M);
    assert.equal(notes().length, 0);
  });

  it("respects applies_to", async () => {
    config.stats.auto_open.applies_to = ["project"];
    await workOn("https://github.com/a", 31 * M);
    assert.equal(notes().length, 0);
  });

  it("uses threshold_min and repeat_every_min from config", async () => {
    Object.assign(config.stats.auto_open, { threshold_min: 5, repeat_every_min: 10 });
    await workOn("https://github.com/a", 5 * M);
    assert.equal(notes().length, 1);
    await spend(10 * M);
    assert.equal(notes().length, 2);
  });

  it("fires for a project only when projects are switched on", async () => {
    config.stats.auto_open.applies_to = ["project"];
    await db.put("projects", { id: "P", name: "Trip", color: "blue", createdAt: START, lastActiveAt: 0, groups: {} });
    const t = fake.openTab("https://kayak.com/");
    await boot();
    const r = (await recs()).find((x) => x.tabId === t.id);
    await db.put("tabs", { ...r, projectId: "P" });
    await fake.focusWindow(t.windowId); // recompute picks up the project
    await fake.settle();
    await spend(31 * M);
    assert.equal(notes().length, 0, "features.projects is false by default");

    config.features.projects = true;
    await spend(1 * M);
    assert.equal(notes().length, 1);
    assert.equal(notes()[0][1].title, '32m on project "Trip" today');
    assert.match(notes()[0][0], /^stats\|project\|P\|/);
    assert.equal((await db.get("projects", "P")).lastActiveAt, Date.now());
  });

  it("clicking the notification opens the stats page focused on that domain, reusing an open stats tab", async () => {
    await workOn("https://github.com/a", 30 * M);
    const [id] = notes()[0];
    await chrome.notifications.onClicked.fire(id);
    await fake.settle();
    const statsTabs = () => [...state.tabs.values()].filter((t) => t.url.startsWith(EXT + "src/ui/stats/stats.html"));
    assert.equal(statsTabs().length, 1);
    assert.equal(statsTabs()[0].url, EXT + "src/ui/stats/stats.html?focus=domain%3Agithub.com");
    assert.equal(state.notifications.size, 0, "notification cleared");

    await chrome.commands.onCommand.fire("open-stats");
    await fake.settle();
    assert.equal(statsTabs().length, 1, "keyboard shortcut reuses the tab");
    assert.equal(statsTabs()[0].url, EXT + "src/ui/stats/stats.html");
    assert.equal(statsTabs()[0].active, true);
  });

  it("ignores clicks on notifications that aren't ours", async () => {
    await boot();
    await chrome.notifications.onClicked.fire("something-else");
    await fake.settle();
    assert.equal(state.tabs.size, 0);
  });
});

describe("park, close and reopen", () => {
  async function setup() {
    const a = fake.openTab("https://a.com/1", { title: "A" });
    const b = fake.openTab("https://b.com/1", { active: false, title: "B" });
    await boot();
    const by = Object.fromEntries((await recs()).map((r) => [r.url, r]));
    return { a, b, ra: by[a.url], rb: by[b.url] };
  }

  it("park closes the tab and keeps its record as parked", async () => {
    const { b, rb } = await setup();
    fake.advance(M);
    assert.deepEqual(await fake.send({ type: "park", ids: [rb.id] }), { ok: true });
    await fake.settle();
    assert.equal(state.tabs.has(b.id), false);
    const r = await db.get("tabs", rb.id);
    assert.equal(r.status, "parked", "the tab-closed event must not turn a parked record into closed");
    assert.equal(r.closedAt, Date.now());
    assert.equal(r.title, "B");
  });

  it("close closes the tab and marks the record closed", async () => {
    const { b, rb } = await setup();
    await fake.send({ type: "close", ids: [rb.id] });
    await fake.settle();
    assert.equal(state.tabs.has(b.id), false);
    assert.equal((await db.get("tabs", rb.id)).status, "closed");
  });

  it("closing the active tab stops its clock", async () => {
    const { a, ra } = await setup();
    await spend(M);
    await fake.send({ type: "close", ids: [ra.id] });
    await fake.settle();
    assert.equal((await chrome.storage.session.get("current")).current?.tabId === a.id, false);
    await spend(5 * M);
    assert.equal((await logFor(a.url)).activeMs, M);
  });

  it("reopen restores a parked tab into the same record, without a duplicate", async () => {
    const { rb } = await setup();
    await fake.send({ type: "park", ids: [rb.id] });
    await fake.settle();
    fake.advance(H);
    await fake.send({ type: "reopen", ids: [rb.id] });
    await fake.settle();
    const live = [...state.tabs.values()].find((t) => t.url === "https://b.com/1");
    assert.ok(live, "tab is open again");
    assert.equal(live.active, true, "a single reopened tab is focused");
    const mine = (await recs()).filter((r) => r.url === "https://b.com/1");
    assert.equal(mine.length, 1);
    assert.equal(mine[0].id, rb.id);
    assert.equal(mine[0].status, "open");
    assert.equal(mine[0].tabId, live.id);
    assert.equal(mine[0].closedAt, null);
  });

  it("reopening several parked tabs opens them in the background", async () => {
    const { ra, rb } = await setup();
    await fake.send({ type: "park", ids: [ra.id, rb.id] });
    await fake.settle();
    fake.openTab("https://c.com/", { fire: true });
    await fake.settle();
    await fake.send({ type: "reopen", ids: [ra.id, rb.id] });
    await fake.settle();
    const active = [...state.tabs.values()].filter((t) => t.active).map((t) => t.url);
    assert.deepEqual(active, ["https://c.com/"]);
    assert.equal((await recs()).filter((r) => r.status === "open").length, 3);
  });

  it("deleteParked forgets parked tabs", async () => {
    const { rb } = await setup();
    await fake.send({ type: "park", ids: [rb.id] });
    await fake.send({ type: "deleteParked", ids: [rb.id] });
    await fake.settle();
    assert.equal(await db.get("tabs", rb.id), undefined);
  });

  it("parking a tab that was already closed elsewhere still keeps it", async () => {
    const { b, rb } = await setup();
    state.tabs.delete(b.id); // closed without the event reaching us yet
    await fake.send({ type: "park", ids: [rb.id] });
    await fake.settle();
    assert.equal((await db.get("tabs", rb.id)).status, "parked");
  });

  it("unknown record ids are ignored", async () => {
    await setup();
    assert.deepEqual(await fake.send({ type: "park", ids: ["nope"] }), { ok: true });
    assert.deepEqual(await fake.send({ type: "reopen", ids: ["nope"] }), { ok: true });
  });

  it("snooze hides a URL from the stale list for stale.snooze", async () => {
    await setup();
    await fake.send({ type: "snooze", urls: ["https://b.com/1"] });
    const { snoozes } = await chrome.storage.local.get("snoozes");
    assert.deepEqual(snoozes, { "https://b.com/1": Date.now() + 24 * H });
  });

  it("focus activates the tab and focuses its window", async () => {
    const { b } = await setup();
    const w2 = fake.openWindow();
    assert.equal(state.focusedWindow, w2.id);
    await fake.send({ type: "focus", tabId: b.id });
    assert.equal(state.tabs.get(b.id).active, true);
    assert.equal(state.focusedWindow, b.windowId);
  });

  it("moveToNewWindow moves a domain's tabs into one new window in their original order", async () => {
    const { a, b } = await setup();
    const c = fake.openTab("https://a.com/2", { active: false });
    const res = await fake.send({ type: "moveToNewWindow", tabIds: [c.id, a.id, 12345] });
    assert.equal(res.ok, true);
    assert.equal(state.tabs.get(a.id).windowId, res.windowId);
    assert.equal(state.tabs.get(c.id).windowId, res.windowId);
    assert.notEqual(state.tabs.get(b.id).windowId, res.windowId);
    assert.deepEqual(await fake.send({ type: "moveToNewWindow", tabIds: [12345] }), { ok: false });
  });

  it("unknown messages are rejected", async () => {
    await setup();
    assert.deepEqual(await fake.send({ type: "bogus" }), { ok: false, error: "unknown message" });
  });
});

describe("housekeeping (prune)", () => {
  it("drops old closed records, old time logs, old alert markers and expired snoozes", async () => {
    await boot();
    const old = START - 91 * 24 * H;
    await db.put("tabs", { id: "old", tabId: 1, url: "https://x/", status: "closed", closedAt: old });
    await db.put("tabs", { id: "new", tabId: 2, url: "https://y/", status: "closed", closedAt: START - H });
    await db.put("tabs", { id: "parked", tabId: 3, url: "https://z/", status: "parked", closedAt: old });
    await db.put("timelog", { day: dayKey(old, config), url: "https://x/", domain: "x", activeMs: 1 });
    await db.put("timelog", { day: today(), url: "https://y/", domain: "y", activeMs: 1 });
    await db.put("embeddings", { text: "old", vec: [], at: START - 31 * 24 * H });
    await db.put("embeddings", { text: "new", vec: [], at: START });
    await chrome.storage.local.set({
      [`alerts:${dayKey(START - 8 * 24 * H, config)}`]: { a: 1 },
      [`alerts:${today()}`]: { b: 1 },
      snoozes: { "https://old/": START - 1, "https://new/": START + H },
    });
    await fake.alarm("prune");
    await fake.settle();
    assert.deepEqual((await recs()).map((r) => r.id).sort(), ["new", "parked"], "parked tabs are history and are kept");
    assert.deepEqual((await log()).map((r) => r.url), ["https://y/"]);
    assert.deepEqual((await db.all("embeddings")).map((e) => e.text), ["new"]);
    const local = await chrome.storage.local.get(null);
    assert.deepEqual(Object.keys(local).filter((k) => k.startsWith("alerts:")), [`alerts:${today()}`]);
    assert.deepEqual(local.snoozes, { "https://new/": START + H });
  });
});
