// Small helpers shared by the service worker and the extension pages.

export function domainOf(url, stripWww = true) {
  try {
    const u = new URL(url);
    if (u.protocol === "file:") return "local files";
    let h = u.hostname || u.protocol.replace(":", "");
    if (stripWww) h = h.replace(/^www\./, "");
    return h;
  } catch {
    return "unknown";
  }
}

export function isIgnored(url, config) {
  if (!url) return true;
  return config.tracking.ignore_url_prefixes.some((p) => url.startsWith(p));
}

function hm(s) {
  const [h, m] = s.split(":").map(Number);
  return h * 60 + m;
}

/** Local date key YYYY-MM-DD for "today", where the day starts at day_starts_at (e.g. 04:00). */
export function dayKey(ts, config) {
  // Work on the local clock, not by subtracting hours: on daylight-saving days a fixed
  // 4-hour shift lands on the wrong side of the boundary for an hour.
  const d = new Date(ts);
  if (d.getHours() * 60 + d.getMinutes() < hm(config.stats.day_starts_at)) d.setDate(d.getDate() - 1);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${mo}-${dd}`;
}

export function inQuietHours(ts, quiet) {
  if (!quiet) return false;
  const d = new Date(ts);
  const now = d.getHours() * 60 + d.getMinutes();
  const s = hm(quiet.start), e = hm(quiet.end);
  return s <= e ? now >= s && now < e : now >= s || now < e;
}

export function timeAgo(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
