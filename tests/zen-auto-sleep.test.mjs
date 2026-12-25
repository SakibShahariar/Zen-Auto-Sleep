import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { performance } from "node:perf_hooks";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "zen-auto-sleep.uc.js"), "utf8");
const MINUTE = 60_000;

function makeTab({ ageMs = 20 * MINUTE, attributes = [], workspace = "space-a", timestamp = true } = {}) {
  const attrs = new Set(attributes);
  const values = new Map();
  if (workspace !== null) values.set("zen-workspace-id", workspace);
  return {
    isConnected: true,
    closing: false,
    selected: false,
    pinned: false,
    linkedPanel: "panel",
    lastAccessed: timestamp ? Date.now() - ageMs : 0,
    _lastAccessed: undefined,
    linkedBrowser: {
      listeners: new Map(),
      addEventListener(name, callback) { this.listeners.set(name, callback); },
      removeEventListener(name) { this.listeners.delete(name); },
      get listenerCount() { return this.listeners.size; },
      dispatch(name) { this.listeners.get(name)?.({ type: name }); },
      currentURI: { asciiHost: "example.com" },
      browsingContext: {
        currentWindowGlobal: {
          hasActivePeerConnections: () => false,
        },
      },
    },
    hasAttribute(name) { return attrs.has(name); },
    getAttribute(name) { return values.get(name) ?? null; },
    setAttribute(name, value) { attrs.add(name); values.set(name, String(value)); },
    removeAttribute(name) { attrs.delete(name); values.delete(name); },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function environment({ tabs = [], preferences = {}, prepare, discard } = {}) {
  const prefs = new Map(Object.entries(preferences));
  const timers = { interval: null, startup: null };
  let memoryObserver = null;
  let prepareCalls = 0;
  let discardCalls = 0;
  const messages = [];

  const gBrowser = {
    tabs,
    selectedTab: tabs.find(tab => tab.selected) ?? null,
    splitViewBrowsers: [],
    tabContainer: {
      listeners: new Map(),
      addEventListener(name, callback) { this.listeners.set(name, callback); },
      removeEventListener(name) { this.listeners.delete(name); },
      dispatch(name, target) { this.listeners.get(name)?.({ type: name, target }); },
    },
    async prepareDiscardBrowser(tab) {
      prepareCalls++;
      if (prepare) return prepare(tab);
    },
    discardBrowser(tab, options) {
      discardCalls++;
      if (discard) return discard(tab, options);
      tab.linkedPanel = null;
      return true;
    },
  };

  const menuItemListeners = new Map();
  const menuItem = {
    attributes: new Map(), hidden: false, disabled: false, removed: false,
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    getAttribute(name) { return this.attributes.get(name) ?? null; },
    addEventListener(name, callback) { menuItemListeners.set(name, callback); },
    remove() { this.removed = true; },
    dispatch(name) { menuItemListeners.get(name)?.({ type: name, target: this }); },
  };
  const menuListeners = new Map();
  const tabMenu = {
    listeners: menuListeners,
    item: null,
    addEventListener(name, callback) { menuListeners.set(name, callback); },
    removeEventListener(name) { menuListeners.delete(name); },
    insertBefore(item) { this.item = item; },
    dispatch(name) { menuListeners.get(name)?.({ type: name, target: this }); },
  };
  const window = {
    document: {
      getElementById(id) { return id === "tabContextMenu" ? tabMenu : null; },
      createXULElement() { return menuItem; },
    },
    TabContextMenu: { contextTab: null },
    closed: false,
    webrtcUI: { browserHasStreams: () => false },
    gZenWorkspaces: { activeWorkspace: "space-a" },
    addEventListener() {},
    removeEventListener() {},
  };

  const Services = {
    prefs: {
      getBoolPref(name, fallback) { return prefs.has(name) ? prefs.get(name) : fallback; },
      getIntPref(name, fallback) { return prefs.has(name) ? prefs.get(name) : fallback; },
      getStringPref(name, fallback) { return prefs.has(name) ? prefs.get(name) : fallback; },
      addObserver() {},
      removeObserver() {},
    },
    obs: {
      addObserver(observer, topic) {
        if (topic === "memory-pressure") memoryObserver = observer;
      },
      removeObserver(observer) {
        if (memoryObserver === observer) memoryObserver = null;
      },
    },
  };

  const context = {
    window,
    gBrowser,
    Services,
    console: {
      log(...args) { messages.push(args); },
      warn(...args) { messages.push(args); },
      error(...args) { messages.push(args); },
    },
    setInterval(callback) { timers.interval = callback; return 1; },
    clearInterval() {},
    setTimeout(callback) { timers.startup = callback; return 2; },
    clearTimeout() {},
    Promise,
    WeakMap,
    Date,
    Math,
    Number,
    Array,
    Object,
  };

  vm.runInNewContext(source, context, { filename: "zen-auto-sleep.uc.js" });

  return {
    window,
    gBrowser,
    prefs,
    messages,
    timers,
    get prepareCalls() { return prepareCalls; },
    get discardCalls() { return discardCalls; },
    async tick() { return timers.interval?.(); },
    pressure() { memoryObserver?.(); },
    restore(tab) { gBrowser.tabContainer.dispatch("SSTabRestored", tab); },
    close(tab) { gBrowser.tabContainer.dispatch("TabClose", tab); },
    showTabMenu(tab) { window.TabContextMenu.contextTab = tab; tabMenu.dispatch("popupshowing"); return tabMenu.item; },
    activateTabMenu() { tabMenu.item?.dispatch("command"); },
    tabMenu,
  };
}

function fourTabs(candidateOptions = {}) {
  const tabs = [makeTab(), makeTab(), makeTab(), makeTab(candidateOptions)];
  // Keep three loaded tabs outside the candidate set, so the fourth tab is
  // the only one eligible while the minimum-loaded-tabs default remains 3.
  tabs[0].selected = true;
  tabs[0].pinned = true;
  tabs[1].pinned = true;
  tabs[2].pinned = true;
  return tabs;
}

test("unloads an eligible inactive tab using native non-forced discard", async () => {
  const tabs = fourTabs();
  const env = environment({ tabs });
  await env.tick();
  assert.equal(env.prepareCalls, 1);
  assert.equal(env.discardCalls, 1);
  assert.equal(tabs[3].linkedPanel, null);
});

test("unknown or invalid access timestamps are not treated as old", async () => {
  const tabs = fourTabs({ timestamp: false });
  const env = environment({ tabs });
  await env.tick();
  assert.equal(env.prepareCalls, 0);
  assert.equal(env.discardCalls, 0);
});

test("rechecks inactivity after asynchronous preparation", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({ tabs, prepare: () => gate.promise });
  const pending = env.tick();
  await Promise.resolve();
  tabs[3].lastAccessed = Date.now();
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});

test("rechecks the master switch after asynchronous preparation", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({ tabs, prepare: () => gate.promise });
  const pending = env.tick();
  await Promise.resolve();
  env.prefs.set("mod.zen-auto-sleep.enabled", false);
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});

test("rechecks the loaded-tab floor after asynchronous preparation", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({ tabs, prepare: () => gate.promise });
  const pending = env.tick();
  await Promise.resolve();
  tabs[1].linkedPanel = null;
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});

test("fails closed when current-Space ownership is unknown", async () => {
  const tabs = fourTabs({ workspace: null });
  const env = environment({
    tabs,
    preferences: { "mod.zen-auto-sleep.current_space_only": true },
  });
  await env.tick();
  assert.equal(env.prepareCalls, 0);
});

test("protects PiP, multiselected, and busy tabs", async () => {
  for (const attribute of ["pictureinpicture", "multiselected", "busy"]) {
    const tabs = fourTabs({ attributes: [attribute] });
    const env = environment({ tabs });
    await env.tick();
    assert.equal(env.prepareCalls, 0, attribute);
  }
});

test("protects tabs with active WebRTC streams or peer connections", async () => {
  const tabs = fourTabs();
  const env = environment({ tabs });
  env.window.webrtcUI = { browserHasStreams: () => true };
  await env.tick();
  assert.equal(env.prepareCalls, 0);

  const tabs2 = fourTabs();
  tabs2[3].linkedBrowser.browsingContext.currentWindowGlobal
    .hasActivePeerConnections = () => true;
  const env2 = environment({ tabs: tabs2 });
  await env2.tick();
  assert.equal(env2.prepareCalls, 0);
});

test("coalesces pressure events during a normal pass into one follow-up pass", async () => {
  const gate = deferred();
  const tabs = [makeTab(), makeTab(), makeTab(), makeTab(), makeTab(), makeTab()];
  const env = environment({
    tabs,
    preferences: { "mod.zen-auto-sleep.max_unloads_per_check": 1 },
    prepare: () => env.prepareCalls === 1 ? gate.promise : Promise.resolve(),
  });
  const pending = env.tick();
  await Promise.resolve();
  env.pressure();
  env.pressure();
  env.pressure();
  gate.resolve();
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.discardCalls, 2);
});

test("dry-run logs candidates without preparing or discarding", async () => {
  const tabs = fourTabs();
  const env = environment({
    tabs,
    preferences: { "mod.zen-auto-sleep.dry_run": true, "mod.zen-auto-sleep.debug": true },
  });
  await env.tick();
  assert.equal(env.prepareCalls, 0);
  assert.equal(env.discardCalls, 0);
  assert.ok(env.messages.some(args => args.join(" ").includes("Dry run")));
});

test("backs off after the browser refuses a discard", async () => {
  const tabs = fourTabs();
  const env = environment({ tabs, discard: () => false });
  await env.tick();
  await env.tick();
  assert.equal(env.prepareCalls, 1);
  assert.equal(env.discardCalls, 1);
});

test("shutdown during preparation prevents discard", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({ tabs, prepare: () => gate.promise });
  const pending = env.tick();
  await Promise.resolve();
  env.window.__zenAutoSleep.destroy();
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});


test("uses the fallback access timestamp when the primary value is invalid", async () => {
  const tabs = fourTabs({ timestamp: false });
  tabs[3].lastAccessed = Number.NaN;
  tabs[3]._lastAccessed = Date.now() - 20 * MINUTE;
  const env = environment({ tabs });
  await env.tick();
  assert.equal(env.discardCalls, 1);
});

test("skips negative, infinite, and non-numeric access timestamps", async () => {
  for (const timestamp of [-1, Number.POSITIVE_INFINITY, Number.NaN, "not-a-time"]) {
    const tabs = fourTabs({ timestamp: false });
    tabs[3].lastAccessed = timestamp;
    const env = environment({ tabs });
    await env.tick();
    assert.equal(env.prepareCalls, 0, String(timestamp));
  }
});

test("rechecks a changed inactivity threshold after preparation", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({ tabs, prepare: () => gate.promise });
  const pending = env.tick();
  await Promise.resolve();
  env.prefs.set("mod.zen-auto-sleep.inactivity_minutes", 1440);
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});

test("does not discard a tab closed during preparation", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({ tabs, prepare: () => gate.promise });
  const pending = env.tick();
  await Promise.resolve();
  tabs[3].isConnected = false;
  tabs[3].closing = true;
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});

test("rechecks active-Space ownership after preparation", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({
    tabs,
    preferences: { "mod.zen-auto-sleep.current_space_only": true },
    prepare: () => gate.promise,
  });
  const pending = env.tick();
  await Promise.resolve();
  env.window.gZenWorkspaces.activeWorkspace = "space-b";
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});

test("fails closed if a WebRTC safety check throws", async () => {
  const tabs = fourTabs();
  tabs[3].linkedBrowser.browsingContext.currentWindowGlobal
    .hasActivePeerConnections = () => { throw new Error("unavailable"); };
  const env = environment({ tabs });
  await env.tick();
  assert.equal(env.prepareCalls, 0);
});

test("does not discard when session-state preparation rejects", async () => {
  const tabs = fourTabs();
  const env = environment({
    tabs,
    prepare: async () => { throw new Error("session flush failed"); },
  });
  await env.tick();
  await env.tick();
  assert.equal(env.prepareCalls, 1);
  assert.equal(env.discardCalls, 0);
});

test("honors the configurable memory-pressure grace period", async () => {
  const tabs = fourTabs({ ageMs: 3 * MINUTE });
  const env = environment({
    tabs,
    preferences: { "mod.zen-auto-sleep.memory_pressure_grace_minutes": 5 },
  });
  env.pressure();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.prepareCalls, 0);
  assert.equal(env.discardCalls, 0);
});


test("fails closed when the WebRTC inspection API is unavailable", async () => {
  const tabs = fourTabs();
  const env = environment({ tabs });
  delete env.window.webrtcUI;
  await env.tick();
  assert.equal(env.prepareCalls, 0);
});

test("disables unloading when native discard APIs are unavailable", async () => {
  const tabs = fourTabs();
  const env = environment({ tabs });
  delete env.gBrowser.discardBrowser;
  await env.tick();
  assert.equal(env.prepareCalls, 0);
  assert.equal(env.discardCalls, 0);
  assert.ok(env.messages.some(args => args.join(" ").includes("required browser APIs")));
});


test("bounds discard attempts even when the browser refuses every attempt", async () => {
  const tabs = Array.from({ length: 8 }, () => makeTab());
  const env = environment({
    tabs,
    preferences: { "mod.zen-auto-sleep.max_unloads_per_check": 1 },
    discard: () => false,
  });
  await env.tick();
  assert.equal(env.prepareCalls, 1);
  assert.equal(env.discardCalls, 1);
});


test("respects dry-run enabled while session-state preparation is pending", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({ tabs, prepare: () => gate.promise });
  const pending = env.tick();
  await Promise.resolve();
  env.prefs.set("mod.zen-auto-sleep.dry_run", true);
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});

test("respects memory-pressure being disabled during pressure preparation", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({ tabs, prepare: () => gate.promise });
  env.pressure();
  await Promise.resolve();
  env.prefs.set("mod.zen-auto-sleep.memory_pressure", false);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.discardCalls, 0);
});


test("protects configured hostnames and their subdomains", async () => {
  const tabs = fourTabs();
  tabs[3].linkedBrowser.currentURI.asciiHost = "docs.example.com";
  const env = environment({
    tabs,
    preferences: { "mod.zen-auto-sleep.protected_hosts": "example.com, internal.test" },
  });
  await env.tick();
  assert.equal(env.prepareCalls, 0);
});

test("does not match protected-host suffixes without a DNS label boundary", async () => {
  const tabs = fourTabs();
  tabs[3].linkedBrowser.currentURI.asciiHost = "notexample.com";
  const env = environment({
    tabs,
    preferences: { "mod.zen-auto-sleep.protected_hosts": "example.com" },
  });
  await env.tick();
  assert.equal(env.prepareCalls, 1);
});


test("does not discard a tab selected and then deselected during preparation", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({ tabs, prepare: () => gate.promise });
  const pending = env.tick();
  await Promise.resolve();
  tabs[3].selected = true;
  tabs[3].selected = false;
  tabs[3].lastAccessed = Date.now();
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});

test("rechecks PiP and multiselection after asynchronous preparation", async () => {
  for (const attribute of ["pictureinpicture", "multiselected"]) {
    const gate = deferred();
    const tabs = fourTabs();
    const env = environment({ tabs, prepare: () => gate.promise });
    const pending = env.tick();
    await Promise.resolve();
    tabs[3].setAttribute(attribute, "");
    gate.resolve();
    await pending;
    assert.equal(env.discardCalls, 0, attribute);
  }
});

test("rechecks WebRTC streams after asynchronous preparation", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  let active = false;
  const env = environment({ tabs, prepare: () => gate.promise });
  env.window.webrtcUI.browserHasStreams = () => active;
  const pending = env.tick();
  await Promise.resolve();
  active = true;
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});

test("does not discard a replaced tab after preparation", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({ tabs, prepare: () => gate.promise });
  const pending = env.tick();
  await Promise.resolve();
  tabs[3].isConnected = false;
  const replacement = makeTab();
  tabs.push(replacement);
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});

test("does not discard a tab whose media starts during preparation", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({ tabs, prepare: () => gate.promise });
  const pending = env.tick();
  await Promise.resolve();
  tabs[3].setAttribute("soundplaying", "");
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});

test("destroy removes the memory-pressure observer and prevents future passes", async () => {
  const tabs = fourTabs();
  const env = environment({ tabs });
  env.window.__zenAutoSleep.destroy();
  env.pressure();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.prepareCalls, 0);
  assert.equal(env.discardCalls, 0);
});


test("exposes bounded privacy-safe diagnostic history without page identifiers", async () => {
  const tabs = fourTabs({ timestamp: false });
  const env = environment({
    tabs,
    preferences: { "mod.zen-auto-sleep.debug": true, "mod.zen-auto-sleep.diagnostics": true },
  });
  await env.tick();
  const history = env.window.__zenAutoSleep.getHistory();
  assert.ok(history.some(entry =>
    entry.event === "skipped" &&
    entry.reasonCode === "unknown_last_access" &&
    entry.reason === "last-access timestamp is unavailable"
  ));
  assert.ok(history.length <= 100);
  assert.equal(JSON.stringify(history).includes("example.com"), false);
  assert.equal(JSON.stringify(history).includes("example page title"), false);
  history.push({ event: "tamper" });
  assert.equal(env.window.__zenAutoSleep.getHistory().some(e => e.event === "tamper"), false);
  env.window.__zenAutoSleep.clearHistory();
  assert.equal(env.window.__zenAutoSleep.getHistory().length, 0);
});

test("diagnostic history is capped at 100 entries", async () => {
  const tabs = Array.from({ length: 110 }, () => makeTab({ timestamp: false }));
  const env = environment({ tabs, preferences: { "mod.zen-auto-sleep.diagnostics": true } });
  await env.tick();
  assert.equal(env.window.__zenAutoSleep.getHistory().length, 100);
});


test("diagnostics are opt-in and include preparation lifecycle events", async () => {
  const disabled = environment({ tabs: fourTabs() });
  await disabled.tick();
  assert.equal(disabled.window.__zenAutoSleep.getHistory().length, 0);

  const enabled = environment({
    tabs: fourTabs(),
    preferences: { "mod.zen-auto-sleep.diagnostics": true },
  });
  await enabled.tick();
  const events = enabled.window.__zenAutoSleep.getHistory().map(item => item.event);
  assert.ok(events.includes("preparation-started"));
  assert.ok(events.includes("unloaded"));
});

test("memory-pressure policy applies conservative, balanced, and aggressive grace", async () => {
  for (const [policy, age, expected] of [
    ["conservative", 3, 0],
    ["balanced", 3, 1],
    ["aggressive", 1.5, 1],
  ]) {
    const env = environment({
      tabs: fourTabs({ ageMs: age * MINUTE }),
      preferences: {
        "mod.zen-auto-sleep.memory_pressure_policy": policy,
        "mod.zen-auto-sleep.memory_pressure_grace_minutes": 2,
      },
    });
    env.pressure();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.discardCalls, expected, policy);
  }
});

test("compatibility report exposes missing native browser APIs", async () => {
  const env = environment({ tabs: fourTabs() });
  assert.deepEqual(
    JSON.parse(JSON.stringify(env.window.__zenAutoSleep.getCompatibility())),
    { supported: true, missing: [], browserVersion: "unknown", platformVersion: "unknown", safetyInspection: { webrtcStreams: true, peerConnections: true } },
  );
  delete env.gBrowser.discardBrowser;
  assert.deepEqual(
    JSON.parse(JSON.stringify(env.window.__zenAutoSleep.getCompatibility())),
    { supported: false, missing: ["gBrowser.discardBrowser"], browserVersion: "unknown", platformVersion: "unknown", safetyInspection: { webrtcStreams: true, peerConnections: true } },
  );
});


test("per-tab Keep Loaded protection blocks automatic unloading until cleared", async () => {
  const tabs = fourTabs();
  const env = environment({ tabs });
  env.window.__zenAutoSleep.setKeepLoaded(tabs[3], true);
  await env.tick();
  assert.equal(env.prepareCalls, 0);
  assert.equal(env.window.__zenAutoSleep.isKeepLoaded(tabs[3]), true);

  env.window.__zenAutoSleep.setKeepLoaded(tabs[3], false);
  await env.tick();
  assert.equal(env.discardCalls, 1);
});

test("recent document load during preparation starts a cooldown", async () => {
  const gate = deferred();
  const tabs = fourTabs();
  const env = environment({ tabs, prepare: () => gate.promise });
  const pending = env.tick();
  await Promise.resolve();
  tabs[3].linkedBrowser.dispatch("load");
  gate.resolve();
  await pending;
  assert.equal(env.discardCalls, 0);
});

test("session-restored tabs receive a cooldown", async () => {
  const tabs = fourTabs();
  const env = environment({ tabs });
  env.restore(tabs[3]);
  await env.tick();
  assert.equal(env.prepareCalls, 0);
});


test("protected hostname policy re-evaluates after tab navigation", async () => {
  const tabs = fourTabs();
  tabs[3].linkedBrowser.currentURI.asciiHost = "docs.example.com";
  const env = environment({
    tabs,
    preferences: { "mod.zen-auto-sleep.protected_hosts": "example.com" },
  });
  await env.tick();
  assert.equal(env.prepareCalls, 0);

  tabs[3].linkedBrowser.currentURI.asciiHost = "unprotected.test";
  await env.tick();
  assert.equal(env.discardCalls, 1);
});

test("malformed protected-host entries do not broaden matching", async () => {
  const tabs = fourTabs();
  tabs[3].linkedBrowser.currentURI.asciiHost = "example.com.evil.test";
  const env = environment({
    tabs,
    preferences: { "mod.zen-auto-sleep.protected_hosts": "https://example.com/path,*.example.com:443" },
  });
  await env.tick();
  assert.equal(env.prepareCalls, 1);
});


test("tab context menu toggles Keep Loaded for the tab under the pointer", async () => {
  const tabs = fourTabs();
  const env = environment({ tabs });
  const item = env.showTabMenu(tabs[3]);
  assert.equal(item.getAttribute("label"), "Keep Loaded");
  assert.equal(item.disabled, false);

  env.activateTabMenu();
  assert.equal(env.window.__zenAutoSleep.isKeepLoaded(tabs[3]), true);
  env.showTabMenu(tabs[3]);
  assert.equal(item.getAttribute("label"), "Allow Auto Sleep");

  env.activateTabMenu();
  assert.equal(env.window.__zenAutoSleep.isKeepLoaded(tabs[3]), false);
});

test("destroy removes the tab menu item and popup listener", async () => {
  const env = environment({ tabs: fourTabs() });
  const item = env.tabMenu.item;
  assert.ok(item);
  env.window.__zenAutoSleep.destroy();
  assert.equal(item.removed, true);
  assert.equal(env.tabMenu.listeners.has("popupshowing"), false);
});


test("compatibility report surfaces missing activity-inspection safeguards", async () => {
  const env = environment({ tabs: fourTabs() });
  delete env.window.webrtcUI;
  const report = JSON.parse(JSON.stringify(env.window.__zenAutoSleep.getCompatibility()));
  assert.equal(report.supported, true);
  assert.equal(report.safetyInspection.webrtcStreams, false);
  assert.equal(report.safetyInspection.peerConnections, true);
});


test("browser replacement retires detached lifecycle listeners and close cleans the replacement", async () => {
  const tabs = fourTabs();
  const env = environment({ tabs });
  await env.tick();

  const tab = tabs[3];
  const oldBrowser = tab.linkedBrowser;
  assert.equal(oldBrowser.listenerCount, 2);

  const replacement = makeTab().linkedBrowser;
  tab.linkedBrowser = replacement;
  await env.tick();

  assert.equal(oldBrowser.listenerCount, 0);
  assert.equal(replacement.listenerCount, 2);

  env.close(tab);
  assert.equal(replacement.listenerCount, 0);
  env.window.__zenAutoSleep.destroy();
});

test("lifecycle listeners are removed when tabs close", async () => {
  const tabs = Array.from({ length: 120 }, () => makeTab());
  tabs[0].selected = true;
  const env = environment({ tabs });
  await env.tick();
  const closed = tabs[50];
  assert.equal(closed.linkedBrowser.listenerCount, 2);
  env.close(closed);
  assert.equal(closed.linkedBrowser.listenerCount, 0);
  env.window.__zenAutoSleep.destroy();
  assert.equal(tabs[51].linkedBrowser.listenerCount, 0);
});

test("large tab sets are scanned and unload within the configured cap", async () => {
  const tabs = Array.from({ length: 1000 }, () => makeTab());
  tabs[0].selected = true;
  const env = environment({
    tabs,
    preferences: {
      "mod.zen-auto-sleep.minimum_loaded_tabs": 3,
      "mod.zen-auto-sleep.max_unloads_per_check": 2,
    },
  });
  await env.tick();
  assert.equal(env.discardCalls, 2);
  assert.equal(env.prepareCalls, 2);
  assert.equal(tabs.filter(tab => tab.linkedPanel).length, 998);
});


test("candidate ordering snapshots access timestamps instead of rereading them in the sort comparator", async () => {
  let timestampReads = 0;
  const tabs = Array.from({ length: 20 }, (_, index) => {
    const tab = makeTab();
    Object.defineProperty(tab, "lastAccessed", {
      configurable: true,
      get() {
        timestampReads++;
        return Date.now() - (index + 1) * MINUTE;
      },
    });
    return tab;
  });
  tabs[0].selected = true;
  tabs[1].pinned = true;
  tabs[2].pinned = true;
  const env = environment({
    tabs,
    preferences: {
      "mod.zen-auto-sleep.minimum_loaded_tabs": 3,
      "mod.zen-auto-sleep.max_unloads_per_check": 2,
    },
  });

  await env.tick();

  // 17 eligible candidates are read once for filtering and once for the
  // ordering snapshot; the two attempted candidates are revalidated twice.
  assert.equal(timestampReads, 17 + 17 + 4);
  assert.equal(env.discardCalls, 2);
  env.window.__zenAutoSleep.destroy();
});

test("performance smoke benchmark scales to 5000 tabs", async () => {
  const results = [];
  for (const size of [100, 1000, 5000]) {
    const tabs = Array.from({ length: size }, () => makeTab());
    tabs[0].selected = true;
    const env = environment({
      tabs,
      preferences: {
        "mod.zen-auto-sleep.minimum_loaded_tabs": 3,
        "mod.zen-auto-sleep.max_unloads_per_check": 2,
      },
    });
    const started = performance.now();
    await env.tick();
    const elapsed = performance.now() - started;
    assert.equal(env.discardCalls, 2);
    results.push({ tabs: size, elapsedMs: Number(elapsed.toFixed(2)) });
    env.window.__zenAutoSleep.destroy();
  }
  console.log("Synthetic scan benchmark:", JSON.stringify(results));
});


test("protected-host cache refreshes when the setting changes", async () => {
  const tabs = fourTabs();
  tabs[3].linkedBrowser.currentURI.asciiHost = "safe.example";
  const env = environment({ tabs, preferences: { "mod.zen-auto-sleep.protected_hosts": "safe.example" } });
  await env.tick();
  assert.equal(env.prepareCalls, 0);

  env.prefs.set("mod.zen-auto-sleep.protected_hosts", "other.example");
  await env.tick();
  assert.equal(env.prepareCalls, 1);
});
