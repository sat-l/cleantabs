# cleantabs: plan and spec

> Agent-readable spec for a browser extension that tracks open tabs and organizes them
> into what the user is working on.
> Tunable values live in `config.yaml` (see "Configuration"). Do not hard-code any value
> that appears there.

## 1. Goal

The user loses track of what they are working on across many tabs. cleantabs:

- groups tabs by **logical project** (local AI), by **domain**, and by **recency**;
- applies accepted project groups as **native colored tab groups** in the tab strip;
- tracks **active time** per tab and reports stats by project and domain;
- keeps **workstream history** after tabs close;
- helps **clean up stale tabs**.

## 2. Hard constraints

| ID | Constraint |
|----|------------|
| C1 | **Nothing over the wire.** No network calls for tracking, AI, or stats. Model files are bundled in the extension package. No telemetry, no remote config. |
| C2 | **Chromium-portable.** Must run on Chrome and Microsoft Edge (current stable). Use only APIs both support. Chrome-only features (e.g. Gemini Nano Prompt API) are optional extras behind feature detection and never required. |
| C3 | **Manifest V3.** Service worker background; expect it to be suspended at any time, so all state is persisted, never held only in memory. |
| C4 | **Local storage only.** `chrome.storage.local` for small state and settings; IndexedDB for tab records, history, and time logs. |
| C5 | **AI suggests, user confirms.** The AI never moves tabs into groups without the user accepting the suggestion (unless `ai.auto_apply_confidence` is set and exceeded). |
| C6 | **Config-driven.** All thresholds, buckets, colors and toggles are read from `config.yaml`. |

## 3. Architecture

```
tabdoc/
  manifest.json            MV3; permissions below
  config.yaml              user-tunable values (bundled; read at startup)
  src/
    background/            service worker
      tracker.js           tab/window/idle event listeners -> records
      timer.js             active-time accounting
      grouping.js          domain + recency grouping; applies native tab groups
      stale.js             stale-tab detection
      stats.js             aggregation + 30-min threshold triggers
      config.js            loads + validates config.yaml, merges defaults
    ai/
      offscreen.html/.js   offscreen document hosting the model (WASM/WebGPU)
      embed.js             transformers.js + bundled MiniLM embeddings
      cluster.js           clustering + project naming
      nano.js              optional Gemini Nano path (Chrome only, feature-detected)
    db/                    IndexedDB wrapper (tabs, projects, sessions, timelog)
    ui/
      sidepanel/           main UI: views, suggestions, stale list, history
      stats/               stats page (open on demand or on threshold)
  vendor/                  js-yaml, transformers.js
  models/                  bundled ONNX model files
```

**Permissions:** `tabs`, `tabGroups`, `storage`, `unlimitedStorage`, `sidePanel`,
`idle`, `alarms`, `notifications`, `offscreen`, `scripting` (only if page-text
extraction is enabled), host permission `<all_urls>` only when `ai.use_page_text: true`.

**Edge note:** Edge supports `sidePanel`, `tabGroups`, `offscreen`, `idle`. Verify each on
Edge stable during step 1 and record any gap in `docs/compat.md`.

## 4. Data model (IndexedDB)

- **tabs**: `{ tabId, windowId, url, title, domain, favIconUrl, createdAt, lastLoadedAt, lastActivatedAt, activationCount, projectId | null, status: open|parked|closed }`
- **projects**: `{ id, name, color, createdAt, lastActiveAt, archived, source: ai|manual, tabGroupIdByWindow }`
- **timelog**: `{ date (YYYY-MM-DD local), url, domain, projectId | null, activeMs }` (one row per day+url, incremented)
- **suggestions**: `{ id, createdAt, proposedProjects: [{ name, tabIds, confidence }], status: pending|accepted|rejected|edited }`
- **feedback**: `{ tabUrl, fromProjectId, toProjectId, at }` (user corrections, used to bias future clustering)

## 5. Steps

Each step ends with a working extension loadable unpacked in Chrome and Edge.

### Step 1: Tracker, side panel, stale-tab cleanup (no AI)

Build:
1. MV3 skeleton, `config.yaml` loader with defaults + validation (bad values fall back to defaults and log a warning in the side panel).
2. Tracker: listen to `tabs.onCreated/onUpdated/onActivated/onRemoved`, `windows.onFocusChanged`; persist records. `lastLoadedAt` updates when `status === "complete"`.
3. Active-time timer: a tab accrues time only while it is the active tab of the focused window **and** `chrome.idle` state is `active` (idle threshold from config). Flush to `timelog` every `tracking.flush_interval_sec` via `chrome.alarms`.
4. Side panel with views:
   - **By domain**: grouped by registrable domain (strip `www.`), sorted by tab count.
   - **By recency**: buckets from `views.recency_buckets` (default 10m, 1h, 6h, 1d, older).
   - **Stale tabs**: tabs never activated for `stale.never_activated_after`, or not activated for `stale.inactive_after`. Actions: close, park (close but keep record), keep (snooze for `stale.snooze`). Bulk select.
   - Click a tab row to focus it; close a whole group.
5. Stats page (basic): active time today by domain. Opens on demand from side panel button and keyboard shortcut.
6. Threshold trigger: when cumulative active time today for a single **domain** (later also **project**) crosses `stats.auto_open.threshold_min` (default 30), open the stats view (mode from `stats.auto_open.mode`). Fire again only after another `stats.auto_open.repeat_every_min` for that same key. Respect `stats.auto_open.quiet_hours`.

Acceptance:
- Loads unpacked in Chrome and Edge with no errors.
- Time is not counted while the window is unfocused or the machine is idle/locked.
- Records survive service-worker restart and browser restart.
- Changing a value in `config.yaml` and reloading the extension changes behavior.

### Step 2: Local AI project grouping

1. Offscreen document loads bundled embedding model (`ai.model`, default `Xenova/all-MiniLM-L6-v2`, quantized) via transformers.js on WASM (WebGPU if available). No remote model fetch: set `env.allowRemoteModels = false`.
2. Input per tab: page title + domain only (decided). Page text (`ai.use_page_text`) stays off for now.
3. Cluster (agglomerative, cosine, threshold `ai.cluster_similarity`), min size `ai.min_cluster_size`. Name each cluster from top keywords (or Gemini Nano if available and `ai.use_gemini_nano_if_available`).
4. Bias with `feedback`: tabs the user moved stick to their chosen project for the same URL/domain pattern.
5. Side panel **Suggestions** card: proposed projects with tabs; user can rename, remove tabs, merge, or accept. On accept, create/update native tab groups (`tabs.group`, `tabGroups.update` with title + color from `tab_groups.colors`). Re-run every `ai.recluster_interval_min` and on demand.
6. **By project** view in side panel; stats now include projects; 30-min trigger applies to projects.

Acceptance: no network requests from the extension (verify in DevTools Network for service worker + offscreen doc); suggestions appear within `ai.max_latency_sec` for 50 tabs on a typical laptop; accepted groups appear in the tab strip on both browsers.

### Step 3: Workstream history and stats

1. Closing a tab in a project marks it `parked` under that project (if `history.park_on_close`).
2. Project cards show open + parked tabs, last active time, total active time. Actions: reopen all (into a new tab group), archive, delete.
3. Stats page: today / this week / custom range; by project and by domain; top tabs; simple bar charts.
4. Retention: drop timelog older than `history.retention_days`.

Acceptance: reopening a project restores its tabs as a colored group; stats totals match timelog.

### Step 4: Polish toward publishing (later, on user request)

Search across projects and parked tabs; export/import (JSON); settings UI that writes overrides to `chrome.storage.local` (layered over `config.yaml`); privacy note; store listings for Chrome Web Store and Edge Add-ons.

## 6. Configuration

`config.yaml` is bundled with the extension and read at service-worker startup
(`fetch(chrome.runtime.getURL("config.yaml"))`, parsed with js-yaml). Edit it, then
reload the extension (chrome://extensions or edge://extensions) to apply. Durations
use strings like `10m`, `1h`, `6h`, `1d`, `30s`. Unknown keys are ignored with a warning.

## 7. Decisions and open questions

**Parked tab** = a tab that is closed in the browser (frees memory and tab-strip space) but
whose record (URL, title, project, active time) is kept in cleantabs under its project, so it
can be reopened later individually or with its whole project.

Decided:
- 30-min trigger shows a **system notification**; clicking it opens the stats page.
- AI grouping uses **domain + page title** only. No page-text extraction, no `<all_urls>`.

- Parked tabs appear **only in the side panel**, not in the tab strip.
- "Recent" uses last used time (viewed or loaded, whichever is later); `views.recency_by: last_loaded` switches to load time only.

## 8. Progress

- **v0.4.2 (issue #2):** the side panel highlights the active tab (accent bar + background) and
  shows a live badge with its total active time today, ticking every second while the tab is
  being counted and greyed out (paused) when idle or the window isn't focused. Only that row
  has a timer; it follows tab switches without waiting for the 15 s refresh. Test: `tests/e2e-timer.mjs`.
- **v0.4.0 (user requests):** `features.projects: false` switches off AI projects, suggestions,
  project tab-group sync, "Move to" and project stats (data kept; flip to true to restore).
  Default view = Windows. Per-tab Park icon. Domain view "Own window" (moves a domain's tabs
  into one new window). Stats redesigned with charts (hourly via new `timelog.hours`).
  Tests: `tests/e2e-v04.mjs`; `e2e-step2.mjs` now runs on a copy with projects on.
- **v0.3.1:** site categories (`ai.categories`). Pure similarity left unrelated products
  (Amazon headphones, Slickdeals Instant Pot) unsorted. Now: topic clusters first; leftovers and
  clusters made only of one category's sites go to that category; mixed clusters stay topics.
  Existing project with the category's name gets an "Add to" suggestion.
- **v0.3.0 (user requests):** renamed TabDoc -> **cleantabs** (IndexedDB name stays "tabdoc" so
  data survives); new minimal icon; **Windows** view (group by browser window; each browser/profile
  has its own install so it can't see other browsers); **Download AI model** button in the panel
  (one-time fetch from huggingface.co into Cache Storage, key https://model.invalid/...; loader
  prefers files in models/, then the cached copy). Test: `tests/e2e-download.mjs` (HF simulated).
- **Step 2: done (v0.2.0).** Changes from the original design, on purpose:
  - Model runs in a Web Worker started by the **side panel** (`src/ai/engine.js`, `embed-worker.js`),
    not an offscreen document. Suggestions only matter when the panel is open, and nothing
    stays in memory when it's closed.
  - Uses **onnxruntime-web directly** plus a small WordPiece tokenizer (`src/ai/tokenizer.js`)
    instead of transformers.js. Lighter, and only needs `vocab.txt` + `model_quantized.onnx`.
  - Model files are **not committed**; `tools/fetch-model.ps1` downloads them once from Hugging Face.
  - Default `ai.cluster_similarity` is 0.45 (0.55 left obvious matches out in testing).
  - Gemini Nano naming not built; names come from TF-IDF keywords of titles.
  - Projects sync both ways with native tab groups: drag a tab out of a group -> Unsorted
    (remembered, not re-suggested); drag into a project's group -> joins that project;
    rename/recolor a group in the tab strip -> project follows.
  - Side panel has a Collapse all / Expand all button (user request).
  - Tests: `tests/unit.mjs`, `tests/e2e.mjs` (step 1), `tests/e2e-step2.mjs` (step 2). The e2e run
    confirmed zero requests outside the extension.
- **Step 1: done (v0.1.0).** Unit tests (`tests/unit.mjs`) and a headless Chrome end-to-end
  test (`tests/e2e.mjs`) pass: tracking, active time, 30-min notification, stale -> park -> reopen,
  stats page. Not yet verified by hand: Edge, idle/lock pause, clicking the real notification.
