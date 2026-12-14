// In-memory stand-in for the chrome.* APIs the service worker uses, plus a controllable clock.
// Lets the real src/background/sw.js run under `node --test` with fake-indexeddb.
import "fake-indexeddb/auto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const EXT = "chrome-extension://testid/";

function event() {
  const listeners = [];
  return {
    listeners,
    addListener: (f) => listeners.push(f),
    removeListener: (f) => listeners.splice(listeners.indexOf(f) >>> 0, 1),
    hasListener: (f) => listeners.includes(f),
    /** Calls every listener; returns their results (sw.js returns its serial() promise). */
    fire: (...args) => Promise.all(listeners.map((f) => f(...args))),
  };
}

function globMatch(pattern, s) {
  const re = new RegExp("^" + pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
  return re.test(s);
}

function storageArea() {
  let data = {};
  return {
    get data() { return data; },
    reset() { data = {}; },
    async get(keys) {
      if (keys == null) return structuredClone(data);
      const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      const out = {};
      for (const k of list) if (k in data) out[k] = structuredClone(data[k]);
      return out;
    },
    async set(obj) { Object.assign(data, structuredClone(obj)); },
    async remove(keys) { for (const k of [].concat(keys)) delete data[k]; },
  };
}

export function installFakeChrome() {
  const clock = { now: new Date(2026, 11, 14, 10, 0, 0).getTime() };
  const realNow = Date.now;
  Date.now = () => clock.now;

  const s = {
    tabs: new Map(), // id -> tab
    windows: new Map(), // id -> { id, focused, type }
    focusedWindow: null, // id of the focused window, or null when the browser is in the background
    lastFocusedWindow: null,
    idle: "active",
    nextId: 100,
    notifications: new Map(),
    alarms: new Map(),
    panelBehavior: null,
    groups: new Map(), // id -> { id, windowId, title, color, collapsed }
    configText: fs.readFileSync(ROOT + "/config.yaml", "utf8"),
  };

  const tabsApi = {
    onCreated: event(), onUpdated: event(), onActivated: event(), onRemoved: event(), onReplaced: event(),
    async query(q = {}) {
      return [...s.tabs.values()]
        .filter((t) => (q.active === undefined || t.active === q.active) && (q.windowId === undefined || t.windowId === q.windowId) && (q.url === undefined || globMatch(q.url, t.url)))
        .map((t) => ({ ...t }));
    },
    async get(id) {
      const t = s.tabs.get(id);
      if (!t) throw new Error(`No tab with id: ${id}.`);
      return { ...t };
    },
    async create({ url = "about:blank", active = true, windowId } = {}) {
      return { ...fake.openTab(url, { active, windowId, fire: true, status: "loading" }) };
    },
    async update(id, props) {
      const t = s.tabs.get(id);
      if (!t) throw new Error(`No tab with id: ${id}.`);
      if (props.active) fake.activate(id, { fire: false });
      if (props.url !== undefined) t.url = props.url;
      if (props.pinned !== undefined) t.pinned = props.pinned;
      return { ...t };
    },
    async remove(ids) {
      for (const id of [].concat(ids)) {
        if (!s.tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
        fake.closeTab(id);
      }
    },
    async move(ids, { windowId, index }) {
      for (const id of [].concat(ids)) {
        const t = s.tabs.get(id);
        t.windowId = windowId;
        t.index = index === -1 ? [...s.tabs.values()].filter((x) => x.windowId === windowId).length : index;
      }
    },
    /** Native tab groups, enough for projects.js: create/extend a group, ungroup. */
    async group({ tabIds, groupId, createProperties }) {
      let g = groupId !== undefined ? s.groups.get(groupId) : null;
      if (!g) {
        const first = s.tabs.get([].concat(tabIds)[0]);
        g = { id: s.nextId++, windowId: createProperties?.windowId ?? first.windowId, title: "", color: "grey", collapsed: false };
        s.groups.set(g.id, g);
      }
      for (const id of [].concat(tabIds)) s.tabs.get(id).groupId = g.id;
      return g.id;
    },
    async ungroup(ids) {
      for (const id of [].concat(ids)) {
        const t = s.tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        t.groupId = -1;
      }
    },
  };

  const chrome = {
    tabs: tabsApi,
    windows: {
      onFocusChanged: event(),
      async getLastFocused() {
        const id = s.focusedWindow ?? s.lastFocusedWindow;
        if (id == null) throw new Error("No last-focused window");
        return { ...s.windows.get(id), focused: s.focusedWindow === id };
      },
      async getAll({ populate } = {}) {
        return [...s.windows.values()].map((w) => ({ ...w, focused: s.focusedWindow === w.id, tabs: populate ? [...s.tabs.values()].filter((t) => t.windowId === w.id) : undefined }));
      },
      async update(id, { focused }) { if (focused) fake.focusWindow(id, { fire: false }); return { ...s.windows.get(id) }; },
      async create({ tabId } = {}) {
        const w = fake.openWindow({ focus: true });
        if (tabId != null) await tabsApi.move(tabId, { windowId: w.id, index: 0 });
        return w;
      },
    },
    idle: {
      onStateChanged: event(),
      async queryState() { return s.idle; },
      setDetectionInterval(sec) { s.idleInterval = sec; },
    },
    storage: { session: storageArea(), local: storageArea() },
    alarms: {
      onAlarm: event(),
      async create(name, info) { s.alarms.set(name, info); },
    },
    notifications: {
      onClicked: event(),
      async create(id, opts) { s.notifications.set(id, opts); return id; },
      async clear(id) { return s.notifications.delete(id); },
      async getAll() { return Object.fromEntries(s.notifications); },
    },
    runtime: {
      onInstalled: event(), onStartup: event(), onMessage: event(),
      getURL: (p) => EXT + p.replace(/^\//, ""),
    },
    sidePanel: { async setPanelBehavior(b) { s.panelBehavior = b; } },
    commands: { onCommand: event() },
    tabGroups: {
      onUpdated: event(), onRemoved: event(),
      async get(id) {
        const g = s.groups.get(id);
        if (!g || ![...s.tabs.values()].some((t) => t.groupId === id)) throw new Error(`No group with id: ${id}.`);
        return { ...g };
      },
      async query(q = {}) {
        return [...s.groups.values()].filter((g) => [...s.tabs.values()].some((t) => t.groupId === g.id) && (q.windowId === undefined || g.windowId === q.windowId) && (q.title === undefined || g.title === q.title)).map((g) => ({ ...g }));
      },
      async update(id, props) { Object.assign(s.groups.get(id), props); return { ...s.groups.get(id) }; },
    },
  };

  const fake = {
    chrome, state: s, clock,
    restoreClock() { Date.now = realNow; },
    /** Back to an empty browser: no windows or tabs, active user, empty storage. */
    reset(now) {
      clock.now = now;
      for (const k of ["tabs", "windows", "notifications", "alarms", "groups"]) s[k].clear();
      s.focusedWindow = s.lastFocusedWindow = null;
      s.idle = "active";
      chrome.storage.session.reset();
      chrome.storage.local.reset();
    },
    advance(ms) { clock.now += ms; },
    openWindow({ focus = true } = {}) {
      const w = { id: s.nextId++, type: "normal" };
      s.windows.set(w.id, w);
      if (focus) fake.focusWindow(w.id, { fire: false });
      return { ...w, focused: focus };
    },
    /** Adds a tab like the browser would. fire: dispatch onCreated (and onActivated when active). */
    openTab(url, { windowId, active = true, fire = false, title, status = "complete", pinned = false, audible = false } = {}) {
      windowId ??= s.focusedWindow ?? s.lastFocusedWindow ?? fake.openWindow().id;
      const index = [...s.tabs.values()].filter((t) => t.windowId === windowId).length;
      const t = { id: s.nextId++, windowId, index, url, title: title ?? url, status, active: false, pinned, audible, favIconUrl: "", groupId: -1 };
      s.tabs.set(t.id, t);
      if (fire) tabsApi.onCreated.fire({ ...t });
      if (active) fake.activate(t.id, { fire });
      return t;
    },
    activate(id, { fire = true } = {}) {
      const t = s.tabs.get(id);
      for (const o of s.tabs.values()) if (o.windowId === t.windowId) o.active = o.id === id;
      return fire ? tabsApi.onActivated.fire({ tabId: id, windowId: t.windowId }) : Promise.resolve();
    },
    closeTab(id) {
      const t = s.tabs.get(id);
      s.tabs.delete(id);
      return tabsApi.onRemoved.fire(id, { windowId: t.windowId, isWindowClosing: false });
    },
    focusWindow(id, { fire = true } = {}) {
      s.focusedWindow = id;
      if (id != null) s.lastFocusedWindow = id;
      return fire ? chrome.windows.onFocusChanged.fire(id ?? -1) : Promise.resolve();
    },
    setIdle(state) {
      s.idle = state;
      return chrome.idle.onStateChanged.fire(state);
    },
    /** Sends a runtime message the way the side panel does and returns the response. */
    send(msg) {
      return new Promise((resolve) => {
        for (const f of chrome.runtime.onMessage.listeners) f(msg, {}, resolve);
      });
    },
    /** Waits until all queued service-worker work (and work it triggered) has run. */
    async settle() {
      for (let i = 0; i < 4; i++) await fake.send({ type: "__settle" });
    },
    alarm(name) { return chrome.alarms.onAlarm.fire({ name, scheduledTime: clock.now }); },
    /** Clears every listener so a fresh copy of sw.js can be imported (simulated worker restart). */
    dropListeners() {
      const walk = (o) => {
        for (const v of Object.values(o)) {
          if (v && typeof v === "object") {
            if (Array.isArray(v.listeners)) v.listeners.length = 0;
            else walk(v);
          }
        }
      };
      walk(chrome);
    },
  };

  globalThis.chrome = chrome;
  globalThis.fetch = async (url) => {
    if (String(url) === EXT + "config.yaml") return { ok: true, text: async () => s.configText };
    throw new Error("network access in tests: " + url);
  };
  return fake;
}

let swCount = 0;
/** Imports a fresh copy of the service worker (each import registers its listeners again). */
export async function loadServiceWorker() {
  await import(new URL(`../../src/background/sw.js?copy=${swCount++}`, import.meta.url).href);
}

/** Empties every IndexedDB store the extension uses. */
export async function clearDb() {
  const { db } = await import("../../src/lib/db.js");
  for (const store of ["tabs", "timelog", "projects", "embeddings", "feedback"]) {
    const all = await db.all(store);
    for (const r of all) {
      const key = store === "timelog" ? [r.day, r.url] : store === "embeddings" ? r.text : store === "feedback" ? r.url : r.id;
      await db.delete(store, key);
    }
  }
}
