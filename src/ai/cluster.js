// Pure clustering + suggestion logic. Works on plain data so it can be unit tested in Node.

export function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s; // vectors are L2-normalized
}

export function centroid(vecs) {
  const c = new Float32Array(vecs[0].length);
  for (const v of vecs) for (let i = 0; i < c.length; i++) c[i] += v[i];
  let n = 0;
  for (let i = 0; i < c.length; i++) n += c[i] ** 2;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < c.length; i++) c[i] /= n;
  return c;
}

/** Average-linkage agglomerative clustering. Returns arrays of indices. */
export function agglomerate(vecs, threshold) {
  const n = vecs.length;
  const sim = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : cosine(vecs[i], vecs[j]))));
  let clusters = vecs.map((_, i) => [i]);
  const link = (a, b) => {
    let s = 0;
    for (const i of a) for (const j of b) s += sim[i][j];
    return s / (a.length * b.length);
  };
  while (clusters.length > 1) {
    let best = -Infinity, bi = -1, bj = -1;
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const l = link(clusters[i], clusters[j]);
        if (l > best) { best = l; bi = i; bj = j; }
      }
    }
    if (best < threshold) break;
    clusters[bi] = clusters[bi].concat(clusters[bj]);
    clusters.splice(bj, 1);
  }
  return clusters.map((c) => ({ members: c }));
}

/** Mean pairwise similarity (excluding self-pairs). */
export function cohesion(idx, vecs) {
  if (idx.length < 2) return 1;
  let s = 0, k = 0;
  for (let a = 0; a < idx.length; a++) for (let b = a + 1; b < idx.length; b++) { s += cosine(vecs[idx[a]], vecs[idx[b]]); k++; }
  return s / k;
}

const STOP = new Set(
  ("a an and are as at be by for from has have how i in is it its of on or that the this to was what when where which who why will with you your " +
   "home page pages new tab untitled login sign log welcome official site website online free best top vs via com www http https html " +
   "inbox search results google bing edge chrome dashboard overview docs documentation app").split(" ")
);

export function tokens(text) {
  return (text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}+#.-]*[\p{L}\p{N}+#]|[\p{L}\p{N}]/gu) || [])
    .filter((t) => t.length > 1 && !STOP.has(t) && !/^\d+$/.test(t));
}

/** Name a cluster from its most distinctive title words (TF-IDF against all tabs). */
export function nameCluster(items, allItems, maxWords = 3) {
  const df = new Map();
  for (const it of allItems) for (const t of new Set(tokens(it.title))) df.set(t, (df.get(t) ?? 0) + 1);
  const tf = new Map();
  for (const it of items) for (const t of new Set(tokens(it.title))) tf.set(t, (tf.get(t) ?? 0) + 1);
  const N = allItems.length;
  const scored = [...tf]
    .filter(([, c]) => c >= Math.min(2, items.length))
    .map(([t, c]) => [t, (c / items.length) * Math.log(1 + N / (df.get(t) ?? 1))])
    .sort((a, b) => b[1] - a[1]);
  const words = scored.slice(0, maxWords).map(([t]) => t[0].toUpperCase() + t.slice(1));
  if (words.length) return words.join(" · ");
  const domains = new Map();
  for (const it of items) domains.set(it.domain, (domains.get(it.domain) ?? 0) + 1);
  return [...domains].sort((a, b) => b[1] - a[1])[0][0];
}

export function signature(urls) {
  return [...urls].sort().join("\n");
}

export function urlPrefix(url) {
  try {
    const u = new URL(url);
    const seg = u.pathname.split("/").filter(Boolean)[0] ?? "";
    return `${u.hostname.replace(/^www\./, "")}/${seg}`;
  } catch {
    return url;
  }
}

/**
 * Build suggestions.
 *  unassigned: [{ id, url, title, domain, vec }]  open tabs with no project
 *  projects:   [{ id, name, members: [{ vec }] }]  existing (non-archived) projects with open tabs
 *  feedback:   Map url -> { projectId, prefix }   user corrections
 *  opts: { threshold, minSize, dismissed: Set<signature> }
 * Returns [{ kind: "add"|"new", projectId?, name, items, confidence, sig }]
 */
export function buildSuggestions(unassigned, projects, feedback, allItems, opts) {
  const out = [];
  const taken = new Set();
  const projById = new Map(projects.map((p) => [p.id, p]));

  // 1. Learned from the user's own corrections: exact URL, then same site section.
  const prefixVotes = new Map();
  for (const f of feedback.values()) {
    if (!f.projectId || !projById.has(f.projectId)) continue;
    const m = prefixVotes.get(f.prefix) ?? new Map();
    m.set(f.projectId, (m.get(f.projectId) ?? 0) + 1);
    prefixVotes.set(f.prefix, m);
  }
  const adds = new Map(); // projectId -> { items, conf[] }
  const pushAdd = (pid, it, conf) => {
    const a = adds.get(pid) ?? { items: [], conf: [] };
    a.items.push(it); a.conf.push(conf);
    adds.set(pid, a);
    taken.add(it.id);
  };
  for (const it of unassigned) {
    const f = feedback.get(it.url);
    if (f && f.projectId === null) { taken.add(it.id); continue; } // user said: keep unsorted
    if (f && projById.has(f.projectId)) { pushAdd(f.projectId, it, 0.97); continue; }
    const votes = prefixVotes.get(urlPrefix(it.url));
    if (votes) {
      const [pid] = [...votes].sort((a, b) => b[1] - a[1])[0];
      pushAdd(pid, it, 0.9);
    }
  }

  // 2. Similar enough to an existing project's centroid.
  const cents = projects.filter((p) => p.members.length).map((p) => ({ p, c: centroid(p.members.map((m) => m.vec)) }));
  for (const it of unassigned) {
    if (taken.has(it.id)) continue;
    let best = null;
    for (const { p, c } of cents) {
      const s = cosine(it.vec, c);
      if (!best || s > best.s) best = { p, s };
    }
    if (best && best.s >= opts.threshold + 0.05) pushAdd(best.p.id, it, best.s);
  }
  for (const [pid, a] of adds) {
    const sig = `add:${pid}:${signature(a.items.map((i) => i.url))}`;
    if (opts.dismissed.has(sig)) continue;
    out.push({ kind: "add", projectId: pid, name: projById.get(pid).name, items: a.items, confidence: Math.min(...a.conf), sig });
  }

  // 3. Topic groups from what's left (by meaning of title + domain).
  const rest = unassigned.filter((it) => !taken.has(it.id));
  const cats = opts.categories ?? [];
  const catOf = (it) => categoryFor(it.domain, cats);
  const buckets = new Map(); // category name -> items
  const toBucket = (it) => {
    const c = catOf(it);
    if (!c) return;
    if (!buckets.has(c)) buckets.set(c, []);
    buckets.get(c).push(it);
  };
  const clusters = rest.length ? agglomerate(rest.map((r) => r.vec), opts.threshold) : [];
  for (const c of clusters) {
    const items = c.members.map((i) => rest[i]);
    const itemCats = new Set(items.map(catOf));
    // Small leftovers, or a group made only of one category's sites (e.g. two shopping pages),
    // go to that category instead. Mixed groups stay topic groups, so a YouTube tutorial
    // still lands with the project it's about.
    if (items.length < opts.minSize || (itemCats.size === 1 && !itemCats.has(null))) {
      items.forEach(toBucket);
      continue;
    }
    const sig = `new:${signature(items.map((i) => i.url))}`;
    if (opts.dismissed.has(sig)) continue;
    out.push({ kind: "new", name: nameCluster(items, allItems), items, confidence: cohesion(c.members, rest.map((r) => r.vec)), sig });
  }

  // 4. Category groups (Shopping, Social, …) from config.yaml ai.categories.
  const byName = new Map(projects.map((p) => [p.name.toLowerCase(), p]));
  for (const [name, items] of buckets) {
    const existing = byName.get(name.toLowerCase());
    if (existing) {
      const sig = `add:${existing.id}:${signature(items.map((i) => i.url))}`;
      if (!opts.dismissed.has(sig)) out.push({ kind: "add", projectId: existing.id, name: existing.name, items, confidence: 0.9, sig });
    } else if (items.length >= opts.minSize) {
      const sig = `new:${signature(items.map((i) => i.url))}`;
      if (!opts.dismissed.has(sig)) out.push({ kind: "new", name, items, confidence: 0.9, sig, category: true });
    }
  }
  return out.sort((a, b) => b.items.length - a.items.length);
}

/**
 * categories: [{ name, domains: ["amazon.*", "slickdeals.net", ...] }]
 * "slickdeals.net" matches it and its subdomains; "amazon.*" matches amazon.com, amazon.co.uk, smile.amazon.com …
 */
export function categoryFor(domain, categories) {
  if (!domain) return null;
  const d = domain.toLowerCase();
  for (const c of categories) {
    for (const pat of c.domains) {
      const p = String(pat).toLowerCase().trim();
      if (p.endsWith(".*")) {
        const label = p.slice(0, -2);
        if (d.startsWith(label + ".") || d.includes("." + label + ".")) return c.name;
      } else if (d === p || d.endsWith("." + p)) return c.name;
    }
  }
  return null;
}
