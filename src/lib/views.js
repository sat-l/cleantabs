// Pure grouping logic for the side panel. No chrome.* calls here, so it is easy to test.
import { parseDuration, formatDuration } from "./config.js";

/** When a tab was last used: viewed or (re)loaded, whichever is later. */
export function lastUsed(rec, config) {
  const loaded = rec.lastLoadedAt ?? rec.createdAt;
  if (config.views.recency_by === "last_loaded") return loaded;
  return Math.max(rec.lastActivatedAt ?? 0, loaded ?? 0);
}

export function groupByDomain(recs) {
  const groups = new Map();
  for (const r of recs) {
    if (!groups.has(r.domain)) groups.set(r.domain, []);
    groups.get(r.domain).push(r);
  }
  return [...groups.entries()]
    .map(([name, items]) => ({ key: `domain:${name}`, name, items }))
    .sort((a, b) => b.items.length - a.items.length || a.name.localeCompare(b.name));
}

export function groupByRecency(recs, config, now = Date.now()) {
  const limits = config.views.recency_buckets.map((b) => ({ label: b, ms: parseDuration(b) }));
  const buckets = limits.map((l) => ({ key: `recency:${l.label}`, name: `Last ${l.label}`, items: [] }));
  const last = limits[limits.length - 1];
  const older = { key: "recency:older", name: `Older than ${last.label}`, items: [] };
  for (const r of recs) {
    const age = now - lastUsed(r, config);
    const i = limits.findIndex((l) => age <= l.ms);
    (i === -1 ? older : buckets[i]).items.push(r);
  }
  const all = [...buckets, older];
  for (const g of all) g.items.sort((a, b) => lastUsed(b, config) - lastUsed(a, config));
  return all.filter((g) => g.items.length);
}

/**
 * Stale tabs: never looked at for `never_activated_after`, or not used for `inactive_after`.
 * live: Map tabId -> chrome tab (for pinned / audible / active). snoozes: { url: untilTs }.
 */
export function findStale(recs, live, config, snoozes = {}, now = Date.now()) {
  const s = config.stale;
  const never = parseDuration(s.never_activated_after);
  const inactive = parseDuration(s.inactive_after);
  const excluded = new Set(s.exclude_domains);
  const neverSeen = [];
  const unused = [];
  for (const r of recs) {
    const t = live.get(r.tabId);
    if (!t || t.active) continue;
    if (s.exclude_pinned && t.pinned) continue;
    if (s.exclude_audible && t.audible) continue;
    if (excluded.has(r.domain)) continue;
    if ((snoozes[r.url] ?? 0) > now) continue;
    if (!r.activationCount && now - r.createdAt > never) {
      neverSeen.push({ ...r, staleReason: `opened ${formatDuration(now - r.createdAt)} ago, never viewed` });
    } else if (r.activationCount && now - (r.lastActivatedAt ?? r.createdAt) > inactive) {
      unused.push({ ...r, staleReason: `last viewed ${formatDuration(now - (r.lastActivatedAt ?? r.createdAt))} ago` });
    }
  }
  const byAge = (a, b) => (a.lastActivatedAt ?? a.createdAt) - (b.lastActivatedAt ?? b.createdAt);
  return [
    { key: "stale:never", name: `Never viewed (opened over ${s.never_activated_after} ago)`, items: neverSeen.sort(byAge) },
    { key: "stale:unused", name: `Not viewed in over ${s.inactive_after}`, items: unused.sort(byAge) },
  ].filter((g) => g.items.length);
}

/**
 * Group open tabs by browser window. live: Map tabId -> chrome tab. windows: [{ id, focused, incognito, type }].
 * Windows are numbered in the order the browser lists them; the label adds the window's
 * main project or domain so you can tell them apart.
 */
export function groupByWindow(recs, live, windows, projectNames = new Map()) {
  const byWin = new Map();
  for (const r of recs) {
    const t = live.get(r.tabId);
    if (!t) continue;
    if (!byWin.has(t.windowId)) byWin.set(t.windowId, []);
    byWin.get(t.windowId).push({ r, index: t.index });
  }
  const order = windows.map((w) => w.id).filter((id) => byWin.has(id));
  for (const id of byWin.keys()) if (!order.includes(id)) order.push(id);
  return order.map((id, i) => {
    const rows = byWin.get(id).sort((a, b) => a.index - b.index).map((x) => x.r);
    const w = windows.find((x) => x.id === id);
    const count = (key) => {
      const m = new Map();
      for (const r of rows) { const k = key(r); if (k) m.set(k, (m.get(k) ?? 0) + 1); }
      return [...m].sort((a, b) => b[1] - a[1])[0]?.[0];
    };
    const top = count((r) => projectNames.get(r.projectId)) ?? count((r) => r.domain);
    const tags = [w?.focused ? "this window" : null, w?.incognito ? "private" : null].filter(Boolean);
    return {
      key: `window:${id}`,
      windowId: id,
      name: `Window ${i + 1}${top ? ` · ${top}` : ""}${tags.length ? ` (${tags.join(", ")})` : ""}`,
      items: rows,
    };
  });
}
