# Zen Auto Sleep

> **Pre-release:** 0.2.0. This mod has not yet been runtime-tested in Zen Browser. Treat it as experimental until installation, unloading, protection rules, and tab restoration have been verified in the exact Zen release you use.

A lightweight [Sine](https://github.com/CosmoCreeper/Sine) mod for Zen Browser that automatically unloads inactive tabs to reduce memory use and background CPU activity.

Tabs remain in the tab strip. The mod uses Firefox's native, non-forced tab-discard mechanism; selecting a discarded tab lets the browser restore it.

## Features

- Automatically unloads tabs after a configurable inactivity period.
- Checks periodically, with a configurable interval.
- Responds to Firefox memory-pressure notifications.
- Keeps the active tab and a configurable minimum number of loaded tabs alive.
- Limits successful unloads per pass.
- Protects pinned tabs and, by default, tabs with active audio/media indicators.
- Protects Zen Picture-in-Picture tabs, loading tabs, and tabs with active WebRTC streams or peer connections.
- Requires Zen's WebRTC stream and active-peer-connection inspection APIs; if either is unavailable, the tab is skipped.
- Can limit unloading to tabs whose Space ownership can be verified.
- Can protect configured hostnames and all their subdomains.
- Provides a per-tab **Keep Loaded** action in the tab context menu; this override lasts for the current browser window only.
- Applies a configurable cooldown after a tab loads or is restored, preventing stale access timestamps from causing immediate unloading.
- Skips Zen placeholder tabs and split-view tabs.
- Uses native non-forced unloading; Firefox may refuse unsafe discards.
- Revalidates eligibility, inactivity, preferences, and the loaded-tab floor after asynchronous session-state preparation.
- Coalesces memory-pressure notifications that arrive during a normal unload pass.
- Applies an exponential retry backoff after a failed or refused discard.
- Offers a dry-run mode that logs eligible tabs without unloading them.
- Exposes an opt-in bounded diagnostic history with stable event/reason codes; it never records page titles, URLs, or hostnames.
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
| Inactivity period | 15 minutes | Minimum idle time for normal unloading |
| Check interval | 1 minute | How often the mod looks for eligible tabs |
| Minimum loaded tabs | 3 | Hard floor; checked again immediately before each discard |
| Maximum unloads per check | 2 | Caps discard attempts in one pass, including refusals |
| Never unload pinned tabs | On | Protects pinned tabs |
| Never unload tabs playing media | On | Protects tabs with Zen's active media indicators |
| Current Space only | Off | Requires a known active Space and matching tab Space ID |
| Use browser discarded-tab appearance | On | Uses Firefox's native discarded-tab rendering |
| Memory-pressure unloading | On | Allows an earlier pass after Firefox reports memory pressure |
| Memory-pressure response | Balanced | Conservative waits at least 5 minutes; balanced uses the configured grace; aggressive uses 1 minute |
| Memory-pressure grace period | 2 minutes | Configurable idle time used by the balanced policy |
| Local diagnostics | Off | Keeps up to 100 privacy-safe event records in memory; cleared on mod/window teardown |
| Protected hostnames | Empty | Comma-separated hostnames; exact domains and subdomains are protected |
| Keep Loaded | Off per tab | Tab context-menu override; in-memory and per-window only |
| Load/restore cooldown | 2 minutes | Prevents unloading shortly after a document load or session restore |
| Dry run | Off | Logs eligible candidates without preparing or unloading them |
| Debug logging | Off | Logs decisions to the Browser Console without page content |

Memory-pressure unloading still respects every protection rule and the minimum-loaded-tabs floor. Conservative policy waits at least five minutes, balanced uses the configured grace period, and aggressive uses one minute; all three retain the same safety checks. Notifications arriving during a normal pass are coalesced into one follow-up pressure pass.

## Safety behavior and known limitations

- A tab is checked again after `prepareDiscardBrowser()` resolves. If it became active, recently accessed, protected, moved out of the selected Space, or the mod was disabled, it is not discarded.
- Missing or invalid access timestamps are treated as unknown and skipped; they are never treated as ancient.
- Host protection matches exact hostnames and their subdomains, using the browser's ASCII hostname. Enter hostnames only (not full URLs); IDNs should be entered in punycode form.
- Unknown Space ownership fails closed when **Current Space only** is enabled. Zen essential tabs are treated as shared across Spaces.
- Picture-in-Picture tabs, tabs marked `busy`, active WebRTC streams, and active peer connections are protected. The WebRTC checks use the same browser APIs called by Zen's own Space close-safety logic. Multiselected tabs are also protected. If either required WebRTC inspection API is unavailable or throws, the tab is skipped.
- The audio/media preference controls the `soundplaying` and `activemedia-blocked` indicators. Zen does not expose a single verified, stable tab-level signal for every muted inline video playback state; this mod cannot promise to detect every silent video. Keep this limitation in mind.
- A failed preparation or browser refusal triggers an exponential retry delay, starting at 30 seconds and capped at 30 minutes.
- The mod never force-discards a page. Firefox may refuse to unload a tab when a dialog or another browser condition prevents safe discarding.
- Per-tab Keep Loaded overrides are held in memory and intentionally do not claim to survive browser restart or session restoration.
- The load/restore cooldown is per tab object; it is cleared naturally when the tab is closed or replaced.
- The native discarded-tab UI is retained. This mod does not navigate a sleeping tab to a custom page, because doing so could replace the original URL or session restoration state.

## Compatibility and verification

The implementation was source-audited against Zen's public `dev` branch on 2026-12-25 for the following internal signals:

- `gZenWorkspaces.activeWorkspace` and `zen-workspace-id`.
- `zen-essential`, `pictureinpicture`, and `busy` tab state; multiselection is also checked before discard.
- `window.webrtcUI.browserHasStreams(browser)`.
- `browser.browsingContext.currentWindowGlobal.hasActivePeerConnections()`.
- Startup feature detection for the native prepare/discard APIs; unloading is disabled if either is missing.
- Zen's native discarded-tab wireframe behavior.

This is source-level evidence, not a runtime compatibility guarantee. The project still needs manual verification in the exact stable Zen build and operating systems it claims to support. Zen or Firefox updates may change browser-chrome APIs.

### Manual runtime verification matrix

| Scenario | Status |
| --- | --- |
| Sine installation and startup | Not yet runtime-verified |
| Normal idle-tab unloading | Not yet runtime-verified |
| Native tab restoration and session state | Not yet runtime-verified |
| Audio, PiP, sharing, and WebRTC protection | Not yet runtime-verified |
| Current-Space filtering | Not yet runtime-verified |
| Memory-pressure follow-up behavior | Covered by automated mock tests; runtime unverified |
| Sine reload and duplicate initialization | Not yet runtime-verified |
| Large tab counts and real memory impact | Not yet runtime-verified |

## Development

The main script is `zen-auto-sleep.uc.js`. Sine loads it in the browser window through `theme.json`.

Enable **Keep local unload diagnostics history** to collect recent decisions, then inspect them in the Browser Console using `window.__zenAutoSleep.getHistory()`; clear the in-memory history with `window.__zenAutoSleep.clearHistory()`. Check browser API support with `window.__zenAutoSleep.getCompatibility()`. The report includes Zen/Firefox version strings, required discard API availability, and WebRTC/peer-connection inspection capability; missing per-tab safety inspectors still cause those tabs to be skipped. The per-tab protection can also be controlled from the tab context menu (Keep Loaded / Allow Auto Sleep). When enabled, the history is bounded to 100 entries and is cleared when the browser window or mod instance is destroyed. Each entry has a stable event/reason code alongside its human-readable reason. It contains no page URLs, hostnames, or titles.

Run the automated tests with Node.js 22 or newer:

```sh
node --check zen-auto-sleep.uc.js
node --test tests/*.test.mjs
```

The tests use a mocked browser environment. They validate policy and race handling but do not replace testing in Zen itself.

## License

MIT
