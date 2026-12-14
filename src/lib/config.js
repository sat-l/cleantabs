// Loads config.yaml (bundled with the extension), merges it over defaults and validates it.
import yaml from "../../vendor/js-yaml.mjs";

export const DEFAULTS = {
  tracking: {
    idle_threshold_sec: 60,
    flush_interval_sec: 30,
    ignore_url_prefixes: ["chrome://", "edge://", "about:", "chrome-extension://", "extension://", "devtools://"],
  },
  features: { projects: false },
  views: { default_view: "window", recency_buckets: ["10m", "1h", "6h", "1d"], recency_by: "last_used", strip_www: true },
  stale: {
    never_activated_after: "1h",
    inactive_after: "1d",
    snooze: "1d",
    exclude_pinned: true,
    exclude_audible: true,
    exclude_domains: [],
    default_action: "park",
  },
  stats: {
    auto_open: {
      enabled: true,
      threshold_min: 30,
      repeat_every_min: 30,
      applies_to: ["project", "domain"],
      mode: "notification",
      quiet_hours: null,
    },
    day_starts_at: "04:00",
    week_starts_on: "monday",
  },
  ai: {},
  tab_groups: {},
  history: { park_on_close: true, retention_days: 90, archive_after_inactive: "14d" },
  ui: { open_side_panel_on_action_click: true, refresh_sec: 15 },
};

const UNITS = { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 };

/** "10m" -> 600000. Returns null when the string is not a duration. */
export function parseDuration(v) {
  if (typeof v === "number" && isFinite(v)) return v * 1000; // bare number = seconds
  const m = /^\s*(\d+(?:\.\d+)?)\s*([smhdw])\s*$/i.exec(String(v ?? ""));
  return m ? Number(m[1]) * UNITS[m[2].toLowerCase()] : null;
}

export function formatDuration(ms) {
  const min = Math.round(ms / 60000);
  if (min < 1) return `${Math.max(0, Math.round(ms / 1000))}s`;
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`;
  return `${h}h ${String(min % 60).padStart(2, "0")}m`;
}

function isPlainObject(o) {
  return o && typeof o === "object" && !Array.isArray(o);
}

function merge(defaults, user, path, warnings) {
  const out = structuredClone(defaults);
  if (!isPlainObject(user)) return out;
  for (const [k, v] of Object.entries(user)) {
    const p = path ? `${path}.${k}` : k;
    if (!(k in defaults)) {
      warnings.push(`Unknown setting "${p}" ignored.`);
      continue;
    }
    const d = defaults[k];
    if (isPlainObject(d)) out[k] = Object.keys(d).length ? merge(d, v, p, warnings) : (isPlainObject(v) ? v : d);
    else if (d === null || v === null || typeof d === typeof v || (Array.isArray(d) && Array.isArray(v))) out[k] = v;
    else warnings.push(`"${p}" should be ${Array.isArray(d) ? "a list" : typeof d}; using default ${JSON.stringify(d)}.`);
  }
  return out;
}

function validate(cfg, warnings) {
  const fix = (obj, key, path, check, msg) => {
    if (!check(obj[key])) {
      warnings.push(`"${path}" ${msg}; using default.`);
      obj[key] = path.split(".").reduce((o, k) => o[k], DEFAULTS);
    }
  };
  const isDur = (v) => parseDuration(v) !== null;
  fix(cfg.stale, "never_activated_after", "stale.never_activated_after", isDur, "is not a duration like 1h");
  fix(cfg.stale, "inactive_after", "stale.inactive_after", isDur, "is not a duration like 1d");
  fix(cfg.stale, "snooze", "stale.snooze", isDur, "is not a duration like 1d");
  fix(cfg.views, "recency_by", "views.recency_by", (v) => ["last_used", "last_loaded"].includes(v), "must be last_used or last_loaded");
  fix(cfg.views, "default_view", "views.default_view", (v) => ["project", "window", "domain", "recency", "stale", "parked"].includes(v), "must be project, window, domain, recency, stale or parked");
  fix(cfg.stale, "default_action", "stale.default_action", (v) => ["park", "close"].includes(v), "must be park or close");
  fix(cfg.views, "recency_buckets", "views.recency_buckets", (v) => Array.isArray(v) && v.length && v.every(isDur), "must be a list of durations");
  fix(cfg.tracking, "idle_threshold_sec", "tracking.idle_threshold_sec", (v) => Number.isFinite(v) && v >= 15, "must be a number >= 15");
  fix(cfg.tracking, "flush_interval_sec", "tracking.flush_interval_sec", (v) => Number.isFinite(v) && v >= 30, "must be a number >= 30");
  const ao = cfg.stats.auto_open;
  fix(ao, "threshold_min", "stats.auto_open.threshold_min", (v) => Number.isFinite(v) && v > 0, "must be a positive number");
  fix(ao, "repeat_every_min", "stats.auto_open.repeat_every_min", (v) => Number.isFinite(v) && v > 0, "must be a positive number");
  fix(cfg.stats, "day_starts_at", "stats.day_starts_at", (v) => /^\d{1,2}:\d{2}$/.test(v), 'must look like "04:00"');
  fix(ao, "quiet_hours", "stats.auto_open.quiet_hours",
    (v) => v === null || (isPlainObject(v) && /^\d{1,2}:\d{2}$/.test(v.start) && /^\d{1,2}:\d{2}$/.test(v.end)),
    'must be null or { start: "22:00", end: "07:00" }');
  cfg.views.recency_buckets = [...cfg.views.recency_buckets].sort((a, b) => parseDuration(a) - parseDuration(b));
  return cfg;
}

/** Returns { config, warnings }. Never throws: a broken file falls back to defaults. */
export async function loadConfig() {
  const warnings = [];
  let user = {};
  try {
    const text = await (await fetch(chrome.runtime.getURL("config.yaml"))).text();
    user = yaml.load(text) ?? {};
    if (!isPlainObject(user)) throw new Error("top level must be a mapping");
  } catch (e) {
    warnings.push(`config.yaml could not be read (${e.message}); using defaults.`);
    user = {};
  }
  const config = validate(merge(DEFAULTS, user, "", warnings), warnings);
  return { config, warnings };
}

let cached;
/** Cached per JS context (service worker or page). */
export function getConfig() {
  cached ??= loadConfig();
  return cached;
}
