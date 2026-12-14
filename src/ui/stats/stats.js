import { getConfig, formatDuration } from "../../lib/config.js";
import { db } from "../../lib/db.js";
import { isIgnored } from "../../lib/util.js";
import { dayRange, aggregate } from "../../lib/stats.js";

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const focus = params.get("focus"); // e.g. "domain:github.com"
let config;
let range = params.get("range") || "today";
let last = null; // last rendered data, for resize

function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") n.className = v;
    else if (k === "style") n.style.cssText = v;
    else n.setAttribute(k, v);
  }
  n.append(...children.flat().filter((c) => c != null));
  return n;
}
const NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs = {}, text) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
}

// ---------- tooltip ----------
const tip = $("#tip");
function showTip(e, value, label) {
  tip.replaceChildren(el("strong", {}, value), el("span", {}, label));
  tip.hidden = false;
  const r = e.target.getBoundingClientRect?.() ?? { left: e.clientX, top: e.clientY, width: 0 };
  const x = e.clientX ?? r.left + r.width / 2;
  const y = e.clientY ?? r.top;
  tip.style.left = `${Math.min(window.innerWidth - tip.offsetWidth - 8, x + 12)}px`;
  tip.style.top = `${Math.max(8, y - tip.offsetHeight - 10)}px`;
}
const hideTip = () => (tip.hidden = true);

// ---------- column chart ----------
function niceStep(maxMs) {
  const steps = [1, 5, 10, 15, 30, 60, 120, 180, 240, 360, 480, 720].map((m) => m * 60000);
  return steps.find((s) => maxMs / s <= 4) ?? 1440 * 60000;
}
function tickLabel(ms) {
  const m = Math.round(ms / 60000);
  return m === 0 ? "0" : m < 60 ? `${m}m` : `${m / 60}h`;
}
function columnChart(container, cols) {
  container.replaceChildren();
  const W = Math.max(280, container.clientWidth);
  const H = 220, top = 18, bottom = 24, left = 40, right = 4;
  const plotH = H - top - bottom, plotW = W - left - right;
  const max = Math.max(...cols.map((c) => c.ms), 0);
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": container.getAttribute("aria-label") ?? "" });
  if (max === 0) {
    container.append(el("div", { class: "empty" }, "No active time recorded for this range yet."));
    return;
  }
  const step = niceStep(max);
  const yMax = Math.ceil(max / step) * step;
  const y = (v) => top + plotH - (v / yMax) * plotH;
  for (let v = 0; v <= yMax + 1; v += step) {
    svg.append(svgEl("line", { class: v === 0 ? "baseline" : "gridline", x1: left, x2: W - right, y1: y(v), y2: y(v) }));
    svg.append(svgEl("text", { class: "tick", x: left - 8, y: y(v) + 4, "text-anchor": "end" }, tickLabel(v)));
  }
  const band = plotW / cols.length;
  const bw = Math.min(24, band - 2);
  const peak = cols.reduce((a, c) => (c.ms > a.ms ? c : a), cols[0]);
  const labelEvery = cols.length > 12 ? 3 : 1;
  cols.forEach((c, i) => {
    const x = left + i * band + (band - bw) / 2;
    const h = Math.max(0, (c.ms / yMax) * plotH);
    const hit = svgEl("rect", { class: "hit", x: left + i * band, y: top, width: band, height: plotH, tabindex: 0, "aria-label": `${c.long}: ${formatDuration(c.ms)}` });
    const on = (e) => showTip(e, formatDuration(c.ms), c.long);
    hit.addEventListener("pointermove", on);
    hit.addEventListener("focus", (e) => { const r = e.target.getBoundingClientRect(); showTip({ clientX: r.left + r.width / 2, clientY: r.top + 40, target: e.target }, formatDuration(c.ms), c.long); });
    hit.addEventListener("pointerleave", hideTip);
    hit.addEventListener("blur", hideTip);
    svg.append(hit);
    if (h >= 1) {
      const r = Math.min(4, h, bw / 2);
      const yTop = y(c.ms), yb = y(0);
      // rounded data end, square at the baseline
      svg.append(svgEl("path", { class: "col", d: `M${x},${yb} V${yTop + r} Q${x},${yTop} ${x + r},${yTop} H${x + bw - r} Q${x + bw},${yTop} ${x + bw},${yTop + r} V${yb} Z` }));
    } else {
      svg.append(svgEl("rect", { class: "col empty", x, y: y(0) - 1, width: bw, height: 1 }));
    }
    if (i % labelEvery === 0 || cols.length <= 12) svg.append(svgEl("text", { class: "tick", x: x + bw / 2, y: H - 6, "text-anchor": "middle" }, c.short));
  });
  // one selective label: the peak
  const pi = cols.indexOf(peak);
  svg.append(svgEl("text", { class: "peak", x: left + pi * band + band / 2, y: y(peak.ms) - 6, "text-anchor": "middle" }, formatDuration(peak.ms)));
  container.append(svg);
}

// ---------- ranked bars ----------
function rankedBars(rows, total, { focusKey, limit = 10 } = {}) {
  if (!rows.length) return el("div", { class: "empty" }, "No active time recorded yet.");
  let shown = rows;
  if (rows.length > limit) {
    const rest = rows.slice(limit - 1);
    shown = [...rows.slice(0, limit - 1), { key: "other", label: `Other (${rest.length})`, ms: rest.reduce((s, r) => s + r.ms, 0), other: true }];
  }
  const max = Math.max(...shown.map((r) => r.ms));
  return el("div", { class: "bars" }, shown.map((r) => {
    const pct = total ? Math.round((100 * r.ms) / total) : 0;
    const row = el(
      "div",
      { class: `bar-row${r.other ? " other" : ""}${focusKey && r.key === focusKey ? " focus" : ""}`, tabindex: 0 },
      el("div", { class: "name", title: r.title ?? r.label }, r.href ? el("a", { href: r.href, target: "_blank", rel: "noreferrer" }, r.label) : r.label, r.sub ? el("small", {}, ` · ${r.sub}`) : null),
      el("div", { class: "track" }, el("div", { class: "fill", style: `width:${(100 * r.ms) / max}%` })),
      el("div", { class: "val" }, formatDuration(r.ms))
    );
    const on = (e) => showTip(e, formatDuration(r.ms), `${r.label} · ${pct}% of the time`);
    row.addEventListener("pointermove", on);
    row.addEventListener("pointerleave", hideTip);
    return row;
  }));
}

function hourLabel(h) {
  const ap = h < 12 ? "AM" : "PM";
  const hh = h % 12 === 0 ? 12 : h % 12;
  return { short: h % 6 === 0 ? `${hh}${ap.toLowerCase()}` : "", long: `${hh}:00 to ${hh}:59 ${ap}`, hh, ap };
}

// ---------- render ----------
async function render() {
  for (const b of document.querySelectorAll("#ranges button")) b.classList.toggle("active", b.dataset.range === range);
  await chrome.runtime.sendMessage({ type: "flush" }).catch(() => {});
  const { from, to, label } = dayRange(range, config);
  const [rows, projectsAll, tabs] = await Promise.all([db.timelogRange(from, to), db.all("projects"), chrome.tabs.query({})]);
  const projectsOn = config.features.projects;
  const agg = aggregate(rows, { from, to, projects: projectsAll, projectsOn });
  const { total, domains } = agg;

  // hero + KPIs
  $("#hero-label").textContent = `Active time ${label}`;
  $("#hero-value").textContent = formatDuration(total);

  const single = from === to;
  let cols;
  if (single) {
    cols = agg.hours.map((ms, h) => ({ ms, ...hourLabel(h) }));
    $("#activity-title").textContent = "Activity by hour";
    $("#activity-sub").textContent = agg.untimed > 60000 ? `${formatDuration(agg.untimed)} recorded before hourly tracking started isn't shown` : "";
  } else {
    cols = agg.days.map(({ day, ms }) => {
      const dt = new Date(day + "T12:00:00");
      return { ms, short: dt.toLocaleDateString(undefined, { weekday: "short" }), long: dt.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" }) };
    });
    $("#activity-title").textContent = "Activity by day";
    $("#activity-sub").textContent = "";
  }
  const peak = cols.reduce((a, c) => (c.ms > a.ms ? c : a), cols[0]);
  const openTabs = tabs.filter((t) => !isIgnored(t.url, config)).length;
  const kpi = (lbl, v, title) => el("div", { class: "kpi" }, el("div", { class: "label" }, lbl), el("div", { class: "v", title: title ?? v }, v));
  $("#kpis").replaceChildren(
    kpi("Open tabs now", String(openTabs)),
    kpi("Sites visited", String(domains.length)),
    kpi("Top site", domains[0]?.label ?? "None"),
    kpi(single ? "Busiest hour" : "Busiest day", peak?.ms ? (single ? `${peak.hh} ${peak.ap}` : peak.short) : "None", peak?.long)
  );

  last = cols;
  const act = $("#activity");
  act.setAttribute("aria-label", single ? "Active time by hour" : "Active time by day");
  columnChart(act, cols);

  // projects
  $("#projects-card").hidden = !projectsOn;
  document.querySelector(".grid2").classList.toggle("no-projects", !projectsOn);
  if (projectsOn) $("#projects").replaceChildren(rankedBars(agg.projects, total, { focusKey: focus }));
  $("#domains").replaceChildren(rankedBars(domains, total, { focusKey: focus }));

  const pages = agg.pages;
  $("#pages").replaceChildren(rankedBars(pages, total, { limit: 11 }));

  if (focus && range === "today") {
    const i = focus.indexOf(":");
    const kind = focus.slice(0, i), key = focus.slice(i + 1);
    const hit = domains.find((d) => d.key === focus);
    const name = kind === "project" ? `project "${projectsAll.find((p) => p.id === key)?.name ?? key}"` : key;
    const ms = hit?.ms ?? rows.filter((r) => kind === "project" && r.projectId === key).reduce((s, r) => s + r.activeMs, 0);
    $("#focus-note").textContent = ms ? `You've spent ${formatDuration(ms)} on ${name} today.` : "";
  } else $("#focus-note").textContent = "";
}

async function main() {
  ({ config } = await getConfig());
  for (const b of document.querySelectorAll("#ranges button")) {
    b.addEventListener("click", () => { range = b.dataset.range; render(); });
  }
  let rt;
  window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => last && columnChart($("#activity"), last), 150); });
  await render();
  setInterval(render, 30000);
}

main();
