# cleantabs

**Keep track of what you're working on across all your browser tabs.** cleantabs lives in your
browser's side panel and shows your open tabs by window, by site and by how recently you used
them. It flags tabs you've forgotten about, lets you "park" tabs to close them without losing
them, and tracks how much active time you spend on each site.

Works in **Google Chrome** and **Microsoft Edge**.

> [!IMPORTANT]
> **100% local. No tracking, no telemetry, ever.**
> cleantabs has no servers, no accounts, no analytics and no crash reporting. Your tab history,
> active time and parked tabs are stored only in your own browser and are never sent anywhere.
> The extension makes **no network requests**.

<p>
  <img src="docs/screenshots/panel-windows.png" alt="Side panel, Windows view" width="300">
  <img src="docs/screenshots/panel-stale.png" alt="Side panel, Stale view" width="300">
</p>

![Stats page](docs/screenshots/stats.png)

## Features

- **Windows view** (default): every browser window and its tabs, labeled by its main site.
  **Show** brings a window to the front.
- **Domain view**: tabs grouped by site. **Own window** moves all of a site's tabs into one new window.
- **Recent view**: tabs bucketed by when you last used them (10 min, 1 h, 6 h, 1 day, older).
- **Stale view**: tabs you opened but never looked at, or haven't touched in a day. Select them and
  **Park**, **Close** or **Keep** (hide for a day).
- **Park**: closes a tab but remembers it under **Parked**, so you can reopen it in one click.
  Every tab row has a Park button next to Close.
- **Active time tracking**: counts time only while a tab is in front, its window is focused and
  you're actually using the computer.
- **Stats page**: total active time, busiest hour/day, an activity chart, and your top sites and pages
  for today, yesterday, this week or the last 7 days. Follows light/dark mode.
- **30-minute nudge**: a notification when you've spent 30 minutes on one site today; click it to open stats.
- **Collapse all / Expand all** in every view.
- **Settings in one file**: every threshold lives in `config.yaml`.
- **Optional, off by default: on-device AI project grouping**. See [AI project grouping](#ai-project-grouping-optional).

## Install

cleantabs isn't in the Chrome Web Store or Edge Add-ons yet, so you load it as an unpacked extension.

1. Download `cleantabs-v*.zip` from the [latest release](../../releases/latest) and unzip it
   (or clone this repository).
2. Open the extensions page: `chrome://extensions` in Chrome, `edge://extensions` in Edge.
3. Turn on **Developer mode**.
4. Click **Load unpacked** and choose the unzipped `cleantabs` folder (the one containing `manifest.json`).
5. Pin cleantabs to the toolbar.

Keep the folder where it is: the browser loads the extension from it.

## Use it

| Action | How |
|---|---|
| Open the side panel | Click the cleantabs icon, or press **Alt+Shift+T** |
| Open stats | **Stats** button in the panel, or **Alt+Shift+S** |
| Jump to a tab | Click it |
| Park or close one tab | Hover it and click the tray icon (Park) or ✕ (Close) |
| Park or close a whole group | Hover the group header: **Park all**, **Close all** |
| Move a site's tabs to their own window | Domain view, hover the site: **Own window** |
| Clean up | Stale view, tick tabs, then **Park**, **Close** or **Keep** |
| Reopen parked tabs | Parked view: click a tab, or **Reopen all** |

Change the shortcuts at `chrome://extensions/shortcuts` (or `edge://extensions/shortcuts`).

## Settings

Edit `config.yaml` in the extension folder, then click the reload icon on cleantabs' card on the
extensions page. Invalid values fall back to defaults and show a yellow note in the panel.

```yaml
views:
  default_view: window            # window | domain | recency | stale | parked
  recency_buckets: [10m, 1h, 6h, 1d]
stale:
  never_activated_after: 1h       # opened but never looked at
  inactive_after: 1d              # not looked at for this long
stats:
  auto_open:
    threshold_min: 30             # notify after this much time on one site today
    quiet_hours: null             # e.g. { start: "22:00", end: "07:00" }
```

See the comments in [`config.yaml`](config.yaml) for every option.

## AI project grouping (optional)

cleantabs can suggest **projects** by finding related tabs from their titles. For example, it
groups three Kubernetes tabs together and Amazon + Slickdeals tabs under "Shopping". Accepted
projects become colored tab groups in the tab strip. The model is small (all-MiniLM-L6-v2,
about 23 MB) and runs inside the extension. Tab titles never leave your computer.

It's **off by default**. To turn it on:

1. Set `features.projects: true` in `config.yaml` and reload the extension.
2. Open the **Projects** tab and click **Download AI model**. This one-time download from
   Hugging Face is stored in your browser. If you'd rather keep the files in the extension
   folder, run `tools/fetch-model.ps1` (Windows) or `tools/fetch-model.sh` (macOS/Linux) instead.
3. Click **Suggest groups**.

## Privacy

- All data (tab history, active time, parked tabs) is stored locally in your browser.
- cleantabs makes no network requests, with one exception: the optional AI model download,
  which only happens when you click it.
- Permissions: `tabs`, `tabGroups`, `storage`, `unlimitedStorage`, `sidePanel`, `idle`, `alarms`,
  `notifications`. No access to page contents.
- Each browser and browser profile runs its own copy, with its own data.

## Development

Plain JavaScript (ES modules), no build step. See [`plan.md`](plan.md) for the design.

```sh
npm ci                                        # dev tools only (fake-indexeddb, Playwright); the extension has no dependencies
npm test                                      # unit tests: service worker, stats, views, config, AI clustering
npm run coverage                              # same, with a coverage table (fails under 85% of lines)
npm run e2e                                   # loads the real extension in headless Chromium
BROWSER_CHANNEL=msedge npm run e2e            # same, in the installed Microsoft Edge
node tests/e2e-step2.mjs . /tmp/shots          # AI grouping, needs the model files in models/
node tests/screenshots.mjs . docs/screenshots  # regenerate README screenshots
```

The [Tests workflow](.github/workflows/tests.yml) runs the unit tests (with coverage) and the browser
tests in Chromium and Edge on every push. It keeps no caches or artifacts.

Releases are automatic: bump `version` in `manifest.json` on `main` and the
[Release workflow](.github/workflows/release.yml) builds the zip and publishes `v<version>`.

Use Chrome for Testing or Chromium for the end-to-end tests. Branded Chrome no longer allows loading
extensions from the command line.

## License

MIT, see [LICENSE](LICENSE). Bundles [js-yaml](https://github.com/nodeca/js-yaml) (MIT) and
[onnxruntime-web](https://github.com/microsoft/onnxruntime) (MIT).
