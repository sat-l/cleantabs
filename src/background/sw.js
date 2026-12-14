// cleantabs service worker: tracks tabs, counts active time, fires the stats notification.
// MV3 service workers are suspended often, so nothing important lives only in memory.
import { getConfig, parseDuration, formatDuration } from "../lib/config.js";
import { db, openRecordForTab, newId } from "../lib/db.js";
import { domainOf, isIgnored, dayKey, inQuietHours } from "../lib/util.js";
import * as projects from "./projects.js";

const STATS_URL = "src/ui/stats/stats.html";

// ---------- serialize all work so events never interleave ----------
let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch((e) => console.error("[tabdoc]", e));
  return run;
}

// ---------- tab records ----------
function recordFromTab(tab, config, extra = {}) {
  const now = Date.now();
  return {
    id: newId(),
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url || tab.pendingUrl || "",
    title: tab.title || "",
    domain: domainOf(tab.url || tab.pendingUrl, config.views.strip_www),
    favIconUrl: tab.favIconUrl || "",
    createdAt: now,
    lastLoadedAt: tab.status === "complete" ? now : null,
    lastActivatedAt: tab.active ? now : null,
    activationCount: tab.active ? 1 : 0,
    projectId: null,
    status: "open",
    closedAt: null,
    ...extra,
  };
}

async function ensureRecord(tab) {
  const { config } = await getConfig();
  let rec = await openRecordForTab(tab.id);
  if (!rec) {
    rec = recordFromTab(tab, config);
    await db.put("tabs", rec);
  }
  return rec;
}

/** Match live tabs to stored records (after install, update or browser restart). */
async function reconcile() {
  const { config } = await getConfig();
  const live = await chrome.tabs.query({});
  const all = await db.all("tabs");
  const open = all.filter((r) => r.status === "open");
  const used = new Set();

  // 1. Records whose tabId still exists and whose URL matches stay as they are.
  for (const t of live) {
    const r = open.find((r) => r.tabId === t.id && r.url === t.url && !used.has(r.id));
    if (r) used.add(r.id);
  }
  // 2. After a restart tab ids change: re-attach by URL, preferring open records,
  //    then records closed in the last day (session restore).
  const dayAgo = Date.now() - 86400e3;
  const closedRecent = all.filter((r) => r.status === "closed" && r.closedAt > dayAgo).sort((a, b) => b.closedAt - a.closedAt);
  for (const t of live) {
    if (open.some((r) => used.has(r.id) && r.tabId === t.id)) continue;
    const r =
      open.find((r) => !used.has(r.id) && r.url === t.url) ||
      closedRecent.find((r) => !used.has(r.id) && r.url === t.url);
    if (r) {
      used.add(r.id);
      Object.assign(r, { tabId: t.id, windowId: t.windowId, title: t.title || r.title, status: "open", closedAt: null });
      await db.put("tabs", r);
    } else {
      const nr = recordFromTab(t, config, { activationCount: 0, lastActivatedAt: null });
      used.add(nr.id);
      await db.put("tabs", nr);
    }
  }
  // 3. Open records with no live tab are closed.
  //    (Native groups are re-synced by the caller after this.)
  for (const r of open) {
    if (!used.has(r.id)) await db.put("tabs", { ...r, status: "closed", closedAt: Date.now() });
  }
}

// ---------- active time ----------
async function getCurrent() {
  return (await chrome.storage.session.get("current")).current ?? null;
}
async function setCurrent(cur) {
  await chrome.storage.session.set({ current: cur });
}

/** Add elapsed time for the tab being counted, then (optionally) restart its clock. */
async function commit(now = Date.now()) {
  const { config } = await getConfig();
  const cur = await getCurrent();
  if (!cur) return;
  // Guard against sleep/hibernate gaps where no event arrived.
  const cap = (config.tracking.flush_interval_sec + config.tracking.idle_threshold_sec) * 2000;
  const elapsed = Math.min(Math.max(0, now - cur.since), cap);
  await setCurrent({ ...cur, since: now });
  if (elapsed < 1000) return;
  const day = dayKey(now, config);
  await db.update("timelog", [day, cur.url], (old) => ({
    day,
    url: cur.url,
    domain: cur.domain,
    title: cur.title,
    projectId: cur.projectId ?? null,
    activeMs: (old?.activeMs ?? 0) + elapsed,
    // Per-hour breakdown (local clock hour) for the stats page's activity chart.
    hours: { ...(old?.hours ?? {}), [new Date(now).getHours()]: (old?.hours?.[new Date(now).getHours()] ?? 0) + elapsed },
  }));
  await checkThreshold(day, "domain", cur.domain, cur.domain, config);
  if (cur.projectId && config.features.projects) {
    const p = await db.get("projects", cur.projectId);
    if (p) {
      await checkThreshold(day, "projectId", p.id, p.name, config);
      await db.put("projects", { ...p, lastActiveAt: now });
    }
  }
}

/** Work out which tab (if any) should be accruing time right now. */
async function recompute() {
  const { config } = await getConfig();
  const now = Date.now();
  await commit(now);

  let next = null;
  const idle = await chrome.idle.queryState(config.tracking.idle_threshold_sec);
  if (idle === "active") {
    const win = await chrome.windows.getLastFocused().catch(() => null);
    if (win?.focused) {
      const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
      if (tab && !isIgnored(tab.url, config)) {
        const rec = await ensureRecord(tab);
        next = { tabId: tab.id, url: tab.url, domain: rec.domain, title: tab.title, projectId: rec.projectId, since: now };
      }
    }
  }
  await setCurrent(next);
}

// ---------- 30-minute stats notification ----------
async function checkThreshold(day, field, key, label, config) {
  const ao = config.stats.auto_open;
  const kind = field === "projectId" ? "project" : field;
  if (!ao.enabled || !ao.applies_to.includes(kind) || !key) return;
  const rows = await db.byIndex("timelog", "day", day);
  const totalMs = rows.filter((r) => r[field] === key).reduce((s, r) => s + r.activeMs, 0);
  const totalMin = totalMs / 60000;
  if (totalMin < ao.threshold_min) return;

  const storeKey = `alerts:${day}`;
  const fired = (await chrome.storage.local.get(storeKey))[storeKey] ?? {};
  const id = `${kind}:${key}`;
  const last = fired[id];
  if (last !== undefined && totalMin < last + ao.repeat_every_min) return;
  // Record the crossing even during quiet hours so we don't fire a backlog afterwards.
  fired[id] = Math.floor(totalMin);
  await chrome.storage.local.set({ [storeKey]: fired });
  if (inQuietHours(Date.now(), ao.quiet_hours)) return;

  await chrome.notifications.create(`stats|${kind}|${key}|${Date.now()}`, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/icon128.png"),
    title: `${formatDuration(totalMs)} on ${kind === "project" ? `project "${label}"` : label} today`,
    message: "Click to see where your time went today.",
    priority: 1,
  });
}

async function openStats(focus) {
  const url = chrome.runtime.getURL(STATS_URL) + (focus ? `?focus=${encodeURIComponent(focus)}` : "");
  const [existing] = await chrome.tabs.query({ url: chrome.runtime.getURL(STATS_URL) + "*" });
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true, url });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

// ---------- housekeeping ----------
async function prune() {
  const { config } = await getConfig();
  const cutoff = Date.now() - config.history.retention_days * 86400e3;
  for (const r of await db.all("tabs")) {
    if (r.status === "closed" && r.closedAt < cutoff) await db.delete("tabs", r.id);
  }
  const cutoffDay = dayKey(cutoff, config);
  for (const r of await db.timelogRange("0000-00-00", cutoffDay)) {
    if (r.day < cutoffDay) await db.delete("timelog", [r.day, r.url]);
  }
  const all = await chrome.storage.local.get(null);
  const old = Object.keys(all).filter((k) => k.startsWith("alerts:") && k.slice(7) < dayKey(Date.now() - 7 * 86400e3, config));
  if (old.length) await chrome.storage.local.remove(old);
  for (const e of await db.all("embeddings")) if ((e.at ?? 0) < Date.now() - 30 * 86400e3) await db.delete("embeddings", e.text);
  const snoozes = all.snoozes ?? {};
  for (const [u, until] of Object.entries(snoozes)) if (until < Date.now()) delete snoozes[u];
  await chrome.storage.local.set({ snoozes });
}

async function setup() {
  const { config, warnings } = await getConfig();
  await chrome.storage.session.set({ configWarnings: warnings });
  if (chrome.sidePanel?.setPanelBehavior) {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: config.ui.open_side_panel_on_action_click }).catch(() => {});
  }
  chrome.idle.setDetectionInterval(config.tracking.idle_threshold_sec);
  await chrome.alarms.create("flush", { periodInMinutes: Math.max(0.5, config.tracking.flush_interval_sec / 60) });
  await chrome.alarms.create("prune", { periodInMinutes: 24 * 60, delayInMinutes: 1 });
}

// ---------- user actions from the side panel / stats page ----------
async function closeRecords(ids, park) {
  for (const id of ids) {
    const r = await db.get("tabs", id);
    if (!r) continue;
    if (park) await db.put("tabs", { ...r, status: "parked", closedAt: Date.now() });
    if (r.status === "open") {
      await chrome.tabs.remove(r.tabId).catch(() => {});
      if (!park) await db.put("tabs", { ...r, status: "closed", closedAt: Date.now() });
    }
  }
}

async function handleMessage(msg) {
  switch (msg.type) {
    case "flush":
      await commit();
      return { ok: true };
    case "park":
      await closeRecords(msg.ids, true);
      return { ok: true };
    case "close":
      await closeRecords(msg.ids, false);
      return { ok: true };
    case "reopen": {
      for (const id of msg.ids) {
        const r = await db.get("tabs", id);
        if (!r) continue;
        await db.delete("tabs", id);
        const tab = await chrome.tabs.create({ url: r.url, active: msg.ids.length === 1 });
        await db.put("tabs", { ...r, tabId: tab.id, windowId: tab.windowId, status: "open", closedAt: null, createdAt: Date.now(), lastActivatedAt: Date.now() });
      }
      return { ok: true };
    }
    case "deleteParked":
      for (const id of msg.ids) await db.delete("tabs", id);
      return { ok: true };
    case "focus": {
      const tab = await chrome.tabs.update(msg.tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return { ok: true };
    }
    case "snooze": {
      const { config } = await getConfig();
      const until = Date.now() + parseDuration(config.stale.snooze);
      const { snoozes = {} } = await chrome.storage.local.get("snoozes");
      for (const u of msg.urls) snoozes[u] = until;
      await chrome.storage.local.set({ snoozes });
      return { ok: true };
    }
    case "acceptSuggestion":
      await projects.acceptSuggestion(msg.suggestion, msg.name);
      await recompute();
      return { ok: true };
    case "dismissSuggestion":
      await projects.dismissSuggestion(msg.sig);
      return { ok: true };
    case "newProject": {
      const p = await projects.createProject(msg.name, msg.ids ?? [], "manual");
      if (msg.ids?.length) await projects.moveTabs(msg.ids, p.id);
      await recompute();
      return { ok: true, id: p.id };
    }
    case "moveTabs":
      await projects.moveTabs(msg.ids, msg.projectId);
      await recompute();
      return { ok: true };
    case "renameProject":
      await projects.renameProject(msg.id, msg.name);
      return { ok: true };
    case "deleteProject":
      await projects.deleteProject(msg.id);
      await recompute();
      return { ok: true };
    case "moveToNewWindow": {
      const tabs = (await Promise.all(msg.tabIds.map((id) => chrome.tabs.get(id).catch(() => null)))).filter(Boolean);
      if (!tabs.length) return { ok: false };
      tabs.sort((a, b) => a.windowId - b.windowId || a.index - b.index);
      const win = await chrome.windows.create({ tabId: tabs[0].id, focused: true });
      if (tabs.length > 1) await chrome.tabs.move(tabs.slice(1).map((t) => t.id), { windowId: win.id, index: -1 });
      for (const t of tabs) if (t.pinned) await chrome.tabs.update(t.id, { pinned: true }).catch(() => {});
      return { ok: true, windowId: win.id };
    }
    case "openStats":
      await openStats(msg.focus);
      return { ok: true };
    default:
      return { ok: false, error: "unknown message" };
  }
}

// ---------- event wiring (top level so the worker wakes for them) ----------
const boot = () => serial(async () => {
  await setup();
  await reconcile();
  if ((await getConfig()).config.features.projects) await projects.syncAllGroups();
  await recompute();
});
chrome.runtime.onInstalled.addListener(boot);
chrome.runtime.onStartup.addListener(boot);

chrome.tabs.onCreated.addListener((tab) => serial(() => ensureRecord(tab)));

chrome.tabs.onUpdated.addListener((tabId, change, tab) =>
  serial(async () => {
    const { config } = await getConfig();
    const rec = await ensureRecord(tab);
    const urlChanged = change.url && change.url !== rec.url;
    const next = { ...rec, windowId: tab.windowId };
    if (change.url) Object.assign(next, { url: change.url, domain: domainOf(change.url, config.views.strip_www) });
    if (change.title !== undefined) next.title = change.title;
    if (change.favIconUrl !== undefined) next.favIconUrl = change.favIconUrl;
    if (change.status === "complete") next.lastLoadedAt = Date.now();
    await db.put("tabs", next);
    if (change.groupId !== undefined && config.features.projects && (await projects.onTabGroupChanged(tabId, change.groupId))) await recompute();
    const cur = await getCurrent();
    if ((tab.active && urlChanged) || (cur?.tabId === tabId && change.title)) await recompute();
  })
);

chrome.tabs.onActivated.addListener(({ tabId }) =>
  serial(async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return;
    const rec = await ensureRecord(tab);
    await db.put("tabs", { ...rec, lastActivatedAt: Date.now(), activationCount: (rec.activationCount || 0) + 1 });
    await recompute();
  })
);

chrome.tabs.onRemoved.addListener((tabId) =>
  serial(async () => {
    const rec = await openRecordForTab(tabId);
    if (rec) await db.put("tabs", { ...rec, status: "closed", closedAt: Date.now() });
    const cur = await getCurrent();
    if (cur?.tabId === tabId) await recompute();
  })
);

chrome.tabs.onReplaced.addListener((added, removed) =>
  serial(async () => {
    const rec = await openRecordForTab(removed);
    if (rec) await db.put("tabs", { ...rec, tabId: added });
  })
);

chrome.windows.onFocusChanged.addListener(() => serial(recompute));
if (chrome.tabGroups) {
  const ifProjects = (fn) => async (g) => { if ((await getConfig()).config.features.projects) await fn(g); };
  chrome.tabGroups.onUpdated.addListener((g) => serial(() => ifProjects(projects.onGroupUpdated)(g)));
  chrome.tabGroups.onRemoved.addListener((g) => serial(() => ifProjects(projects.onGroupRemoved)(g)));
}
chrome.idle.onStateChanged.addListener(() => serial(recompute));

chrome.alarms.onAlarm.addListener((a) =>
  serial(async () => {
    if (a.name === "flush") await recompute();
    if (a.name === "prune") await prune();
  })
);

chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith("stats|")) return;
  const [, kind, key] = id.split("|");
  chrome.notifications.clear(id);
  serial(() => openStats(`${kind}:${key}`));
});

chrome.commands.onCommand.addListener((cmd) => {
  if (cmd === "open-stats") serial(() => openStats());
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  serial(() => handleMessage(msg)).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }));
  return true;
});
