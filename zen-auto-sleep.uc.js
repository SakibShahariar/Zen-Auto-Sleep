// ==UserScript==
// @name            Zen Auto Sleep
// @description     Automatically unload inactive tabs to reduce memory usage.
// @include         main
// ==/UserScript==

(function zenAutoSleep() {
  "use strict";

  const TAG = "[zen-auto-sleep]";
  const PREF = "mod.zen-auto-sleep.";
  const DEFAULTS = {
    enabled: true,
    inactivity_minutes: 15,
    check_interval_minutes: 1,
    minimum_loaded_tabs: 3,
    max_unloads_per_check: 2,
    skip_pinned: true,
    skip_playing_media: true,
    current_space_only: false,
    fade_unloaded: true,
    memory_pressure: true,
    memory_pressure_grace_minutes: 2,
    memory_pressure_policy: "balanced",
    diagnostics: false,
    cooldown_minutes: 2,
    protected_hosts: "",
    dry_run: false,
    debug: false,
  };

  function pref(name) {
    const fallback = DEFAULTS[name];
    try {
      if (typeof fallback === "boolean") {
        return Services.prefs.getBoolPref(PREF + name, fallback);
      }
      if (typeof fallback === "number") {
        return Services.prefs.getIntPref(PREF + name, fallback);
      }
      if (typeof fallback === "string") {
        return Services.prefs.getStringPref(PREF + name, fallback);
      }
    } catch (_) {}
    return fallback;
  }

  function log(...args) {
    if (pref("debug")) console.log(TAG, ...args);
  }

  // Keep only bounded, local, content-free decision metadata. Never store
  // URLs, hostnames, titles, or page content in diagnostic history.
  const diagnosticHistory = [];
  const MAX_DIAGNOSTIC_EVENTS = 100;
  const keepLoadedTabs = new WeakSet();
  const cooldownUntil = new WeakMap();
  const TAB_MENU_ITEM_ID = "zen-auto-sleep-keep-loaded";
  const browserLifecycleListeners = new Map();
  const tabLifecycleBrowsers = new WeakMap();
  let tabMenuItem = null;
  let tabContextMenu = null;
  let tabMenuPopupHandler = null;

  function diagnosticReasonCode(reason) {
    const codes = {
      "window is shutting down": "window_shutting_down",
      "automatic unloading is disabled": "automatic_unloading_disabled",
      "memory-pressure unloading is disabled": "memory_pressure_disabled",
      "tab is no longer loaded or eligible": "tab_not_eligible",
      "per-tab Keep Loaded protection": "per_tab_keep_loaded",
      "recently loaded, restored, or reloaded tab": "recent_load_restore_cooldown",
      "Zen placeholder tab": "zen_placeholder",
      "split-view tab": "split_view",
      "pinned tab": "pinned_tab",
      "protected hostname": "protected_hostname",
      "media playback protection": "media_playback",
      "active PiP, sharing, loading, or real-time activity": "active_realtime_activity",
      "tab is not verifiably in the active Space": "unknown_or_other_space",
      "last-access timestamp is unavailable": "unknown_last_access",
      "tab has not been inactive long enough": "insufficient_inactivity",
      "temporary backoff after a previous discard failure": "discard_backoff",
      "minimum loaded-tab limit reached": "minimum_loaded_floor",
    };
    return codes[reason] || (reason ? "other_exclusion" : "");
  }

  function recordDiagnostic(event, reason = "") {
    if (!pref("diagnostics")) return;
    diagnosticHistory.push({
      time: Date.now(),
      event: String(event),
      code: String(event),
      reasonCode: diagnosticReasonCode(reason),
      reason: String(reason),
    });
    if (diagnosticHistory.length > MAX_DIAGNOSTIC_EVENTS) {
      diagnosticHistory.splice(0, diagnosticHistory.length - MAX_DIAGNOSTIC_EVENTS);
    }
  }

  function setKeepLoaded(tab, enabled) {
    if (!tab || typeof tab !== "object") return false;
    if (enabled) keepLoadedTabs.add(tab);
    else keepLoadedTabs.delete(tab);
    return keepLoadedTabs.has(tab);
  }

  function unwatchBrowserLifecycle(browser) {
    const listener = browser && browserLifecycleListeners.get(browser);
    if (!listener) return;
    try {
      browser.removeEventListener?.("load", listener, true);
      browser.removeEventListener?.("pageshow", listener, true);
    } catch (_) {}
    browserLifecycleListeners.delete(browser);
  }

  function watchTabLifecycle(tab) {
    const browser = tab?.linkedBrowser;
    if (!browser) return;

    // A tab can acquire a new browser element after remoteness/process changes.
    // Retire the old element's listeners instead of retaining detached browsers.
    const previousBrowser = tabLifecycleBrowsers.get(tab);
    if (previousBrowser && previousBrowser !== browser) {
      unwatchBrowserLifecycle(previousBrowser);
    }
    if (browserLifecycleListeners.has(browser)) {
      tabLifecycleBrowsers.set(tab, browser);
      return;
    }

    const protect = () => cooldownUntil.set(tab, Date.now() + clamp(pref("cooldown_minutes"), 1, 30) * 60_000);
    try {
      browser.addEventListener?.("load", protect, true);
      browser.addEventListener?.("pageshow", protect, true);
      browserLifecycleListeners.set(browser, protect);
      tabLifecycleBrowsers.set(tab, browser);
    } catch (_) {}
  }

  function onTabClosed(event) {
    const tab = event?.target;
    const browser = tab && tabLifecycleBrowsers.get(tab) || tab?.linkedBrowser;
    unwatchBrowserLifecycle(browser);
    if (tab && typeof tab === "object") tabLifecycleBrowsers.delete(tab);
  }

  function onTabRestored(event) {
    const tab = event?.target;
    if (tab && tab.linkedBrowser) {
      cooldownUntil.set(tab, Date.now() + clamp(pref("cooldown_minutes"), 1, 30) * 60_000);
    }
  }

  function mountTabContextMenuItem() {
    const menu = window.document?.getElementById("tabContextMenu");
    if (!menu || tabMenuItem) return;
    try {
      const item = window.document.createXULElement
        ? window.document.createXULElement("menuitem")
        : window.document.createElementNS("http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul", "menuitem");
      item.id = TAB_MENU_ITEM_ID;
      item.setAttribute("label", "Keep Loaded");
      const anchor = window.document.getElementById("context_bookmarkTab") ||
        window.document.getElementById("context_closeTab") || null;
      menu.insertBefore(item, anchor);
      const commandHandler = () => {
        const tab = window.TabContextMenu?.contextTab;
        if (!tab) return;
        const enabled = !keepLoadedTabs.has(tab);
        setKeepLoaded(tab, enabled);
        item.setAttribute("label", enabled ? "Allow Auto Sleep" : "Keep Loaded");
      };
      item.addEventListener("command", commandHandler);
      tabMenuPopupHandler = event => {
        if (event.target !== menu) return;
        const tab = window.TabContextMenu?.contextTab;
        item.hidden = !tab;
        item.disabled = !tab;
        if (tab) item.setAttribute("label", keepLoadedTabs.has(tab) ? "Allow Auto Sleep" : "Keep Loaded");
      };
      menu.addEventListener("popupshowing", tabMenuPopupHandler);
      tabContextMenu = menu;
      tabMenuItem = item;
    } catch (error) {
      console.warn(TAG, "Could not install the Keep Loaded tab-menu item", error);
    }
  }

  function removeTabContextMenuItem() {
    if (tabContextMenu && tabMenuPopupHandler) {
      tabContextMenu.removeEventListener("popupshowing", tabMenuPopupHandler);
    }
    tabMenuItem?.remove();
    tabMenuItem = null;
    tabContextMenu = null;
    tabMenuPopupHandler = null;
  }

  function clamp(value, min, max) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
  }

  function isPlaceholder(tab) {
    return tab.hasAttribute("zen-empty-tab") ||
      tab.hasAttribute("zen-glance-tab");
  }

  function isSplitView(tab) {
    try {
      return tab.hasAttribute("split-view") ||
        !!gBrowser.splitViewBrowsers?.includes(tab.linkedBrowser);
    } catch (_) {
      return true;
    }
  }

  function activeSpaceId() {
    try {
      const workspace = window.gZenWorkspaces?.activeWorkspace;
      const id = typeof workspace === "string" ? workspace : workspace?.uuid;
      return typeof id === "string" && id.length ? id : null;
    } catch (_) {
      return null;
    }
  }

  function belongsToActiveSpace(tab) {
    // Zen essential tabs are intentionally shared by every Space.
    if (tab.hasAttribute("zen-essential")) return true;

    const id = activeSpaceId();
    if (!id) return false;

    const tabSpace = tab.getAttribute("zen-workspace-id");
    return typeof tabSpace === "string" && tabSpace.length > 0 &&
      tabSpace === id;
  }

  function isPlayingMedia(tab) {
    return tab.hasAttribute("soundplaying") ||
      tab.hasAttribute("activemedia-blocked");
  }
  let protectedHostsSource = null;
  let protectedHostsCache = [];

  function protectedHosts() {
    const source = pref("protected_hosts");
    if (source !== protectedHostsSource) {
      protectedHostsSource = source;
      protectedHostsCache = source
        .split(/[\s,;]+/)
        .map(value => value.trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, ""))
        .filter(Boolean);
    }
    return protectedHostsCache;
  }

  function isProtectedHost(tab) {
    const patterns = protectedHosts();
    if (!patterns.length) return false;

    try {
      const host = tab.linkedBrowser?.currentURI?.asciiHost?.toLowerCase();
      if (!host) return false;
      return patterns.some(pattern =>
        host === pattern || host.endsWith("." + pattern)
      );
    } catch (_) {
      // If the URL cannot be inspected while host protection is configured,
      // do not assume the tab is outside the protected list.
      return true;
    }
  }

  function hasActiveSharingOrRealtimeActivity(tab) {
    try {
      // These attributes are used by Zen's own tab/workspace logic.
      // Zen's tab-close safety policy explicitly protects PiP tabs.
      // Active sharing is checked through webrtcUI and the browsing context
      // below, rather than undocumented tab fields.
      if (tab.hasAttribute("pictureinpicture")) return true;
      if (tab.hasAttribute("busy")) return true;

      const browser = tab.linkedBrowser;
      if (!browser) return true;

      // Zen's own workspace close-safety logic uses both checks. If either
      // API is unavailable, we cannot establish that the tab is safe.
      if (typeof window.webrtcUI?.browserHasStreams !== "function") {
        return true;
      }
      if (window.webrtcUI.browserHasStreams(browser)) return true;

      const currentWindowGlobal =
        browser.browsingContext?.currentWindowGlobal;
      if (
        typeof currentWindowGlobal?.hasActivePeerConnections !== "function"
      ) {
        return true;
      }
      return currentWindowGlobal.hasActivePeerConnections();
    } catch (_) {
      // An inaccessible activity state is not proof that a tab is safe.
      return true;
    }
  }

  function lastAccessed(tab) {
    // Unknown timestamps must never be interpreted as ancient activity.
    for (const property of ["lastAccessed", "_lastAccessed"]) {
      try {
        const value = tab[property];
        if (value === null || value === undefined || value === "") continue;
        const timestamp = Number(value);
        if (Number.isFinite(timestamp) && timestamp > 0) return timestamp;
      } catch (_) {}
    }
    return null;
  }

  function isLoadedTab(tab) {
    return tab.isConnected && !tab.closing && !!tab.linkedPanel &&
      !isPlaceholder(tab) && !isSplitView(tab);
  }

  function loadedTabs() {
    const result = [];
    for (const tab of gBrowser.tabs) {
      watchTabLifecycle(tab);
      if (isLoadedTab(tab)) result.push(tab);
    }
    return result;
  }

  function countLoadedTabs() {
    let count = 0;
    for (const tab of gBrowser.tabs) {
      if (isLoadedTab(tab)) count++;
    }
    return count;
  }

  function minimumInactivityMs(memoryPressure) {
    if (!memoryPressure) return clamp(pref("inactivity_minutes"), 1, 1440) * 60_000;
    const configuredGrace = clamp(pref("memory_pressure_grace_minutes"), 1, 60);
    const policy = pref("memory_pressure_policy");
    const grace = policy === "conservative" ? Math.max(5, configuredGrace)
      : policy === "aggressive" ? 1 : configuredGrace;
    return grace * 60_000;
  }

  const failureCount = new WeakMap();
  const retryAfter = new WeakMap();

  function failureBackoffActive(tab, now) {
    return (retryAfter.get(tab) || 0) > now;
  }

  function recordDiscardFailure(tab) {
    const failures = Math.min(7, (failureCount.get(tab) || 0) + 1);
    failureCount.set(tab, failures);
    const delay = Math.min(30 * 60_000, 30_000 * (2 ** (failures - 1)));
    retryAfter.set(tab, Date.now() + delay);
  }

  function clearDiscardFailure(tab) {
    failureCount.delete(tab);
    retryAfter.delete(tab);
  }

  function skipReason(tab, memoryPressure, now = Date.now(), checkLoadedFloor = true) {
    if (destroyed || window.closed) return "window is shutting down";
    if (!pref("enabled")) return "automatic unloading is disabled";
    if (memoryPressure && !pref("memory_pressure")) {
      return "memory-pressure unloading is disabled";
    }
    if (!tab || !tab.isConnected || tab.closing ||
        tab.selected || tab.hasAttribute("multiselected") ||
        tab === gBrowser.selectedTab || !tab.linkedPanel) {
      return "tab is no longer loaded or eligible";
    }
    if (keepLoadedTabs.has(tab)) return "per-tab Keep Loaded protection";
    if ((cooldownUntil.get(tab) || 0) > now) return "recently loaded, restored, or reloaded tab";
    if (isPlaceholder(tab)) return "Zen placeholder tab";
    if (isSplitView(tab)) return "split-view tab";
    if (pref("skip_pinned") && tab.pinned) return "pinned tab";
    if (isProtectedHost(tab)) return "protected hostname";
    if (pref("skip_playing_media") && isPlayingMedia(tab)) {
      return "media playback protection";
    }
    if (hasActiveSharingOrRealtimeActivity(tab)) {
      return "active PiP, sharing, loading, or real-time activity";
    }
    if (pref("current_space_only") && !belongsToActiveSpace(tab)) {
      return "tab is not verifiably in the active Space";
    }

    const accessed = lastAccessed(tab);
    if (accessed === null) return "last-access timestamp is unavailable";
    if (now - accessed < minimumInactivityMs(memoryPressure)) {
      return "tab has not been inactive long enough";
    }
    if (failureBackoffActive(tab, now)) {
      return "temporary backoff after a previous discard failure";
    }
    if (checkLoadedFloor) {
      const keepLoaded = clamp(pref("minimum_loaded_tabs"), 1, 100);
      if (countLoadedTabs() <= keepLoaded) {
        return "minimum loaded-tab limit reached";
      }
    }
    return null;
  }

  let compatibilityWarningShown = false;

  function compatibilityReport() {
    const missing = [];
    if (typeof gBrowser.prepareDiscardBrowser !== "function") missing.push("gBrowser.prepareDiscardBrowser");
    if (typeof gBrowser.discardBrowser !== "function") missing.push("gBrowser.discardBrowser");
    const peerConnectionInspector = Array.from(gBrowser.tabs).some(tab => typeof tab.linkedBrowser?.browsingContext?.currentWindowGlobal?.hasActivePeerConnections === "function");
    return {
      supported: missing.length === 0,
      missing,
      browserVersion: Services.appinfo?.version ?? "unknown",
      platformVersion: Services.appinfo?.platformVersion ?? "unknown",
      safetyInspection: {
        webrtcStreams: typeof window.webrtcUI?.browserHasStreams === "function",
        peerConnections: peerConnectionInspector,
      },
    };
  }

  function hasNativeDiscardSupport() {
    const missing = [];
    if (typeof gBrowser.prepareDiscardBrowser !== "function") missing.push("gBrowser.prepareDiscardBrowser");
    if (typeof gBrowser.discardBrowser !== "function") missing.push("gBrowser.discardBrowser");
    if (missing.length && !compatibilityWarningShown) {
      compatibilityWarningShown = true;
      console.warn(
        TAG,
        "Automatic unloading disabled; required browser APIs are unavailable:",
        missing.join(", ")
      );
    }
    return missing.length === 0;
  }

  async function discard(tab, memoryPressure) {
    const initialReason = skipReason(tab, memoryPressure);
    if (initialReason) {
      recordDiagnostic("skipped", initialReason);
      log("Keeping tab:", initialReason);
      return false;
    }

    // Never force-discard: Firefox may refuse tabs with dialogs or unload guards.
    if (typeof gBrowser.prepareDiscardBrowser !== "function") {
      log("Tab unloading skipped: session-state preparation is unavailable");
      return false;
    }

    try {
      recordDiagnostic("preparation-started");
      await gBrowser.prepareDiscardBrowser(tab);
    } catch (error) {
      // Do not discard if session state could not be flushed safely.
      recordDiscardFailure(tab);
      recordDiagnostic("preparation-failed", "session-state preparation rejected");
      log("Could not prepare tab for unloading; keeping it loaded", error);
      return false;
    }

    // Re-evaluate every mutable policy decision after asynchronous preparation:
    // activity, preferences, Space ownership, backoff, and the loaded-tab floor.
    const finalReason = skipReason(tab, memoryPressure);
    if (finalReason) {
      recordDiagnostic("skipped-after-preparation", finalReason);
      log("Keeping tab after preparation:", finalReason);
      return false;
    }
    if (pref("dry_run")) {
      log("Keeping tab: dry-run mode was enabled during preparation");
      return false;
    }

    try {
      const discarded = gBrowser.discardBrowser(tab, {
        forceDiscard: false,
        renderDiscarded: pref("fade_unloaded"),
        skipOnClose: true,
      }) === true;
      if (discarded) {
        clearDiscardFailure(tab);
        recordDiagnostic("unloaded");
      } else {
        recordDiscardFailure(tab);
        recordDiagnostic("discard-refused", "browser declined the non-forced discard");
        log("Browser declined to discard tab; applying retry backoff");
      }
      return discarded;
    } catch (error) {
      recordDiscardFailure(tab);
      recordDiagnostic("discard-failed", "browser discard API threw an error");
      console.warn(TAG, "Tab unloading failed", error);
      return false;
    }
  }

  let running = false;
  let runningMemoryPressure = false;
  let pendingMemoryPressure = false;
  let destroyed = false;
  let timer = null;
  let startupCheck = null;

  async function unloadInactive({ memoryPressure = false } = {}) {
    if (destroyed || !pref("enabled") || window.closed) return;
    if (!hasNativeDiscardSupport()) return;
    if (memoryPressure) recordDiagnostic("memory-pressure-requested");
    if (running) {
      // A pressure event during a normal pass must not be lost. Events during
      // an existing pressure pass are already covered by that pass.
      if (memoryPressure && !runningMemoryPressure) {
        pendingMemoryPressure = true;
        recordDiagnostic("memory-pressure-coalesced");
      }
      return;
    }

    running = true;
    runningMemoryPressure = memoryPressure;

    try {
      const candidates = loadedTabs()
        .filter(tab => {
          const reason = skipReason(tab, memoryPressure, Date.now(), false);
          if (reason) {
            recordDiagnostic("skipped", reason);
            log("Skipping tab:", reason);
          }
          return !reason;
        })
        // Snapshot access times once. Re-reading lastAccessed from the sort
        // comparator invokes tab getters O(N log N) times on large tab sets.
        .map(tab => ({ tab, accessed: lastAccessed(tab) }))
        .sort((a, b) => a.accessed - b.accessed);

      let unloaded = 0;
      let attempted = 0;

      for (const candidate of candidates) {
        const tab = candidate.tab;
        if (destroyed || !pref("enabled") || window.closed) break;

        const maxPerCheck = clamp(pref("max_unloads_per_check"), 1, 50);
        if (attempted >= maxPerCheck) break;

        // Normal discard() performs the current-policy check immediately
        // before preparation. Avoid repeating all activity/host checks here.
        if (pref("dry_run")) {
          const reason = skipReason(tab, memoryPressure, Date.now(), false);
          if (reason) {
            recordDiagnostic("skipped", reason);
            continue;
          }
          attempted++;
          log("Dry run: would unload an eligible inactive tab");
          continue;
        }

        attempted++;
        if (await discard(tab, memoryPressure)) {
          unloaded++;
        }
      }

      if (unloaded) {
        log("Unloaded", unloaded, "inactive tab(s)",
          memoryPressure ? "after memory pressure" : "during scheduled check");
      }
    } catch (error) {
      console.error(TAG, "Automatic unloading failed", error);
    } finally {
      running = false;
      runningMemoryPressure = false;

      if (
        pendingMemoryPressure && !destroyed && pref("enabled") &&
        pref("memory_pressure")
      ) {
        pendingMemoryPressure = false;
        Promise.resolve().then(() => unloadInactive({ memoryPressure: true }));
      } else {
        pendingMemoryPressure = false;
      }
    }
  }

  function schedule() {
    if (timer !== null) clearInterval(timer);
    if (startupCheck !== null) clearTimeout(startupCheck);
    timer = null;
    startupCheck = null;
    if (!pref("enabled")) return;

    const minutes = clamp(pref("check_interval_minutes"), 1, 60);
    timer = setInterval(() => unloadInactive(), minutes * 60_000);
  }

  function onMemoryPressure() {
    if (pref("memory_pressure")) {
      log("Memory pressure notification received");
      unloadInactive({ memoryPressure: true });
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    pendingMemoryPressure = false;
    if (timer !== null) clearInterval(timer);
    if (startupCheck !== null) clearTimeout(startupCheck);
    timer = null;
    startupCheck = null;
    try {
      gBrowser.tabContainer?.removeEventListener("SSTabRestored", onTabRestored, true);
      gBrowser.tabContainer?.removeEventListener("TabClose", onTabClosed, true);
    } catch (_) {}
    removeTabContextMenuItem();
    for (const browser of browserLifecycleListeners.keys()) {
      unwatchBrowserLifecycle(browser);
    }
    browserLifecycleListeners.clear();
    try {
      Services.obs.removeObserver(onMemoryPressure, "memory-pressure");
    } catch (_) {}
    try {
      Services.prefs.removeObserver(PREF, onPreferenceChanged);
    } catch (_) {}
    window.removeEventListener("unload", destroy);
    if (window.__zenAutoSleep?.destroy === destroy) {
      delete window.__zenAutoSleep;
    }
  }

  function onPreferenceChanged() {
    schedule();
  }

  // Prevent duplicate timers and observers after a Sine reload/update.
  window.__zenAutoSleep?.destroy();
  window.__zenAutoSleep = {
    destroy,
    getHistory() {
      return diagnosticHistory.map(entry => ({ ...entry }));
    },
    getCompatibility() {
      return compatibilityReport();
    },
    setKeepLoaded,
    isKeepLoaded(tab) {
      return !!tab && keepLoadedTabs.has(tab);
    },
    clearHistory() {
      diagnosticHistory.length = 0;
    },
  };

  Services.obs.addObserver(onMemoryPressure, "memory-pressure");
  gBrowser.tabContainer?.addEventListener("SSTabRestored", onTabRestored, true);
  gBrowser.tabContainer?.addEventListener("TabClose", onTabClosed, true);
  mountTabContextMenuItem();
  Services.prefs.addObserver(PREF, onPreferenceChanged);
  window.addEventListener("unload", destroy, { once: true });

  if (typeof window.addUnloadListener === "function") {
    window.addUnloadListener(destroy);
  }

  schedule();
  // Run one initial check after startup; the inactivity threshold still applies.
  startupCheck = setTimeout(() => {
    startupCheck = null;
    unloadInactive();
  }, 10_000);
  log("Loaded");
})();