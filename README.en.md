[简体中文](README.md) | **English**

![Market Dog — describe the plugin you need](docs/screenshots/banner.png)

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-market-dog"><img src="https://img.shields.io/npm/v/dsh-market-dog.svg" alt="npm version"></a>
  <img src="https://img.shields.io/badge/DSH-%3E%3D0.2.1--rc.5%20%3C0.4.0--0-2563eb.svg" alt="DSH >=0.2.1-rc.5 <0.4.0-0">
  <img src="https://img.shields.io/badge/Node-%3E%3D22-339933.svg" alt="Node >=22">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-d97706.svg" alt="License: MIT"></a>
</p>

---

## 1. What it is

Market Dog is a search plugin for the DSH plugin market. Describe in one sentence what you want a plugin to do, and it finds the plugins that actually fit from the public catalog, then lets you install them right from the results list.

- **Describe the outcome, not the plugin name**: write a sentence in Chinese or English, such as "summarize a long chat into key points" or "let me drag sidebar icons into my own order".
- **Bilingual matching, both ways**: a built-in Chinese-English concept dictionary lets a Chinese description find English plugins and an English description find Chinese ones. Generic words count less; rare words and words that actually appear in a description count more.
- **Exact name matches stay on top**: when the query hits a plugin name, up to 3 matches are pinned with an "Exact match" badge, and they are not hidden by the current filters.
- **Compatibility checked against your DSH**: result rows only flag confirmed-incompatible plugins in red with the host range they require (for example `DSH >=0.2.3-alpha.4 <0.2.4`). Plugins with no declared range, unreadable metadata, or GitHub-only distribution are marked "Unknown" and stay visible. The sidebar can filter by All / Compatible.
- **Optional AI rerank, off by default**: turn on "AI rerank" in the toolbar and the default model you configured in DSH reviews this round of results. The best fit is moved to the top with an "AI" badge; with the switch off, no model is ever called.
- **Filter, sort, and install in one place**: combine category, update time, stars, and compatibility filters, each showing its live match count; switch between relevance and downloads at any time; install from the result row, with already-installed plugins marked automatically.

## 2. Preview

![Search results: AI rerank and compatibility badges](docs/screenshots/search-ai-ranking.png)

| Area | What you see and what you can do |
| --- | --- |
| Search bar | Describe what you need in one sentence. `Enter` searches, `Shift+Enter` adds a new line. On the right are the "AI rerank" switch and the Relevance / Downloads sort. |
| Filter sidebar | Narrow results by category, update time, stars, and compatibility. Every option shows how many matches it would return under the current conditions. Double-click a category to browse all plugins in it by downloads. |
| Result row | Shows the plugin name, summary, author, category, stars, downloads, matched keywords, plus "Exact match", "AI", or a red incompatible badge. The button on the right installs the plugin or shows "Installed". |
| Expanded row | Shows the install command, GitHub / npm links, and a screenshot gallery for the plugin. |

![Empty state and compatibility filter](docs/screenshots/filters-compat.png)

## 3. Quick start

### 3.1 Prerequisites

| Requirement | Details |
| --- | --- |
| DSH | `>=0.2.1-rc.5 <0.4.0-0` |
| Node.js | `>=22` (provided by the DSH host) |
| Network | The first search downloads the plugin catalog from `awesome-dsh-plugin.com` (about 14 MB). After that, a local cache is used and search works offline. |
| Model (optional) | Only needed for "AI rerank": configure a working default model in DSH first. |

### 3.2 Install

```bash
dsh plugin --profile desktop add dsh-market-dog
```

Replace `desktop` with the profile you use (the desktop app usually uses `desktop`; `dsh web` usually uses `web`). After installing or upgrading, reload the DSH page (or reopen the desktop window) and **Market Dog** appears in the left sidebar.

Install from a local checkout (for development):

```bash
dsh plugin --profile desktop add link:<path-to-repo>
```

### 3.3 First use

1. Click **Market Dog** in the left sidebar.
2. Describe the plugin you want in the search box at the top and press `Enter`.
3. Refine with the sidebar filters, Relevance / Downloads at the top right, or "AI rerank"; click "Install" on a result you like.
4. Your description, sort, and filters are saved locally and restored the next time you open the panel.

No API key is required. The only optional switch, "AI rerank", is off by default.

### 3.4 Restoring in a new environment

The plugin has no account and stores no settings in the cloud. Just run the install command from 3.2 again in the new environment; the catalog is downloaded fresh and your UI preferences need to be chosen once more.

### 3.5 Verify

Open the panel and you should see the filter sidebar and the search bar. Searching for "summarize a long chat into key points" should return results with summaries. If the list is empty or stale, click the refresh button at the top right; the first catalog download can take a few seconds to a dozen seconds.

## 4. Design choices

- **Search runs on your machine**: search, sorting, and filtering are handled by the local DSH service. Nothing is uploaded to a third party, and no model is called by default.
- **Only AI rerank makes a request**: it is off by default. When you turn it on, your query and the candidates for this round (at most 20 plugin names, summaries, and stats) are sent to the model you configured in DSH, just for that review. If the model is unavailable, the list immediately falls back to the local order instead of getting stuck.
- **Compatibility prefers "unknown" over a wrong verdict**: the rules match the host requirements DSH uses when installing a plugin. Only confirmed-incompatible plugins are flagged; plugins without enough evidence or readable metadata are marked "Unknown" and stay visible instead of being hidden silently.
- **Exact matches are not hidden by filters**: when you name a specific plugin, category, update time, or star filters will not filter it out.
- **The catalog is public data with a local cache**: it comes from [awesome-dsh-plugin](https://awesome-dsh-plugin.com/plugins.json), downloaded on the first search and cached locally. Background refresh never blocks the current list, and offline search uses the last cached copy.
- **Installing without surprises**: already-installed plugins show "Installed" with a disabled button and are never installed twice. Host logs from a failed install are folded into a one-line message instead of flooding the result row.

## 5. Uninstall and rollback

Uninstall:

```bash
dsh plugin --profile desktop remove dsh-market-dog
```

Reload the DSH page after uninstalling and the sidebar entry disappears.

- **Local cache**: `catalog.json` and `compat.json` under `~/.dsh/market-dog/` (on Windows, `%USERPROFILE%\.dsh\market-dog\`) are only caches and can be deleted; they will be downloaded again on the next install.
- **UI preferences**: the description, sort, filters, and AI switch are kept in the browser local storage of the DSH web UI (`market-dog:*`). Uninstalling the plugin does not clear them; clear the site data of DSH if you want them gone.
- **Remote data**: the plugin stores nothing remotely, and there are no backups or accounts to clean up.

**Rollback**: reinstall any published version and reload the page, for example:

```bash
dsh plugin --profile desktop add dsh-market-dog@0.7.0
```

## 6. FAQ

**Why does a Chinese description find English plugins?**

A built-in Chinese-English concept dictionary first turns your description into the wording used by the market, then matches. That is why "summarize a long chat into key points" can find summarize-style plugins.

**What does "Unknown" mean in the Compatibility group?**

When a plugin does not declare a host range, its metadata cannot be read from npm, or it is distributed only through GitHub, compatibility cannot be confirmed, so it is marked "Unknown". Such plugins are never hidden. Only confirmed-incompatible ones are folded away under Compatible, with the required host range shown in red.

**Why do results take a little longer with "AI rerank" on?**

The Relevance view waits for the model review and then shows the final order in one go. If the model fails or is not configured, the local order is shown immediately. The Downloads view never waits for the model. The switch is off by default, and only your current query plus at most 20 candidates are sent to your own model.

**A plugin I want is missing, or results differ from yesterday.**

The catalog comes from the public market and changes over time. Click refresh at the top right to fetch the latest catalog; offline, the last cached copy is used. If a plugin is still missing, try rephrasing or use one or two words from its name.

**I clicked "Install" and nothing happened, or it says installed.**

Plugins that are already installed have a disabled button and are not installed again. If you installed one elsewhere and the UI still shows "Install", reload the page. A failed install shows a one-line error summary; hover over it to read the folded host log.

**Does the plugin upload what I search for?**

Not by default. Search, sorting, and filtering all run in the local service. Only when you turn on "AI rerank" are the current description and candidate summaries sent to the model configured in DSH.

## 7. License

[MIT](LICENSE) © 2026 wzvx
