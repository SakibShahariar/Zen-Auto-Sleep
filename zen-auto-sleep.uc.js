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

  function recordDiagnostic(event, reason = "") {
    if (!pref("diagnostics")) return;
    diagnosticHistory.push({
      time: Date.now(),
      event: String(event),
      reason: String(reason),
    });
    if (diagnosticHistory.length > MAX_DIAGNOSTIC_EVENTS) {
      diagnosticHistory.splice(0, diagnosticHistory.length - MAX_DIAGNOSTIC_EVENTS);
    }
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
  function isProtectedHost(tab) {
    const patterns = pref("protected_hosts")
      .split(/[\s,;]+/)
      .map(value => value.trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, ""))
      .filter(Boolean);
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

  function loadedTabs() {
    return Array.from(gBrowser.tabs).filter(tab =>
      tab.isConnected && !tab.closing && !!tab.linkedPanel &&
      !isPlaceholder(tab) && !isSplitView(tab)
    );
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
      if (loadedTabs().length <= keepLoaded) {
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
    return { supported: missing.length === 0, missing };
  }

  function hasNativeDiscardSupport() {
    const { missing } = compatibilityReport();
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
        .sort((a, b) => lastAccessed(a) - lastAccessed(b));

      let unloaded = 0;
      let attempted = 0;

      for (const tab of candidates) {
        if (destroyed || !pref("enabled") || window.closed) break;

        const maxPerCheck = clamp(pref("max_unloads_per_check"), 1, 50);
        if (attempted >= maxPerCheck) break;

        const reason = skipReason(tab, memoryPressure, Date.now(), false);
        if (reason) {
          log("Skipping candidate:", reason);
          continue;
        }

        // Dry-run uses the same policy and per-pass budget but never prepares
        // or discards a browser.
        if (pref("dry_run")) {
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
    clearHistory() {
      diagnosticHistory.length = 0;
    },
  };

  Services.obs.addObserver(onMemoryPressure, "memory-pressure");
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