import { getConfig, formatDuration } from "../../lib/config.js";
import { db } from "../../lib/db.js";
import { dayKey, timeAgo, isIgnored, formatClock, liveTodayMs } from "../../lib/util.js";
import { groupByDomain, groupByRecency, groupByWindow, findStale, lastUsed } from "../../lib/views.js";
import { suggest, downloadModel } from "../../ai/engine.js";

const $ = (s) => document.querySelector(s);
const send = (msg) => chrome.runtime.sendMessage(msg);
const ALL_VIEWS = ["window", "project", "domain", "recency", "stale", "parked"];
let VIEWS = ALL_VIEWS;
const projectsOn = () => config.features.projects;
const GROUP_COLORS = { grey: "#5f6368", blue: "#1a73e8", red: "#d93025", yellow: "#f9ab00", green: "#188038", pink: "#d01884", purple: "#a142f4", cyan: "#007b83", orange: "#fa903e" };

const state = {
  view: null,
  collapsed: new Set(JSON.parse(localStorage.getItem("collapsed") || "[]")),
  selected: new Set(),
  ai: { running: false, error: null, at: 0 },
  dl: { running: false, progress: 0, error: null },
  edits: new Map(), // suggestion sig -> { name, removed:Set }
};

let config;
let data;
let visibleGroupKeys = [];

function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") n.className = v;
    else if (k === "style") n.style.cssText = v;
    else if (k === "value") n.value = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) n.append(c);
  return n;
}
const stop = (fn) => (e) => { e.stopPropagation(); fn(e); };

const ICONS = {
  // tray with a down arrow: "put away"
  park: "M4 13v5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5M12 4v10m0 0-4-4m4 4 4-4",
  close: "M6 6l12 12M18 6 6 18",
};
function iconButton(name, title, onclick) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return el("button", { class: `icon-btn x ${name}`, title, "aria-label": title, onclick: stop(onclick) }, svg);
}

/** Small in-panel dialog (native prompt/confirm aren't reliable in side panels). */
function ask(message, { value, confirmOnly = false, okLabel = "OK" } = {}) {
  return new Promise((resolve) => {
    const input = confirmOnly ? null : el("input", { type: "text", value: value ?? "" });
    const dlg = el("dialog", { class: "ask" },
      el("form", { method: "dialog" },
        el("p", {}, message),
        input,
        el("div", { class: "ask-actions" },
          el("button", { value: "cancel", formnovalidate: true }, "Cancel"),
          el("button", { value: "ok", class: "primary" }, okLabel))));
    document.body.append(dlg);
    dlg.addEventListener("close", () => {
      const ok = dlg.returnValue === "ok";
      dlg.remove();
      resolve(confirmOnly ? ok : ok ? input.value.trim() || null : null);
    });
    dlg.showModal();
    input?.select();
  });
}

function favicon(r) {
  if (r.favIconUrl && /^(https?:|data:)/.test(r.favIconUrl)) {
    const img = el("img", { src: r.favIconUrl, alt: "" });
    img.onerror = () => img.replaceWith(el("span", { class: "fav" }));
    return img;
  }
  return el("span", { class: "fav" });
}

async function load() {
  await send({ type: "flush" }).catch(() => {});
  const [recs, liveTabs, store, session, projects, windows] = await Promise.all([
    db.all("tabs"),
    chrome.tabs.query({}),
    chrome.storage.local.get(["snoozes", "suggestions"]),
    chrome.storage.session.get(["current", "configWarnings"]),
    db.all("projects"),
    chrome.windows.getAll({ windowTypes: ["normal"] }).then(async (ws) => {
      const here = await chrome.windows.getCurrent().catch(() => null);
      return ws.map((w) => ({ ...w, focused: w.id === here?.id }));
    }),
  ]);
  const live = new Map(liveTabs.map((t) => [t.id, t]));
  const open = recs.filter((r) => r.status === "open" && live.has(r.tabId) && !isIgnored(r.url, config));
  const parked = recs.filter((r) => r.status === "parked");
  const today = await db.byIndex("timelog", "day", dayKey(Date.now(), config));
  const openIds = new Set(open.map((r) => r.id));
  // Drop suggestion items whose tabs have gone away.
  const suggestions = (store.suggestions ?? [])
    .map((s) => ({ ...s, items: s.items.filter((i) => openIds.has(i.id)) }))
    .filter((s) => s.items.length >= (s.kind === "add" ? 1 : 2));
  // The highlighted tab: the active tab of the window this panel belongs to. If that isn't a
  // tracked tab (e.g. the panel was opened as a page), fall back to the tab being counted.
  const here = windows.find((w) => w.focused)?.id;
  const activeHere = liveTabs.find((t) => t.active && t.windowId === here && open.some((r) => r.tabId === t.id));
  const activeTabId = activeHere?.id ?? session.current?.tabId ?? null;
  return {
    activeTabId,
    open, parked, live, windows, projects: projects.filter((p) => !p.archived).sort((a, b) => b.lastActiveAt - a.lastActiveAt),
    snoozes: store.snoozes ?? {}, suggestions, current: session.current, warnings: session.configWarnings ?? [], today,
  };
}

// ---------- rows and groups ----------
function moveSelect(r, d) {
  return el(
    "select",
    { class: "move", title: "Move to project", onclick: (e) => e.stopPropagation(), onchange: async (e) => {
      const v = e.target.value;
      if (v === "__new") {
        const name = await ask("New project name");
        if (name) await send({ type: "newProject", name, ids: [r.id] });
      } else await send({ type: "moveTabs", ids: [r.id], projectId: v || null });
      refresh();
    } },
    el("option", { value: "__", disabled: true, selected: true }, "Move to…"),
    d.projects.filter((p) => p.id !== r.projectId).map((p) => el("option", { value: p.id }, p.name)),
    r.projectId ? el("option", { value: "" }, "Unsorted") : null,
    el("option", { value: "__new" }, "New project…")
  );
}

function tabRow(r, d, { meta, selectable, parkedRow, movable, onRemove } = {}) {
  // Suggestion rows (onRemove) repeat tabs shown elsewhere; keep the highlight and timer on one row.
  const isCurrent = d.activeTabId != null && d.activeTabId === r.tabId && !parkedRow && !onRemove;
  const check = selectable
    ? el("input", {
        type: "checkbox",
        checked: state.selected.has(r.id),
        onclick: (e) => e.stopPropagation(),
        onchange: (e) => {
          e.target.checked ? state.selected.add(r.id) : state.selected.delete(r.id);
          renderToolbar(d);
        },
      })
    : null;
  let x;
  if (onRemove) x = el("button", { class: "link x", title: "Leave this tab out", onclick: stop(onRemove) }, "✕");
  else if (parkedRow) x = el("button", { class: "link x", title: "Remove from parked", onclick: stop(() => act("deleteParked", [r.id])) }, "✕");
  else x = [
    iconButton("park", "Park: close this tab but keep it under Parked", () => act("park", [r.id])),
    iconButton("close", "Close tab", () => act("close", [r.id])),
  ];
  return el(
    "div",
    {
      class: `row${isCurrent ? " current" : ""}`,
      title: r.url,
      onclick: () => (parkedRow ? act("reopen", [r.id]) : send({ type: "focus", tabId: r.tabId })),
    },
    check,
    favicon(r),
    el("div", { class: "text" }, el("div", { class: "title" }, r.title || r.url), el("div", { class: "meta" }, meta)),
    isCurrent ? liveTimer(r, d) : null,
    movable && projectsOn() ? moveSelect(r, d) : null,
    x
  );
}

function groupBlock(g, d, rowOpts, actions, { dot, cls } = {}) {
  visibleGroupKeys.push(g.key);
  const collapsed = state.collapsed.has(g.key);
  const head = el(
    "div",
    {
      class: "group-head",
      onclick: () => {
        collapsed ? state.collapsed.delete(g.key) : state.collapsed.add(g.key);
        saveCollapsed();
        render();
      },
    },
    el("span", { class: "chev" }, collapsed ? "▸" : "▾"),
    dot ? el("span", { class: "dot", style: `background:${dot}` }) : null,
    el("span", { class: "name" }, g.name),
    el("span", { class: "actions" }, actions?.(g)),
    el("span", { class: "count" }, g.extra ?? String(g.items.length))
  );
  return el("section", { class: `group${collapsed ? " collapsed" : ""} ${cls ?? ""}` }, head, el("div", { class: "rows" }, g.items.map((r) => tabRow(r, d, rowOpts(r)))));
}

function saveCollapsed() {
  localStorage.setItem("collapsed", JSON.stringify([...state.collapsed]));
}

const groupActions = (g) => [
  el("button", { class: "link", title: "Close these tabs but keep them under Parked", onclick: stop(() => act("park", g.items.map((r) => r.id))) }, "Park all"),
  el("button", { class: "link", title: "Close these tabs", onclick: stop(() => act("close", g.items.map((r) => r.id))) }, "Close all"),
];

function todayMs(d, url) {
  return d.today.filter((t) => t.url === url).reduce((s, t) => s + t.activeMs, 0);
}

// ---------- active tab timer ----------
/** Badge on the active tab's row: its total active time today, ticking while it is being counted. */
function liveTimer(r, d) {
  const t = el("span", { class: "live-timer", "data-url": r.url });
  paintTimer(t, d, Date.now());
  return t;
}
function paintTimer(t, d, now) {
  const { ms, ticking } = liveTodayMs(todayMs(d, t.dataset.url), d.current, d.activeTabId, now);
  t.textContent = formatClock(ms);
  t.classList.toggle("paused", !ticking);
  t.title = ticking ? "Active time on this page today" : "Active time on this page today (paused: idle or window not focused)";
}
/** Runs every second; touches only the timer text, never redraws the list. */
function tickTimer() {
  const t = document.querySelector(".row.current .live-timer");
  if (t && data) paintTimer(t, data, Date.now());
}
let scrolledTo = null;
function scrollToActive() {
  if (data.activeTabId === scrolledTo) return;
  const row = document.querySelector(".row.current");
  if (!row) return;
  scrolledTo = data.activeTabId;
  row.scrollIntoView({ block: "nearest" });
}

function metaFor(r, d) {
  const parts = [];
  const ms = todayMs(d, r.url);
  // The active tab shows its time in the live timer badge instead.
  if (ms >= 60000 && r.tabId !== d.activeTabId) parts.push(`${formatDuration(ms)} today`);
  parts.push(`used ${timeAgo(Date.now() - lastUsed(r, config))}`);
  return parts.join(" · ");
}

async function act(type, ids) {
  await send({ type, ids });
  state.selected.clear();
  await refresh();
}

// ---------- AI suggestions ----------
async function runAI(force = false) {
  if (state.ai.running || !config.ai.enabled || !projectsOn()) return;
  const every = (config.ai.recluster_interval_min ?? 15) * 60000;
  if (!force && Date.now() - state.ai.at < every) return;
  state.ai.running = true;
  render();
  try {
    const res = await suggest(config);
    state.ai.error = res.error;
  } catch (e) {
    state.ai.error = e.message;
  } finally {
    state.ai.running = false;
    state.ai.at = Date.now();
    await refresh();
  }
}

function suggestionCard(s, d) {
  const edit = state.edits.get(s.sig) ?? { name: s.name, removed: new Set() };
  state.edits.set(s.sig, edit);
  const items = s.items.filter((i) => !edit.removed.has(i.id));
  const recs = items.map((i) => d.open.find((r) => r.id === i.id)).filter(Boolean);
  const isAdd = s.kind === "add";
  const target = isAdd ? d.projects.find((p) => p.id === s.projectId) : null;
  const nameInput = isAdd
    ? el("span", { class: "s-name" }, "Add to ", el("strong", {}, target?.name ?? s.name))
    : el("input", { class: "s-name-input", value: edit.name, title: "Rename before accepting", oninput: (e) => (edit.name = e.target.value) });
  const merge = !isAdd && d.projects.length
    ? el("select", { class: "merge", title: "Merge into an existing project", onchange: async (e) => {
        if (!e.target.value) return;
        await send({ type: "acceptSuggestion", suggestion: { ...s, kind: "add", projectId: e.target.value, items } });
        state.edits.delete(s.sig);
        refresh();
      } },
      el("option", { value: "" }, "Merge into…"),
      d.projects.map((p) => el("option", { value: p.id }, p.name)))
    : null;
  return el(
    "div",
    { class: "suggestion" },
    el("div", { class: "s-head" }, nameInput, el("span", { class: "conf", title: "How similar these tabs are" }, `${Math.round(s.confidence * 100)}%`)),
    el("div", { class: "rows" }, recs.map((r) => tabRow(r, d, { meta: r.domain, onRemove: () => { edit.removed.add(r.id); render(); } }))),
    el(
      "div",
      { class: "s-actions" },
      el("button", { class: "primary", disabled: recs.length < 1, onclick: async () => {
        await send({ type: "acceptSuggestion", suggestion: { ...s, items }, name: isAdd ? undefined : edit.name });
        state.edits.delete(s.sig);
        refresh();
      } }, isAdd ? "Add" : "Create group"),
      merge,
      el("button", { class: "link", onclick: async () => { await send({ type: "dismissSuggestion", sig: s.sig }); state.edits.delete(s.sig); refresh(); } }, "Dismiss")
    )
  );
}

function modelCard() {
  const dl = state.dl;
  return el(
    "div",
    { class: "model-card" },
    el("strong", {}, "Set up on-device AI"),
    el("p", {}, "cleantabs needs a small AI model (about 23 MB) to suggest project groups. It's downloaded once from Hugging Face and stored in this browser. Your tabs are never sent anywhere."),
    dl.running
      ? el("div", { class: "progress" }, el("div", { class: "progress-bar", style: `width:${Math.round(dl.progress * 100)}%` }))
      : null,
    dl.error ? el("p", { class: "dl-error" }, dl.error) : null,
    el("button", { id: "download-model", class: "primary", disabled: dl.running, onclick: async () => {
      Object.assign(state.dl, { running: true, progress: 0, error: null });
      render();
      let last = 0;
      try {
        await downloadModel((p) => {
          state.dl.progress = p;
          if (p - last > 0.02 || p === 1) { last = p; render(); }
        });
        state.ai.error = null;
        state.dl.running = false;
        await runAI(true);
      } catch (e) {
        Object.assign(state.dl, { running: false, error: e.message });
        render();
      }
    } }, dl.running ? `Downloading… ${Math.round(dl.progress * 100)}%` : "Download AI model")
  );
}

function renderProjects(d) {
  const blocks = [];
  if (!config.ai.enabled) {
    blocks.push(el("div", { class: "note" }, "AI grouping is turned off in config.yaml (ai.enabled)."));
  } else if (state.ai.error === "MODEL_MISSING") {
    blocks.push(modelCard());
  } else if (state.ai.error) {
    blocks.push(el("div", { class: "warning" }, `AI grouping failed: ${state.ai.error}`));
  }
  if (d.suggestions.length) {
    blocks.push(el("div", { class: "s-wrap" }, el("div", { class: "s-title" }, `Suggested groups (${d.suggestions.length})`), d.suggestions.map((s) => suggestionCard(s, d))));
  }
  for (const p of d.projects) {
    const items = d.open.filter((r) => r.projectId === p.id);
    const parkedN = d.parked.filter((r) => r.projectId === p.id).length;
    const ms = d.today.filter((t) => t.projectId === p.id).reduce((s, t) => s + t.activeMs, 0);
    const g = { key: `project:${p.id}`, name: p.name, items, extra: `${items.length}${parkedN ? ` +${parkedN} parked` : ""}${ms >= 60000 ? ` · ${formatDuration(ms)}` : ""}` };
    blocks.push(
      groupBlock(g, d, (r) => ({ meta: `${r.domain} · ${metaFor(r, d)}`, movable: true }), (g) => [
        el("button", { class: "link", onclick: stop(async () => { const n = await ask("Rename project", { value: p.name, okLabel: "Rename" }); if (n) { await send({ type: "renameProject", id: p.id, name: n }); refresh(); } }) }, "Rename"),
        ...groupActions(g),
        el("button", { class: "link danger", title: "Ungroup these tabs and forget the project", onclick: stop(async () => { if (await ask(`Delete project "${p.name}"? Its tabs stay open, just ungrouped.`, { confirmOnly: true, okLabel: "Delete" })) { await send({ type: "deleteProject", id: p.id }); refresh(); } }) }, "Delete"),
      ], { dot: GROUP_COLORS[p.color] ?? "#888" })
    );
  }
  const projIds = new Set(d.projects.map((p) => p.id));
  const unsorted = d.open.filter((r) => !r.projectId || !projIds.has(r.projectId));
  if (unsorted.length) {
    blocks.push(groupBlock({ key: "project:none", name: "Unsorted", items: unsorted }, d, (r) => ({ meta: `${r.domain} · ${metaFor(r, d)}`, movable: true }), groupActions, { cls: "unsorted" }));
  }
  if (!d.projects.length && !d.suggestions.length && !state.ai.error) {
    blocks.unshift(el("div", { class: "note" }, state.ai.running ? "Looking for related tabs…" : "No projects yet. Click “Suggest groups” to let the on-device AI find related tabs."));
  }
  return blocks;
}

// ---------- toolbar ----------
function renderToolbar(d) {
  const bar = $("#toolbar");
  bar.replaceChildren();
  if (state.view === "project" && config.ai.enabled) {
    bar.append(
      el("button", { id: "suggest-btn", disabled: state.ai.running, onclick: () => runAI(true) }, state.ai.running ? "Thinking…" : "Suggest groups"),
      el("span", { class: "muted small" }, state.ai.at ? `checked ${timeAgo(Date.now() - state.ai.at)}` : "runs on this computer only"),
    );
  } else if (state.view === "stale") {
    const all = findStale(d.open, d.live, config, d.snoozes).flatMap((g) => g.items);
    if (!all.length) return;
    const ids = [...state.selected];
    const n = ids.length;
    const def = config.stale.default_action;
    bar.append(
      el("button", { class: "link", onclick: () => { all.forEach((r) => state.selected.add(r.id)); render(); } }, "Select all"),
      el("button", { class: "link", onclick: () => { state.selected.clear(); render(); } }, "None"),
      el("span", { class: "spacer" }),
      el("button", { class: def === "park" ? "primary" : "", disabled: !n, title: "Close but keep under Parked", onclick: () => act("park", ids) }, `Park ${n || ""}`),
      el("button", { class: def === "close" ? "primary" : "", disabled: !n, onclick: () => act("close", ids) }, `Close ${n || ""}`),
      el("button", {
        disabled: !n,
        title: `Hide from this list for ${config.stale.snooze}`,
        onclick: async () => {
          await send({ type: "snooze", urls: d.open.filter((r) => state.selected.has(r.id)).map((r) => r.url) });
          state.selected.clear();
          refresh();
        },
      }, "Keep")
    );
  } else if (state.view === "parked" && d.parked.length) {
    bar.append(el("span", { class: "muted" }, "Parked tabs are closed but remembered. Click one to reopen it."));
  }
}

function updateCollapseButton() {
  const btn = $("#collapse-all");
  const allCollapsed = visibleGroupKeys.length > 0 && visibleGroupKeys.every((k) => state.collapsed.has(k));
  btn.textContent = allCollapsed ? "Expand all" : "Collapse all";
  btn.title = allCollapsed ? "Expand every group in this view" : "Collapse every group in this view";
  btn.disabled = !visibleGroupKeys.length;
  btn.onclick = () => {
    for (const k of visibleGroupKeys) allCollapsed ? state.collapsed.delete(k) : state.collapsed.add(k);
    saveCollapsed();
    render();
  };
}

// ---------- main render ----------
function render() {
  if (!data) return;
  const d = data;
  visibleGroupKeys = [];
  for (const b of document.querySelectorAll("nav button")) b.classList.toggle("active", b.dataset.view === state.view);

  const stale = findStale(d.open, d.live, config, d.snoozes);
  const staleN = stale.reduce((s, g) => s + g.items.length, 0);
  $("#stale-count").textContent = staleN ? String(staleN) : "";
  $("#parked-count").textContent = d.parked.length ? String(d.parked.length) : "";
  if ($("#suggest-count")) $("#suggest-count").textContent = d.suggestions.length && projectsOn() ? "●" : "";
  const total = d.today.reduce((s, t) => s + t.activeMs, 0);
  $("#summary").textContent = `${d.open.length} tabs · ${formatDuration(total)} today`;

  if (!document.querySelector("#warnings .fatal")) $("#warnings").replaceChildren(...d.warnings.map((w) => el("div", { class: "warning" }, `config.yaml: ${w}`)));
  renderToolbar(d);

  const list = $("#list");
  list.classList.toggle("selectable", state.view === "stale");
  let blocks = [];
  if (state.view === "project") {
    blocks = renderProjects(d);
  } else if (state.view === "window") {
    const names = new Map(d.projects.map((p) => [p.id, p.name]));
    blocks = groupByWindow(d.open, d.live, d.windows, names).map((g) =>
      groupBlock(g, d, (r) => ({ meta: `${names.get(r.projectId) ?? r.domain} · ${metaFor(r, d)}`, movable: true }), (g) => [
        el("button", { class: "link", title: "Bring this window to the front", onclick: stop(() => chrome.windows.update(g.windowId, { focused: true })) }, "Show"),
        ...groupActions(g),
      ])
    );
  } else if (state.view === "domain") {
    blocks = groupByDomain(d.open).map((g) => groupBlock(g, d, (r) => ({ meta: metaFor(r, d) }), (g) => [
      el("button", { class: "link", title: `Move all ${g.name} tabs into one new window`, onclick: stop(async () => {
        await send({ type: "moveToNewWindow", tabIds: g.items.map((r) => r.tabId) });
        refresh();
      }) }, "Own window"),
      ...groupActions(g),
    ]));
  } else if (state.view === "recency") {
    blocks = groupByRecency(d.open, config).map((g) => groupBlock(g, d, (r) => ({ meta: `${r.domain} · ${metaFor(r, d)}` }), groupActions));
  } else if (state.view === "stale") {
    blocks = stale.map((g) => groupBlock(g, d, (r) => ({ meta: `${r.domain} · ${r.staleReason}`, selectable: true })));
    if (!blocks.length) blocks = [el("div", { class: "empty" }, "No stale tabs. Nice and tidy.")];
  } else if (state.view === "parked") {
    const names = new Map(d.projects.map((p) => [p.id, p.name]));
    const groups = new Map();
    for (const r of d.parked) {
      const k = names.has(r.projectId) ? `parked:${r.projectId}` : `parked:domain:${r.domain}`;
      if (!groups.has(k)) groups.set(k, { key: k, name: names.get(r.projectId) ?? r.domain, items: [] });
      groups.get(k).items.push(r);
    }
    blocks = [...groups.values()].map((g) =>
      groupBlock(g, d, (r) => ({ meta: `${r.domain} · parked ${timeAgo(Date.now() - (r.closedAt ?? 0))}`, parkedRow: true }), (g) => [
        el("button", { class: "link", onclick: stop(() => act("reopen", g.items.map((r) => r.id))) }, "Reopen all"),
      ])
    );
    if (!blocks.length) blocks = [el("div", { class: "empty" }, "Nothing parked. Park tabs from the Stale view or any group to close them without losing them.")];
  }
  // Keep focus in a suggestion name box while the list refreshes.
  const focused = document.activeElement?.classList?.contains("s-name-input") ? document.activeElement : null;
  if (focused) return; // don't wipe what the user is typing; next refresh will catch up
  list.replaceChildren(...blocks);
  updateCollapseButton();
  scrollToActive();
}

function showFatal(err) {
  const msg = String(err?.message || err);
  $("#warnings").replaceChildren(el("div", { class: "warning" }, `Something went wrong: ${msg}`, el("br"), "Try the reload button on cleantabs in edge://extensions or chrome://extensions."));
}
window.addEventListener("error", (e) => showFatal(e.error || e.message));
window.addEventListener("unhandledrejection", (e) => showFatal(e.reason));

async function refresh() {
  try {
    data = await load();
  } catch (e) {
    showFatal(e);
    return;
  }
  render();
}

let timer;
function scheduleRefresh() {
  clearTimeout(timer);
  timer = setTimeout(refresh, 250);
}

async function main() {
  ({ config } = await getConfig());
  VIEWS = projectsOn() ? ALL_VIEWS : ALL_VIEWS.filter((v) => v !== "project");
  if (!projectsOn()) document.querySelector('nav button[data-view="project"]').remove();
  const initial = localStorage.getItem("view") || config.views.default_view;
  state.view = VIEWS.includes(initial) ? initial : VIEWS.includes(config.views.default_view) ? config.views.default_view : "window";
  for (const b of document.querySelectorAll("nav button")) {
    b.addEventListener("click", () => {
      state.view = b.dataset.view;
      state.selected.clear();
      localStorage.setItem("view", state.view);
      render();
    });
  }
  $("#open-stats").addEventListener("click", () => send({ type: "openStats" }));
  for (const ev of ["onCreated", "onRemoved", "onUpdated", "onActivated", "onMoved", "onAttached", "onDetached"]) chrome.tabs[ev].addListener(scheduleRefresh);
  chrome.windows.onCreated.addListener(scheduleRefresh);
  chrome.windows.onRemoved.addListener(scheduleRefresh);
  chrome.storage.onChanged.addListener((changes, area) => { if (area === "local" && changes.suggestions) scheduleRefresh(); });
  // Counting started, stopped (idle, window lost focus) or moved to another tab: update the
  // highlight and timer. Plain clock restarts on each save keep the same tabId and are ignored,
  // since every refresh itself saves.
  chrome.storage.onChanged.addListener((changes, area) => {
    const c = area === "session" && changes.current;
    if (c && (c.oldValue?.tabId ?? null) !== (c.newValue?.tabId ?? null)) scheduleRefresh();
  });
  setInterval(refresh, Math.max(5, config.ui.refresh_sec) * 1000);
  setInterval(tickTimer, 1000);
  setInterval(() => runAI(false), 60000);
  await refresh();
  runAI(false);
}

main();
