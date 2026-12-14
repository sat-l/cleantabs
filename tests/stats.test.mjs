// Stats page numbers: date ranges and aggregation (src/lib/stats.js), plus the time helpers they rely on.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { addDays, dayRange, daysBetween, aggregate } from "../src/lib/stats.js";
import { dayKey, inQuietHours, timeAgo, domainOf, isIgnored } from "../src/lib/util.js";
import { DEFAULTS, formatDuration, parseDuration } from "../src/lib/config.js";

const M = 60000, H = 60 * M;
const cfg = (over = {}) => ({ ...structuredClone(DEFAULTS), stats: { ...structuredClone(DEFAULTS.stats), ...over } });
const at = (y, mo, d, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

describe("date ranges", () => {
  it("addDays crosses month and year ends", () => {
    assert.equal(addDays("2026-12-31", 1), "2027-01-01");
    assert.equal(addDays("2026-03-01", -1), "2026-02-28");
    assert.equal(addDays("2028-03-01", -1), "2028-02-29");
  });

  it("addDays is stable across daylight-saving changes", () => {
    // Whatever the local zone, every day in a year appears exactly once.
    const days = daysBetween("2026-01-01", "2026-12-31");
    assert.equal(days.length, 365);
    assert.equal(new Set(days).size, 365);
  });

  it("today and yesterday follow day_starts_at", () => {
    const c = cfg();
    assert.deepEqual(dayRange("today", c, at(2026, 12, 15, 3)), { from: "2026-12-14", to: "2026-12-14", label: "today" });
    assert.deepEqual(dayRange("yesterday", c, at(2026, 12, 15, 5)), { from: "2026-12-14", to: "2026-12-14", label: "yesterday" });
    assert.equal(dayRange("today", cfg({ day_starts_at: "00:00" }), at(2026, 12, 15, 0, 30)).from, "2026-12-15");
  });

  it("last 7 days includes today", () => {
    const r = dayRange("last7", cfg(), at(2026, 12, 14));
    assert.deepEqual([r.from, r.to], ["2026-12-08", "2026-12-14"]);
    assert.equal(daysBetween(r.from, r.to).length, 7);
  });

  it("this week starts on week_starts_on", () => {
    // 2026-12-14 is a Monday, 2026-12-17 a Thursday, 2026-12-20 a Sunday
    assert.equal(dayRange("week", cfg(), at(2026, 12, 14)).from, "2026-12-14");
    assert.equal(dayRange("week", cfg(), at(2026, 12, 17)).from, "2026-12-14");
    assert.equal(dayRange("week", cfg(), at(2026, 12, 20)).from, "2026-12-14");
    assert.equal(dayRange("week", cfg({ week_starts_on: "sunday" }), at(2026, 12, 17)).from, "2026-12-13");
    assert.equal(dayRange("week", cfg({ week_starts_on: "sunday" }), at(2026, 12, 20)).from, "2026-12-20");
    // Monday 02:00 still belongs to Sunday (day starts at 04:00), so last week
    assert.equal(dayRange("week", cfg(), at(2026, 12, 21, 2)).from, "2026-12-14");
  });
});

describe("aggregate", () => {
  const row = (day, url, domain, activeMs, extra = {}) => ({ day, url, domain, title: "", projectId: null, activeMs, ...extra });
  const rows = [
    row("2026-12-14", "https://github.com/a", "github.com", 40 * M, { title: "PR 1", hours: { 9: 25 * M, 10: 15 * M }, projectId: "P" }),
    row("2026-12-14", "https://github.com/b", "github.com", 20 * M, { title: "PR 2", hours: { 10: 20 * M } }),
    row("2026-12-14", "https://mail.example/", "mail.example", 15 * M, { hours: { 23: 5 * M } }), // 10 min logged before hourly tracking
    row("2026-12-14", "https://x.com/", "x.com", 5 * M, { projectId: "deleted-project", hours: { 11: 5 * M } }),
  ];

  it("totals match the time log", () => {
    const a = aggregate(rows, { from: "2026-12-14", to: "2026-12-14" });
    assert.equal(a.total, 80 * M);
    assert.equal(a.domains.reduce((s, d) => s + d.ms, 0), a.total);
    assert.equal(a.pages.reduce((s, p) => s + p.ms, 0), a.total);
    assert.equal(a.hours.reduce((s, h) => s + h, 0) + a.untimed, a.total);
  });

  it("ranks domains by time", () => {
    const a = aggregate(rows, { from: "2026-12-14", to: "2026-12-14" });
    assert.deepEqual(a.domains.map((d) => [d.key, d.ms]), [["domain:github.com", 60 * M], ["domain:mail.example", 15 * M], ["domain:x.com", 5 * M]]);
  });

  it("builds a 24-hour histogram for a single day and reports untimed time", () => {
    const a = aggregate(rows, { from: "2026-12-14", to: "2026-12-14" });
    assert.equal(a.hours.length, 24);
    assert.equal(a.hours[9], 25 * M);
    assert.equal(a.hours[10], 35 * M);
    assert.equal(a.hours[23], 5 * M);
    assert.equal(a.untimed, 10 * M);
    assert.equal(a.days, null);
  });

  it("builds one column per day for a range, including empty days", () => {
    const multi = [...rows, row("2026-12-12", "https://github.com/a", "github.com", 30 * M)];
    const a = aggregate(multi, { from: "2026-12-11", to: "2026-12-14" });
    assert.deepEqual(a.days, [
      { day: "2026-12-11", ms: 0 },
      { day: "2026-12-12", ms: 30 * M },
      { day: "2026-12-13", ms: 0 },
      { day: "2026-12-14", ms: 80 * M },
    ]);
    assert.equal(a.hours, null);
    assert.equal(a.total, 110 * M);
  });

  it("merges the same page across days and keeps the latest non-empty title", () => {
    const multi = [row("2026-12-13", "https://github.com/a", "github.com", 10 * M, { title: "Old" }), row("2026-12-14", "https://github.com/a", "github.com", 5 * M, { title: "" })];
    const a = aggregate(multi, { from: "2026-12-13", to: "2026-12-14" });
    assert.deepEqual(a.pages.map((p) => [p.label, p.sub, p.ms]), [["Old", "github.com", 15 * M]]);
  });

  it("falls back to the URL for untitled pages and caps the page list", () => {
    const many = Array.from({ length: 15 }, (_, i) => row("2026-12-14", `https://s${i}.com/`, `s${i}.com`, (i + 1) * M));
    const a = aggregate(many, { from: "2026-12-14", to: "2026-12-14" });
    assert.equal(a.pages.length, 10);
    assert.equal(a.pages[0].label, "https://s14.com/");
  });

  it("groups by project only when projects are on; unknown projects count as Unsorted", () => {
    assert.equal(aggregate(rows, { from: "2026-12-14", to: "2026-12-14" }).projects, null);
    const a = aggregate(rows, { from: "2026-12-14", to: "2026-12-14", projectsOn: true, projects: [{ id: "P", name: "API work" }] });
    assert.deepEqual(a.projects.map((p) => [p.key, p.label, p.ms]), [["project:P", "API work", 40 * M], ["project:none", "Unsorted", 40 * M]]);
  });

  it("handles no data", () => {
    const a = aggregate([], { from: "2026-12-14", to: "2026-12-14" });
    assert.equal(a.total, 0);
    assert.deepEqual(a.domains, []);
    assert.deepEqual(a.pages, []);
    assert.equal(a.untimed, 0);
  });
});

describe("time helpers", () => {
  it("quiet hours: same-day window, overnight window, edges and disabled", () => {
    const day = { start: "09:00", end: "17:30" };
    assert.ok(inQuietHours(at(2026, 1, 1, 9, 0), day), "start is inclusive");
    assert.ok(inQuietHours(at(2026, 1, 1, 17, 29), day));
    assert.ok(!inQuietHours(at(2026, 1, 1, 17, 30), day), "end is exclusive");
    assert.ok(!inQuietHours(at(2026, 1, 1, 8, 59), day));
    const night = { start: "22:00", end: "07:00" };
    assert.ok(inQuietHours(at(2026, 1, 1, 0, 0), night));
    assert.ok(inQuietHours(at(2026, 1, 1, 6, 59), night));
    assert.ok(!inQuietHours(at(2026, 1, 1, 7, 0), night));
    assert.ok(!inQuietHours(at(2026, 1, 1, 21, 59), night));
    assert.ok(!inQuietHours(at(2026, 1, 1, 3), null));
    assert.ok(!inQuietHours(at(2026, 1, 1, 3), { start: "05:00", end: "05:00" }), "empty window is never quiet");
  });

  it("dayKey honours day_starts_at at the exact boundary", () => {
    const c = cfg();
    assert.equal(dayKey(at(2026, 12, 15, 3, 59), c), "2026-12-14");
    assert.equal(dayKey(at(2026, 12, 15, 4, 0), c), "2026-12-15");
    assert.equal(dayKey(at(2027, 1, 1, 1), c), "2026-12-31");
  });

  it("dayKey is right every half hour of the year, including daylight-saving days", () => {
    // Run under a DST zone (CI uses TZ=America/New_York) to exercise the clock changes.
    const c = cfg();
    const pad = (n) => String(n).padStart(2, "0");
    const local = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const wrong = [];
    for (let ts = at(2026, 1, 1, 0); ts < at(2027, 1, 1, 0); ts += 30 * M) {
      const d = new Date(ts);
      const expected = d.getHours() < 4 ? local(new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 12)) : local(d);
      if (dayKey(ts, c) !== expected) wrong.push(`${d.toString()} -> ${dayKey(ts, c)}`);
    }
    assert.deepEqual(wrong.slice(0, 3), []);
  });

  it("formatDuration", () => {
    assert.equal(formatDuration(0), "0s");
    assert.equal(formatDuration(29 * 1000), "29s");
    assert.equal(formatDuration(30 * M), "30m");
    assert.equal(formatDuration(60 * M), "1h 00m");
    assert.equal(formatDuration(47 * H + 59 * M), "47h 59m");
    assert.equal(formatDuration(50 * H), "2d 2h");
    assert.equal(formatDuration(-5), "0s");
  });

  it("parseDuration accepts numbers as seconds and all units", () => {
    assert.equal(parseDuration(90), 90000);
    assert.equal(parseDuration("1.5h"), 1.5 * H);
    assert.equal(parseDuration(" 2W "), 14 * 24 * H);
    assert.equal(parseDuration(""), null);
    assert.equal(parseDuration(null), null);
    assert.equal(parseDuration("10 minutes"), null);
  });

  it("timeAgo", () => {
    assert.equal(timeAgo(30 * 1000), "just now");
    assert.equal(timeAgo(5 * M), "5m ago");
    assert.equal(timeAgo(3 * H), "3h ago");
    assert.equal(timeAgo(50 * H), "2d ago");
  });

  it("domainOf and isIgnored", () => {
    assert.equal(domainOf("file:///C:/x.pdf"), "local files");
    assert.equal(domainOf("not a url"), "unknown");
    assert.equal(domainOf("https://www.a.com/", false), "www.a.com");
    assert.equal(domainOf("edge://settings"), "settings");
    const c = structuredClone(DEFAULTS);
    assert.ok(isIgnored("edge://newtab/", c), "Edge's internal pages are ignored");
    assert.ok(isIgnored("chrome://newtab/", c));
    assert.ok(isIgnored("", c));
    assert.ok(!isIgnored("https://a.com/", c));
  });
});
