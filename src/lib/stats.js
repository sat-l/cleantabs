// Pure stats aggregation for the stats page. No DOM or chrome.* calls here, so it is easy to test.
import { dayKey } from "./util.js";

/** "2026-12-14" + n days, in local time (noon avoids DST edges). */
export function addDays(day, n) {
  const d = new Date(day + "T12:00:00");
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Day range for a stats range name: today | yesterday | last7 | week. */
export function dayRange(r, config, now = Date.now()) {
  const today = dayKey(now, config);
  if (r === "today") return { from: today, to: today, label: "today" };
  if (r === "yesterday") { const y = addDays(today, -1); return { from: y, to: y, label: "yesterday" }; }
  if (r === "last7") return { from: addDays(today, -6), to: today, label: "in the last 7 days" };
  const startDow = config.stats.week_starts_on === "sunday" ? 0 : 1;
  const back = (new Date(today + "T12:00:00").getDay() - startDow + 7) % 7;
  return { from: addDays(today, -back), to: today, label: "this week" };
}

export function daysBetween(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/**
 * Totals for timelog rows in [from, to].
 * Returns { total, domains, hours (24 slots, single day only), untimed, days [{ day, ms }], projects, pages }.
 * projects is null unless projectsOn; rows whose project no longer exists count as "Unsorted".
 */
export function aggregate(rows, { from, to, projects = [], projectsOn = false, pageLimit = 10 }) {
  const total = rows.reduce((s, r) => s + r.activeMs, 0);

  const byDomain = new Map();
  for (const r of rows) byDomain.set(r.domain, (byDomain.get(r.domain) ?? 0) + r.activeMs);
  const domains = [...byDomain].map(([d, ms]) => ({ key: `domain:${d}`, label: d, ms })).sort((a, b) => b.ms - a.ms);

  let hours = null, untimed = 0, days = null;
  if (from === to) {
    hours = new Array(24).fill(0);
    for (const r of rows) for (const [h, ms] of Object.entries(r.hours ?? {})) hours[Number(h)] += ms;
    untimed = total - hours.reduce((a, b) => a + b, 0);
  } else {
    const per = new Map(daysBetween(from, to).map((d) => [d, 0]));
    for (const r of rows) if (per.has(r.day)) per.set(r.day, per.get(r.day) + r.activeMs);
    days = [...per].map(([day, ms]) => ({ day, ms }));
  }

  let projRows = null;
  if (projectsOn) {
    const byId = new Map(projects.map((p) => [p.id, p]));
    const byProject = new Map();
    for (const r of rows) {
      const k = r.projectId && byId.has(r.projectId) ? r.projectId : "";
      byProject.set(k, (byProject.get(k) ?? 0) + r.activeMs);
    }
    projRows = [...byProject]
      .map(([id, ms]) => ({ key: id ? `project:${id}` : "project:none", label: id ? byId.get(id).name : "Unsorted", ms }))
      .sort((a, b) => b.ms - a.ms);
  }

  const byPage = new Map();
  for (const r of rows) {
    const p = byPage.get(r.url) ?? { ms: 0, title: r.title, domain: r.domain };
    p.ms += r.activeMs;
    p.title = r.title || p.title;
    byPage.set(r.url, p);
  }
  const pages = [...byPage]
    .map(([url, p]) => ({ key: url, label: p.title || url, sub: p.domain, href: url, title: url, ms: p.ms }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, pageLimit);

  return { total, domains, hours, untimed, days, projects: projRows, pages };
}
