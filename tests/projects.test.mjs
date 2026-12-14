// Projects and native tab groups (src/background/projects.js via the service worker).
// AI projects are switched off in config.yaml for now (features.projects: false); these tests
// switch them on so the code keeps working for when they come back.
import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { installFakeChrome, loadServiceWorker, clearDb } from "./helpers/fake-chrome.mjs";

const fake = installFakeChrome();
const { chrome, state } = fake;
const { db } = await import("../src/lib/db.js");
const { getConfig } = await import("../src/lib/config.js");
await loadServiceWorker();
const { config } = await getConfig();
const START = new Date(2026, 11, 14, 10, 0).getTime();

let tabs, recByUrl;
beforeEach(async () => {
  config.features.projects = true;
  config.tab_groups.apply_native_groups = true;
  fake.reset(START);
  await clearDb();
  tabs = ["https://kayak.com/", "https://booking.com/", "https://github.com/x"].map((u, i) => fake.openTab(u, { active: i === 0 }));
  await chrome.runtime.onInstalled.fire({ reason: "install" });
  await fake.settle();
  recByUrl = Object.fromEntries((await db.all("tabs")).map((r) => [r.url, r]));
});
after(() => fake.restoreClock());

const ids = (...urls) => urls.map((u) => recByUrl[u].id);
const projects = () => db.all("projects");
const groupOf = (tab) => state.groups.get(state.tabs.get(tab.id).groupId);

describe("projects", () => {
  it("newProject creates a project, assigns the tabs and puts them in a titled, colored tab group", async () => {
    const res = await fake.send({ type: "newProject", name: "  Trip ", ids: ids("https://kayak.com/", "https://booking.com/") });
    assert.equal(res.ok, true);
    const [p] = await projects();
    assert.equal(p.name, "Trip");
    assert.equal(p.source, "manual");
    assert.equal(p.color, config.tab_groups.colors[0]);
    assert.equal((await db.get("tabs", recByUrl["https://kayak.com/"].id)).projectId, p.id);
    const g = groupOf(tabs[0]);
    assert.deepEqual([g.title, g.color], ["Trip", p.color]);
    assert.equal(groupOf(tabs[1]).id, g.id);
    assert.equal(state.tabs.get(tabs[2].id).groupId, -1);
    assert.deepEqual(p.groups, { [tabs[0].windowId]: g.id });
    // the current tab's time now counts toward the project
    assert.equal((await chrome.storage.session.get("current")).current.projectId, p.id);
  });

  it("each new project gets the next unused color; blank names get a default", async () => {
    await fake.send({ type: "newProject", name: "A" });
    await fake.send({ type: "newProject", name: "   " });
    const ps = (await projects()).sort((a, b) => a.createdAt - b.createdAt || (a.name === "A" ? -1 : 1));
    assert.deepEqual(ps.map((p) => p.color), config.tab_groups.colors.slice(0, 2));
    assert.ok(ps.some((p) => p.name === "Untitled project"));
  });

  it("moveTabs remembers the choice, and moving to Unsorted ungroups the tab", async () => {
    const { id: pid } = await fake.send({ type: "newProject", name: "Trip", ids: ids("https://kayak.com/") });
    await fake.send({ type: "moveTabs", ids: ids("https://github.com/x"), projectId: pid });
    assert.equal(groupOf(tabs[2]).title, "Trip");
    assert.equal((await db.get("feedback", "https://github.com/x")).projectId, pid);
    await fake.send({ type: "moveTabs", ids: ids("https://github.com/x"), projectId: null });
    assert.equal(state.tabs.get(tabs[2].id).groupId, -1);
    assert.equal((await db.get("tabs", recByUrl["https://github.com/x"].id)).projectId, null);
    assert.equal((await db.get("feedback", "https://github.com/x")).projectId, null);
  });

  it("renameProject renames the tab group too; empty names are ignored", async () => {
    const { id: pid } = await fake.send({ type: "newProject", name: "Trip", ids: ids("https://kayak.com/") });
    await fake.send({ type: "renameProject", id: pid, name: "Tokyo trip" });
    await fake.send({ type: "renameProject", id: pid, name: "  " });
    assert.equal((await db.get("projects", pid)).name, "Tokyo trip");
    assert.equal(groupOf(tabs[0]).title, "Tokyo trip");
  });

  it("deleteProject ungroups its tabs but leaves them open", async () => {
    const { id: pid } = await fake.send({ type: "newProject", name: "Trip", ids: ids("https://kayak.com/", "https://booking.com/") });
    await fake.send({ type: "deleteProject", id: pid });
    assert.deepEqual(await projects(), []);
    assert.equal(state.tabs.get(tabs[0].id).groupId, -1);
    assert.equal(state.tabs.size, 3);
    assert.equal((await db.get("tabs", recByUrl["https://kayak.com/"].id)).projectId, null);
  });

  it("accepting a new-project suggestion creates an AI project and drops the suggestion", async () => {
    const s = { sig: "s1", kind: "new", name: "Trip", items: [{ id: recByUrl["https://kayak.com/"].id }, { id: recByUrl["https://booking.com/"].id }] };
    await chrome.storage.local.set({ suggestions: [s, { sig: "s2" }] });
    await fake.send({ type: "acceptSuggestion", suggestion: s, name: "Japan" });
    const [p] = await projects();
    assert.deepEqual([p.name, p.source], ["Japan", "ai"]);
    assert.deepEqual((await chrome.storage.local.get("suggestions")).suggestions, [{ sig: "s2" }]);
  });

  it("accepting an add-to suggestion extends the existing project", async () => {
    const { id: pid } = await fake.send({ type: "newProject", name: "Trip", ids: ids("https://kayak.com/") });
    const s = { sig: "s3", kind: "add", projectId: pid, items: [{ id: recByUrl["https://booking.com/"].id }] };
    await fake.send({ type: "acceptSuggestion", suggestion: s });
    assert.equal((await projects()).length, 1);
    assert.equal(groupOf(tabs[1]).title, "Trip");
  });

  it("dismissed suggestions are remembered once", async () => {
    await chrome.storage.local.set({ suggestions: [{ sig: "x" }] });
    await fake.send({ type: "dismissSuggestion", sig: "x" });
    await fake.send({ type: "dismissSuggestion", sig: "x" });
    const local = await chrome.storage.local.get(["dismissed", "suggestions"]);
    assert.deepEqual(local, { dismissed: ["x"], suggestions: [] });
  });
});

describe("tab strip changes flow back into projects", () => {
  async function tripProject() {
    const { id } = await fake.send({ type: "newProject", name: "Trip", ids: ids("https://kayak.com/") });
    return id;
  }
  async function groupChanged(tab, groupId) {
    state.tabs.get(tab.id).groupId = groupId;
    await chrome.tabs.onUpdated.fire(tab.id, { groupId }, { ...state.tabs.get(tab.id) });
    await fake.settle();
  }

  it("dragging a tab into a project's group joins the project", async () => {
    const pid = await tripProject();
    await groupChanged(tabs[1], groupOf(tabs[0]).id);
    assert.equal((await db.get("tabs", recByUrl["https://booking.com/"].id)).projectId, pid);
  });

  it("dragging a tab out of its group moves it to Unsorted", async () => {
    await tripProject();
    await groupChanged(tabs[0], -1);
    assert.equal((await db.get("tabs", recByUrl["https://kayak.com/"].id)).projectId, null);
  });

  it("a hand-made group whose title matches a project is adopted", async () => {
    const pid = await tripProject();
    const w2 = fake.openWindow();
    const t = fake.openTab("https://hotels.com/", { windowId: w2.id, fire: true });
    await fake.settle();
    const gid = await chrome.tabs.group({ tabIds: [t.id] });
    await chrome.tabGroups.update(gid, { title: "trip" });
    await groupChanged(t, gid);
    const p = await db.get("projects", pid);
    assert.equal(p.groups[w2.id], gid);
    assert.equal((await db.all("tabs")).find((r) => r.tabId === t.id).projectId, pid);
  });

  it("a hand-made group with another title is left alone", async () => {
    await tripProject();
    const gid = await chrome.tabs.group({ tabIds: [tabs[2].id] });
    await chrome.tabGroups.update(gid, { title: "Work" });
    await groupChanged(tabs[2], gid);
    assert.equal((await db.get("tabs", recByUrl["https://github.com/x"].id)).projectId, null);
  });

  it("renaming or recoloring the group in the tab strip updates the project", async () => {
    const pid = await tripProject();
    const g = groupOf(tabs[0]);
    await chrome.tabGroups.onUpdated.fire({ ...g, title: "Japan", color: "red" });
    await fake.settle();
    const p = await db.get("projects", pid);
    assert.deepEqual([p.name, p.color], ["Japan", "red"]);
  });

  it("removing the group forgets it but keeps the project", async () => {
    const pid = await tripProject();
    await chrome.tabGroups.onRemoved.fire(groupOf(tabs[0]));
    await fake.settle();
    assert.deepEqual((await db.get("projects", pid)).groups, {});
  });

  it("with projects switched off, tab-strip group changes are ignored", async () => {
    const pid = await tripProject();
    config.features.projects = false;
    await chrome.tabGroups.onUpdated.fire({ ...groupOf(tabs[0]), title: "Japan" });
    await groupChanged(tabs[1], groupOf(tabs[0]).id);
    assert.equal((await db.get("projects", pid)).name, "Trip");
    assert.equal((await db.get("tabs", recByUrl["https://booking.com/"].id)).projectId, null);
  });

  it("restart re-creates groups for projects whose tabs came back", async () => {
    const pid = await tripProject();
    state.groups.clear();
    for (const t of state.tabs.values()) t.groupId = -1;
    await chrome.runtime.onStartup.fire();
    await fake.settle();
    assert.equal(groupOf(tabs[0]).title, "Trip");
    assert.ok((await db.get("projects", pid)).groups[tabs[0].windowId]);
  });
});
