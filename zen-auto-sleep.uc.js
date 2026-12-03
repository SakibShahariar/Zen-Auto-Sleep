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
    } catch (_) {}
    return fallback;
  }

  function log(...args) {
    if (pref("debug")) console.log(TAG, ...args);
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
      return false;
    }
  }

  function activeSpaceId() {
    try {
      const workspace = window.gZenWorkspaces?.activeWorkspace;
      return typeof workspace === "string" ? workspace : workspace?.uuid ?? null;
    } catch (_) {
      return null;
    }
  }

  function belongsToActiveSpace(tab) {
    const id = activeSpaceId();
    if (!id || tab.hasAttribute("zen-essential")) return true;
    const tabSpace = tab.getAttribute("zen-workspace-id");
    return !tabSpace || tabSpace === id;
  }

  function isPlayingMedia(tab) {
    return tab.hasAttribute("soundplaying") ||
      tab.hasAttribute("activemedia-blocked");
  }

  function isEligible(tab) {
    if (!tab || !tab.isConnected || tab.closing || tab.selected ||
        tab === gBrowser.selectedTab || !tab.linkedPanel) {
      return false;
    }
    if (isPlaceholder(tab) || isSplitView(tab)) return false;
    if (pref("skip_pinned") && tab.pinned) return false;
    if (pref("skip_playing_media") && isPlayingMedia(tab)) return false;
    if (pref("current_space_only") && !belongsToActiveSpace(tab)) return false;
    return true;
  }

  function lastAccessed(tab) {
    const value = Number(tab.lastAccessed ?? tab._lastAccessed ?? 0);
    return Number.isFinite(value) ? value : 0;
  }

  function loadedTabs() {
    return Array.from(gBrowser.tabs).filter(tab =>
      tab.isConnected && !tab.closing && !!tab.linkedPanel &&
      !isPlaceholder(tab) && !isSplitView(tab)
    );
  }

  async function discard(tab) {
    // Never force-discard: Firefox may refuse tabs with dialogs or unload guards.
    if (typeof gBrowser.prepareDiscardBrowser !== "function") {
      log("Tab unloading skipped: session-state preparation is unavailable");
      return false;
    }

    try {
      await gBrowser.prepareDiscardBrowser(tab);
    } catch (error) {
      // Do not discard if session state could not be flushed safely.
      log("Could not prepare tab for unloading; keeping it loaded", error);
      return false;
    }

    // Revalidate after the async session-state preparation.
    if (destroyed || !isEligible(tab)) return false;

    try {
      return gBrowser.discardBrowser(tab, {
        forceDiscard: false,
        renderDiscarded: pref("fade_unloaded"),
        skipOnClose: true,
      }) === true;
    } catch (error) {
      console.warn(TAG, "Tab unloading failed", error);
      return false;
    }
  }

  let running = false;
  let destroyed = false;
  let timer = null;
  let startupCheck = null;

  async function unloadInactive({ memoryPressure = false } = {}) {
    if (destroyed || running || !pref("enabled") || window.closed) return;
    running = true;

    try {
      const now = Date.now();
      const inactivityMs = clamp(pref("inactivity_minutes"), 1, 1440) * 60_000;
      const pressureGraceMs = 2 * 60_000;
      const minimumAge = memoryPressure ? pressureGraceMs : inactivityMs;
      const keepLoaded = clamp(pref("minimum_loaded_tabs"), 1, 100);
      const maxPerCheck = clamp(pref("max_unloads_per_check"), 1, 50);
      const loaded = loadedTabs();

      // Keep the active tab and a configurable number of loaded tabs alive.
      const available = Math.max(0, loaded.length - keepLoaded);
      const limit = Math.min(maxPerCheck, available);
      if (!limit) return;

      const candidates = loaded
        .filter(isEligible)
        .filter(tab => now - lastAccessed(tab) >= minimumAge)
        .sort((a, b) => lastAccessed(a) - lastAccessed(b));

      let unloaded = 0;
      for (const tab of candidates) {
        if (destroyed || unloaded >= limit) break;
        if (await discard(tab)) unloaded++;
      }

      if (unloaded) {
        log("Unloaded", unloaded, "inactive tab(s)",
          memoryPressure ? "after memory pressure" : "during scheduled check");
      }
    } catch (error) {
      console.error(TAG, "Automatic unloading failed", error);
    } finally {
      running = false;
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
  window.__zenAutoSleep = { destroy };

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