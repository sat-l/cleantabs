// Projects and their native colored tab groups. Called from the service worker only.
import { getConfig } from "../lib/config.js";
import { db, newId, openRecordForTab } from "../lib/db.js";
import { urlPrefix } from "../ai/cluster.js";

const COLORS = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];

async function nextColor(config) {
  const list = (config.tab_groups.colors ?? COLORS).filter((c) => COLORS.includes(c));
  const palette = list.length ? list : COLORS;
  const used = (await db.all("projects")).filter((p) => !p.archived).map((p) => p.color);
  return palette.find((c) => !used.includes(c)) ?? palette[used.length % palette.length];
}

function groupsOn(config) {
  return config.tab_groups.apply_native_groups !== false && !!chrome.tabGroups;
}

/** Put a project's open tabs into one native tab group per window, titled and colored. */
export async function ensureGroups(projectId) {
  const { config } = await getConfig();
  const project = await db.get("projects", projectId);
  if (!project || !groupsOn(config)) return;
  const recs = (await db.all("tabs")).filter((r) => r.status === "open" && r.projectId === projectId);
  const byWin = new Map();
  for (const r of recs) {
    const tab = await chrome.tabs.get(r.tabId).catch(() => null);
    if (!tab || tab.pinned) continue;
    if (!byWin.has(tab.windowId)) byWin.set(tab.windowId, []);
    byWin.get(tab.windowId).push(tab);
  }
  const groups = {};
  for (const [windowId, tabs] of byWin) {
    let gid = project.groups?.[windowId];
    if (gid !== undefined) {
      const g = await chrome.tabGroups.get(gid).catch(() => null);
      if (!g || g.windowId !== windowId) gid = undefined;
    }
    if (gid === undefined) {
      const [g] = await chrome.tabGroups.query({ windowId, title: project.name });
      gid = g?.id;
    }
    const need = tabs.filter((t) => t.groupId !== gid).map((t) => t.id);
    if (need.length || gid === undefined) {
      gid = await chrome.tabs.group(gid === undefined ? { tabIds: tabs.map((t) => t.id), createProperties: { windowId } } : { groupId: gid, tabIds: need });
    }
    await chrome.tabGroups.update(gid, { title: project.name, color: project.color, collapsed: false }).catch(() => {});
    groups[windowId] = gid;
  }
  await db.put("projects", { ...project, groups });
}

export async function syncAllGroups() {
  for (const p of await db.all("projects")) if (!p.archived) await ensureGroups(p.id).catch((e) => console.warn("[tabdoc] group", e));
}

async function assign(recordIds, projectId) {
  for (const id of recordIds) {
    const r = await db.get("tabs", id);
    if (r) await db.put("tabs", { ...r, projectId });
  }
}

async function remember(recordIds, projectId) {
  for (const id of recordIds) {
    const r = await db.get("tabs", id);
    if (r) await db.put("feedback", { url: r.url, prefix: urlPrefix(r.url), projectId, at: Date.now() });
  }
}

export async function createProject(name, recordIds, source = "manual") {
  const { config } = await getConfig();
  const project = { id: newId(), name: name.trim() || "Untitled project", color: await nextColor(config), createdAt: Date.now(), lastActiveAt: Date.now(), archived: false, source, groups: {} };
  await db.put("projects", project);
  await assign(recordIds, project.id);
  await ensureGroups(project.id);
  return project;
}

export async function acceptSuggestion(s, nameOverride) {
  const ids = s.items.map((i) => i.id);
  if (s.kind === "add" && (await db.get("projects", s.projectId))) {
    await assign(ids, s.projectId);
    await ensureGroups(s.projectId);
  } else {
    await createProject(nameOverride ?? s.name, ids, "ai");
  }
  await dropSuggestion(s.sig);
}

export async function dismissSuggestion(sig) {
  const { dismissed = [] } = await chrome.storage.local.get("dismissed");
  if (!dismissed.includes(sig)) dismissed.push(sig);
  await chrome.storage.local.set({ dismissed: dismissed.slice(-500) });
  await dropSuggestion(sig);
}

async function dropSuggestion(sig) {
  const { suggestions = [] } = await chrome.storage.local.get("suggestions");
  await chrome.storage.local.set({ suggestions: suggestions.filter((x) => x.sig !== sig) });
}

/** User moved a tab (projectId null = Unsorted). Remembered so future suggestions follow it. */
export async function moveTabs(recordIds, projectId) {
  const { config } = await getConfig();
  await assign(recordIds, projectId);
  await remember(recordIds, projectId);
  if (projectId) await ensureGroups(projectId);
  else if (groupsOn(config)) {
    for (const id of recordIds) {
      const r = await db.get("tabs", id);
      if (r?.status === "open") await chrome.tabs.ungroup(r.tabId).catch(() => {});
    }
  }
}

export async function renameProject(id, name) {
  const p = await db.get("projects", id);
  if (!p || !name.trim()) return;
  await db.put("projects", { ...p, name: name.trim() });
  await ensureGroups(id);
}

export async function deleteProject(id) {
  const { config } = await getConfig();
  const recs = (await db.all("tabs")).filter((r) => r.projectId === id);
  for (const r of recs) {
    await db.put("tabs", { ...r, projectId: null });
    if (r.status === "open" && groupsOn(config)) await chrome.tabs.ungroup(r.tabId).catch(() => {});
  }
  await db.delete("projects", id);
}

// ---------- keep projects in step with changes made in the tab strip ----------
async function projectForGroup(groupId) {
  if (groupId === -1 || groupId === undefined) return null;
  return (await db.all("projects")).find((p) => Object.values(p.groups ?? {}).includes(groupId)) ?? null;
}

/** A tab's groupId changed (user dragged it in or out of a group). Returns true if its project changed. */
export async function onTabGroupChanged(tabId, groupId) {
  const rec = await openRecordForTab(tabId);
  if (!rec) return false;
  if (groupId === -1) {
    if (!rec.projectId) return false;
    await moveTabs([rec.id], null);
    return true;
  }
  let p = await projectForGroup(groupId);
  if (!p) {
    // A group the user made by hand: adopt it if its title matches a project.
    const g = await chrome.tabGroups.get(groupId).catch(() => null);
    if (!g?.title) return false;
    p = (await db.all("projects")).find((x) => !x.archived && x.name.toLowerCase() === g.title.toLowerCase());
    if (!p) return false;
    await db.put("projects", { ...p, groups: { ...p.groups, [g.windowId]: groupId } });
  }
  if (rec.projectId === p.id) return false;
  await assign([rec.id], p.id);
  await remember([rec.id], p.id);
  return true;
}

/** User renamed or recolored a group in the tab strip. */
export async function onGroupUpdated(group) {
  const p = await projectForGroup(group.id);
  if (!p) return;
  const next = { ...p };
  if (group.title && group.title !== p.name) next.name = group.title;
  if (group.color && group.color !== p.color) next.color = group.color;
  if (next.name !== p.name || next.color !== p.color) await db.put("projects", next);
}

export async function onGroupRemoved(group) {
  const p = await projectForGroup(group.id);
  if (!p) return;
  const groups = Object.fromEntries(Object.entries(p.groups).filter(([, g]) => g !== group.id));
  await db.put("projects", { ...p, groups });
}
