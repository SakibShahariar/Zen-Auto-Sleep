# Zen Auto Sleep

> **Pre-release:** 0.1.0. This mod has not yet been runtime-tested in Zen Browser. Treat it as experimental until installation, unloading, protection rules, and tab restoration have been verified.

A lightweight [Sine](https://github.com/CosmoCreeper/Sine) mod for Zen Browser that automatically unloads inactive tabs to reduce memory use and background CPU activity.

Tabs remain visible in the tab strip. Their page is discarded using Firefox's native tab-unloading mechanism and reloads when selected again.

## Features

- Automatically unloads tabs after a configurable inactivity period.
- Checks periodically, with a configurable interval.
- Responds to Firefox memory-pressure notifications.
- Keeps the active tab and a configurable minimum number of tabs loaded.
- Limits how many tabs are unloaded in one pass to avoid sudden disruption.
- Protects pinned tabs and tabs playing audio or video by default.
- Can limit unloading to the current Zen Space.
- Skips Zen placeholder tabs and split-view tabs.
- Uses non-forced native unloading, allowing Firefox to refuse unsafe discards.
- Settings are available through Sine.

## Install

1. Install [Sine](https://github.com/CosmoCreeper/Sine) in Zen Browser.
2. Enable Sine's unofficial JavaScript setting: set `sine.allow-unsafe-js` to `true` in `about:config`.
3. Open Sine's settings and install this repository:
   `SakibShahariar/Zen-Auto-Sleep`
4. Restart Zen Browser if Sine requests it.

## Settings

| Setting | Default | Description |
| --- | ---: | --- |
| Enable automatic tab unloading | On | Master switch |
| Inactivity period | 15 minutes | How long a tab must remain unused before normal unloading |
| Check interval | 1 minute | How often the mod looks for eligible tabs |
| Minimum loaded tabs | 3 | Prevents unloading below this number of loaded tabs |
| Maximum unloads per check | 2 | Caps each scheduled unloading pass |
| Never unload pinned tabs | On | Protects pinned tabs |
| Never unload tabs playing media | On | Protects tabs with active media indicators |
| Current Space only | Off | Restricts automatic unloading to the active Space |
| Fade unloaded tabs | On | Uses Firefox's discarded-tab appearance |
| Memory-pressure unloading | On | Allows an earlier pass after Firefox reports memory pressure |
| Debug logging | Off | Logs decisions to the Browser Console |

When memory pressure is reported, the inactivity grace period is reduced to two minutes. The minimum-loaded-tabs limit and all tab-protection rules still apply.

## Safety behavior

Zen Auto Sleep never unloads the selected tab, never force-discards a page, and rechecks a tab after preparing its session state. Firefox may refuse to unload a tab when it has an open dialog or another condition that prevents safe discarding.

The mod relies on browser-chrome APIs and some Zen-specific tab attributes. Zen or Firefox updates may change these internals. If unloading stops working after an update, enable debug logging and report the Zen version and relevant Browser Console output.

## Development

The main script is `zen-auto-sleep.uc.js`. Sine loads it in the browser window through `theme.json`.

## License

MIT