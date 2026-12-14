const NORMAL_WINDOWS = { windowTypes: ["normal"] };

function getHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// Keep the existing domain grouping heuristic, including common suffixes such as co.uk.
function getBaseDomain(hostname) {
  const parts = hostname.split(".");
  if (parts.length <= 2 || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname)) return hostname;
  const [suffix, secondLevel] = parts.slice(-2).reverse();
  return parts.slice(suffix.length === 2 && secondLevel.length <= 3 ? -3 : -2).join(".");
}

async function getSelectedTabs(anchor) {
  const highlighted = await browser.tabs.query({ windowId: anchor.windowId, highlighted: true });
  return highlighted.some(tab => tab.id === anchor.id) ? highlighted : [anchor];
}

async function discardTabs(tabs, anchor, allowFocusChange) {
  const candidates = tabs.filter(tab => !tab.discarded);
  if (!candidates.length) return;
  if (allowFocusChange && candidates.some(tab => tab.active)) {
    const ids = new Set(candidates.map(tab => tab.id));
    const windowTabs = await browser.tabs.query({ windowId: anchor.windowId });
    const active = windowTabs.find(tab => tab.active);
    const available = windowTabs.filter(tab => !tab.discarded && !ids.has(tab.id));
    const fallback = available.find(tab => tab.index > active?.index) ?? available.at(-1);
    if (fallback) {
      await browser.tabs.update(fallback.id, { active: true });
    } else {
      await browser.tabs.create({ windowId: anchor.windowId, active: true });
    }
  }

  for (const candidate of candidates) {
    try {
      // Firefox returns fresh active state after the focus change. A stale snapshot
      // would skip the tab that just lost focus.
      const tab = await browser.tabs.get(candidate.id);
      if (tab.windowId === anchor.windowId && !tab.active && !tab.discarded) {
        await browser.tabs.discard(tab.id);
      }
    } catch (error) {
      console.warn("Could not suspend tab", candidate.id, error);
    }
  }
}

async function suspend(action, anchor, settings) {
  let tabs;
  if (action === "suspend-current") {
    tabs = await getSelectedTabs(anchor);
  } else {
    const windowTabs = await browser.tabs.query({ windowId: anchor.windowId });
    tabs = windowTabs.filter(tab => action === "suspend-left" ? tab.index < anchor.index : tab.id !== anchor.id);
  }

  tabs = tabs.filter(tab => !(settings.ignorePinnedSuspend && tab.pinned));
  if (action === "suspend-left" && tabs.some(tab => tab.active && !tab.discarded)) {
    // The clicked tab is the natural focus target for this action.
    await browser.tabs.update(anchor.id, { active: true });
  }
  await discardTabs(tabs, anchor, action === "suspend-current");
}

async function listWindows() {
  const [windows, loadedTabs] = await Promise.all([
    browser.windows.getAll({ windowTypes: ["normal", "popup"] }),
    browser.tabs.query({ discarded: false })
  ]);
  const tabsByWindow = new Map();
  for (const tab of loadedTabs) {
    if (!tabsByWindow.has(tab.windowId)) tabsByWindow.set(tab.windowId, []);
    tabsByWindow.get(tab.windowId).push(tab);
  }
  return windows.sort((a, b) => a.id - b.id).flatMap(window => {
    const tabs = tabsByWindow.get(window.id);
    return tabs ? [{
      id: window.id,
      focused: window.focused,
      tabs: tabs.sort((a, b) => a.index - b.index).map(tab => ({
        title: tabTitle(tab),
        active: tab.active
      }))
    }] : [];
  });
}

function tabTitle(tab) {
  return tab?.title?.trim() || tab?.url || "New tab";
}

async function reportMove(settings, moved, skipped, reasons = []) {
  if (!settings.showMoveFeedback) return;
  try {
    await browser.notifications.create({
      type: "basic",
      iconUrl: browser.runtime.getURL("icons/tab-mover-48.png"),
      title: "Native Tab Suspender & Mover",
      message: [`${moved} moved, ${skipped} skipped.`, ...reasons].join(" ")
    });
  } catch (error) {
    console.warn("Could not display move feedback", error);
  }
}

async function moveBatch(tabs, destination) {
  if (!tabs.length) return [];
  try {
    return await browser.tabs.move(tabs.map(tab => tab.id), destination);
  } catch (error) {
    // Firefox can reject after moving part of a batch. Check each tab before retrying.
    console.warn("Batch tab move failed", error);
    const moved = [];
    for (const original of tabs) {
      try {
        let tab = await browser.tabs.get(original.id);
        if (tab.windowId === original.windowId) {
          [tab] = await browser.tabs.move(original.id, destination);
        }
        if (tab?.windowId === destination.windowId) moved.push(tab);
      } catch (tabError) {
        console.warn("Could not move tab", original.id, tabError);
      }
    }
    return moved;
  }
}

async function moveTabs(tabs, targetId, settings) {
  const candidates = tabs.filter(tab => tab.windowId !== targetId);
  const pinned = candidates.filter(tab => tab.pinned);
  const unpinned = candidates.filter(tab => !tab.pinned);
  const movablePinned = settings.ignorePinnedMove ? [] : pinned;
  const eligible = [...movablePinned, ...unpinned];
  const alreadyThere = tabs.length - candidates.length;
  // Firefox ignores moves that place pinned tabs outside the pinned section.
  const movedPinned = await moveBatch(movablePinned, { windowId: targetId, index: 0 });
  const movedUnpinned = await moveBatch(unpinned, { windowId: targetId, index: -1 });
  const moved = new Map([...movedPinned, ...movedUnpinned].map(tab => [tab.id, tab]));

  let unloadSkipped = 0;
  for (const original of eligible) {
    const tab = moved.get(original.id);
    if (!tab || tab.discarded || !(original.discarded || settings.unloadAfterMove)) continue;
    try {
      const current = await browser.tabs.get(tab.id);
      if (current.windowId !== targetId || current.active) {
        unloadSkipped++;
      } else if (!current.discarded) {
        await browser.tabs.discard(tab.id);
        if (!(await browser.tabs.get(tab.id)).discarded) unloadSkipped++;
      }
    } catch {
      unloadSkipped++;
    }
  }

  if (moved.size && settings.focusTargetWindowOnMove) {
    try {
      await browser.windows.update(targetId, { focused: true });
    } catch (error) {
      console.warn("Could not focus destination window", error);
    }
  }

  const reasons = [];
  if (settings.ignorePinnedMove && pinned.length) reasons.push(`${pinned.length} pinned.`);
  if (alreadyThere) reasons.push(`${alreadyThere} already in destination.`);
  if (eligible.length > moved.size) reasons.push("Firefox could not move some tabs.");
  if (unloadSkipped) reasons.push(`Unload skipped for ${unloadSkipped} moved tabs.`);
  await reportMove(settings, moved.size, tabs.length - moved.size, reasons);
  return moved;
}

async function moveToNewWindow(anchor, tabs, settings) {
  const eligible = tabs.filter(tab => !(settings.ignorePinnedMove && tab.pinned));
  if (!eligible.length) {
    await reportMove(settings, 0, tabs.length, tabs.length ? ["Pinned tabs were skipped."] : []);
    return;
  }
  const previous = settings.focusTargetWindowOnMove ? null : await browser.windows.getLastFocused();
  const created = await browser.windows.create({
    url: "about:blank",
    incognito: anchor.incognito ?? false,
    focused: settings.focusTargetWindowOnMove
  });
  try {
    const placeholder = created.tabs?.[0];
    const moved = await moveTabs(tabs, created.id, settings);
    if (!placeholder) return;

    // Keep a blank tab active when opening a moved tab would undo unloading.
    const loaded = !settings.unloadAfterMove && eligible.find(tab => !tab.discarded && moved.has(tab.id));
    const destinationTabs = await browser.tabs.query({ windowId: created.id });
    const blank = destinationTabs.find(tab => tab.id === placeholder.id && tab.url === "about:blank");
    if (loaded && blank?.active && destinationTabs.some(tab => tab.id === loaded.id)) {
      await browser.tabs.update(loaded.id, { active: true });
      await browser.tabs.remove(placeholder.id);
    } else if (!moved.size && blank && destinationTabs.length === 1) {
      await browser.windows.remove(created.id);
    }
  } finally {
    // Firefox can focus a newly created window even when focused is false.
    if (previous) {
      const current = await browser.windows.getLastFocused();
      if (current.id === created.id) {
        try {
          await browser.windows.update(previous.id, { focused: true });
        } catch {
          // The source window may have closed when its last tab moved.
        }
      }
    }
  }
}

async function moveAdjacent(anchor, direction, wholeWindow, settings) {
  const [windows, tabs] = await Promise.all([
    browser.windows.getAll(NORMAL_WINDOWS),
    wholeWindow ? browser.tabs.query({ windowId: anchor.windowId }) : getSelectedTabs(anchor)
  ]);
  const compatible = windows.filter(window => window.incognito === anchor.incognito).sort((a, b) => a.id - b.id);
  const index = compatible.findIndex(window => window.id === anchor.windowId);
  const target = index < 0 ? undefined : compatible[index + direction];
  if (target) return moveTabs(tabs, target.id, settings);
  if (index >= 0 && direction > 0) return moveToNewWindow(anchor, tabs, settings);
  await reportMove(settings, 0, tabs.length, ["No previous window."]);
}

async function moveToWindow(anchor, scope, targetId, settings) {
  if (scope === "selected") {
    await moveTabs(await getSelectedTabs(anchor), targetId, settings);
    return;
  }
  const hostname = getHostname(anchor.url);
  if (!hostname) return;
  const group = scope.startsWith("domain") ? getBaseDomain : value => value;
  const key = group(hostname);
  const query = scope.endsWith("local") ? { windowId: anchor.windowId } : {};
  const tabs = await browser.tabs.query(query);
  await moveTabs(tabs.filter(tab => tab.incognito === anchor.incognito && group(getHostname(tab.url)) === key),
    targetId, settings);
}

const UNLOAD_MENUS = [
  ["suspend-current", "Unload Tab"],
  ["suspend-left", "Unload Tabs to the Left"],
  ["suspend-others", "Unload Other Tabs"]
];

const ADJACENT_MENUS = [
  ["move-prev", "Move Tab to Previous Window"],
  ["move-next", "Move Tab to Next Window"]
];

const WINDOW_MENUS = [
  ["move-window-prev", "Move All Tabs to Previous Window"],
  ["move-window-next", "Move All Tabs to Next Window"]
];

const DOMAIN_MENUS = [
  ["domain-local", "Domain Tabs in This Window"],
  ["host-local", "Subdomain Tabs in This Window"],
  ["domain-global", "Domain Tabs in All Windows"],
  ["host-global", "Subdomain Tabs in All Windows"]
];

const textOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const compareTitle = (a, b) => textOrder.compare(tabTitle(a), tabTitle(b));
const compareUrl = (a, b) => textOrder.compare(a.url || "", b.url || "");
const compareDomain = (a, b) => textOrder.compare(getBaseDomain(getHostname(a.url)), getBaseDomain(getHostname(b.url)));
const compareRecent = (a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0);
const reverse = compare => (a, b) => compare(b, a);

const SORT_OPTIONS = [
  ["title-asc", "Title (A–Z)", compareTitle],
  ["title-desc", "Title (Z–A)", reverse(compareTitle)],
  ["url-asc", "URL (A–Z)", compareUrl],
  ["url-desc", "URL (Z–A)", reverse(compareUrl)],
  ["domain-asc", "Domain (A–Z)", compareDomain],
  ["domain-desc", "Domain (Z–A)", reverse(compareDomain)],
  ["recent", "Most Recently Used", compareRecent],
  ["least-recent", "Least Recently Used", reverse(compareRecent)],
  ["loaded", "Loaded First", (a, b) => Number(a.discarded) - Number(b.discarded)],
  ["unloaded", "Unloaded First", (a, b) => Number(b.discarded) - Number(a.discarded)],
  ["reverse", "Reverse Current Order", (a, b) => b.index - a.index]
];

async function applyTabOrder(tabs, selected, compare) {
  const movable = tabs.filter(tab => selected.has(tab.id));
  movable.sort(compare);
  if (movable.length < 2) return;

  const firstIndex = tabs[0].index;
  let next = 0;
  const desired = tabs.map(tab => selected.has(tab.id) ? movable[next++] : tab);
  const positions = new Map(desired.map((tab, index) => [tab.id, index]));
  // Only move selected tabs. When the next expected tab is unselected, move
  // the selected tab in front of it out of the way, keeping that slot fixed.
  for (let index = 0; index < desired.length; index++) {
    while (tabs[index].id !== desired[index].id) {
      const expected = desired[index];
      const from = selected.has(expected.id) ? tabs.findIndex(tab => tab.id === expected.id) : index;
      const to = positions.get(tabs[from].id);
      const destination = firstIndex + to;
      const [moved] = await browser.tabs.move(tabs[from].id, { index: destination });
      if (moved?.index !== destination || moved.windowId !== tabs[from].windowId) return false;

      const [tab] = tabs.splice(from, 1);
      tabs.splice(to, 0, tab);
    }
  }
  return true;
}

const sortingWindows = new Set();

async function sortTabs(anchor, compare) {
  if (sortingWindows.has(anchor.windowId)) return;
  sortingWindows.add(anchor.windowId);
  try {
    await sortWindowTabs(anchor, compare);
  } finally {
    sortingWindows.delete(anchor.windowId);
  }
}

async function sortWindowTabs(anchor, compare) {
  const tabs = (await browser.tabs.query({ windowId: anchor.windowId })).sort((a, b) => a.index - b.index);
  const selected = tabs.filter(tab => tab.highlighted);
  if (selected.length > 1 && !selected.some(tab => tab.id === anchor.id)) {
    // A right-click outside an existing multiselection must not sort unrelated tabs.
    return;
  }
  const ids = new Set((selected.length > 1 ? selected : tabs).map(tab => tab.id));
  let start = 0;
  while (start < tabs.length) {
    const first = tabs[start];
    if (first.splitViewId >= 0) {
      start++;
      continue;
    }
    // Sort within contiguous sections to retain pinning, groups, and split views.
    let end = start + 1;
    while (end < tabs.length && tabs[end].pinned === first.pinned && tabs[end].groupId === first.groupId &&
        !(tabs[end].splitViewId >= 0)) end++;
    if (await applyTabOrder(tabs.slice(start, end), ids, compare) === false) return;
    start = end;
  }
}

const DYNAMIC_MENU_KEY = "destinationMenus";
const TAB_CONTEXT = ["tab"];
const PAGE_CONTEXTS = ["page", "link", "image", "video", "audio", "selection", "editable", "frame"];
let menuQueue = Promise.resolve();
let shownMenu = 0;

function queueMenuUpdate(update) {
  menuQueue = menuQueue.then(update).catch(error => console.warn("Could not update context menus", error));
}

function createMenu(properties) {
  return new Promise((resolve, reject) => {
    browser.menus.create(properties, () => {
      const error = browser.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}

function menuItems(entries, contexts) {
  return entries.map(([id, title]) => ({ id, title, contexts }));
}

async function buildMenus() {
  const { enablePageContextMenu, showSortMenu } = await browser.storage.local.get(DEFAULT_SETTINGS);
  const contexts = enablePageContextMenu ? [...TAB_CONTEXT, ...PAGE_CONTEXTS] : TAB_CONTEXT;
  await browser.menus.removeAll();
  await browser.storage.session.remove(DYNAMIC_MENU_KEY);

  const items = [
    ...(enablePageContextMenu ? [
      ...menuItems(UNLOAD_MENUS, PAGE_CONTEXTS),
      { id: "after-unload", type: "separator", contexts: PAGE_CONTEXTS }
    ] : []),
    ...menuItems([...ADJACENT_MENUS, ["selected", "Move Tab to Window"]], contexts),
    { id: "before-window", type: "separator", contexts },
    ...menuItems(WINDOW_MENUS, contexts),
    { id: "before-domain", type: "separator", contexts, visible: false },
    ...menuItems(DOMAIN_MENUS, contexts).map(item => ({ ...item, visible: false })),
    ...(showSortMenu ? [
      { id: "before-sort", type: "separator", contexts },
      { id: "sort-tabs", title: "Sort Tabs", contexts },
      ...menuItems(SORT_OPTIONS.map(([id, title]) => [`sort:${id}`, title]), contexts)
        .map(item => ({ ...item, parentId: "sort-tabs" }))
    ] : [])
  ];
  await Promise.all(items.map(createMenu));
}

function refreshStaticMenus() {
  ++shownMenu;
  queueMenuUpdate(buildMenus);
}

browser.runtime.onInstalled.addListener(refreshStaticMenus);
browser.runtime.onStartup.addListener(refreshStaticMenus);
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.enablePageContextMenu || changes.showSortMenu)) refreshStaticMenus();
});

function tabCount(count) {
  return count === 1 ? "Tab" : `${count} Tabs`;
}

function countDomainTabs(tabs, hostname, domain, anchor, settings) {
  const counts = { "domain-local": 0, "host-local": 0, "domain-global": 0, "host-global": 0 };
  if (!hostname) return counts;
  for (const tab of tabs) {
    if (tab.incognito !== anchor.incognito || (settings.ignorePinnedMove && tab.pinned)) continue;
    const host = getHostname(tab.url);
    const local = tab.windowId === anchor.windowId;
    if (getBaseDomain(host) === domain) {
      counts["domain-global"]++;
      if (local) counts["domain-local"]++;
    }
    if (host === hostname) {
      counts["host-global"]++;
      if (local) counts["host-local"]++;
    }
  }
  return counts;
}

async function updateDestinations(items, stored, contexts) {
  const current = Object.fromEntries(items.map(({ id, title, visible }) => [id, { title, visible }]));
  const next = { ...stored };
  let changed = false;
  const removals = Object.keys(stored).filter(id => !Object.hasOwn(current, id)).map(async id => {
    try {
      await browser.menus.remove(id);
      delete next[id];
      changed = true;
    } catch (error) {
      console.warn("Could not remove menu destination", error);
    }
  });
  const updates = items.map(async ({ id, parentId, title, visible }) => {
    try {
      const previous = stored[id];
      if (!previous) await createMenu({ id, parentId, title, visible, contexts });
      else if (previous.title !== title || previous.visible !== visible) {
        await browser.menus.update(id, { title, visible });
      } else {
        return;
      }
      next[id] = current[id];
      changed = true;
    } catch (error) {
      console.warn("Could not update menu destination", error);
    }
  });
  await Promise.all([...removals, ...updates]);
  if (changed) await browser.storage.session.set({ [DYNAMIC_MENU_KEY]: next });
}

async function updateShownMenu(info, anchor, generation) {
  if (generation !== shownMenu) return;
  const hostname = getHostname(anchor.url);
  const domain = getBaseDomain(hostname);
  const [windows, tabs, stored, settings] = await Promise.all([
    browser.windows.getAll(NORMAL_WINDOWS),
    browser.tabs.query(hostname ? { windowType: "normal" } : { windowId: anchor.windowId }),
    browser.storage.session.get({ [DYNAMIC_MENU_KEY]: {} }),
    browser.storage.local.get(DEFAULT_SETTINGS)
  ]);
  if (generation !== shownMenu) return;
  const compatible = windows.filter(window => window.incognito === anchor.incognito).sort((a, b) => a.id - b.id);
  const source = compatible.findIndex(window => window.id === anchor.windowId);

  const currentTabs = tabs.filter(tab => tab.windowId === anchor.windowId);
  const highlighted = currentTabs.filter(tab => tab.highlighted);
  const withinSelection = highlighted.some(tab => tab.id === anchor.id);
  const selected = withinSelection ? highlighted : [anchor];
  const movable = tab => !settings.ignorePinnedMove || !tab.pinned;
  const count = selected.filter(movable).length;
  const allCount = currentTabs.filter(movable).length;
  const allTabs = allCount > 1 ? `All ${allCount} Tabs` : "All Tabs";
  const unloadable = tab => !tab.discarded && (!settings.ignorePinnedSuspend || !tab.pinned);
  const counts = countDomainTabs(tabs, hostname, domain, anchor, settings);
  const next = source === compatible.length - 1 ? "New Window" : "Next Window";

  const updates = [
    ["move-prev", { title: `Move ${tabCount(count)} to Previous Window`, enabled: count > 0 && source > 0 }],
    ["move-next", { title: `Move ${tabCount(count)} to ${next}`, enabled: count > 0 && source >= 0 }],
    ["move-window-prev", { title: `Move ${allTabs} to Previous Window`, enabled: allCount > 0 && source > 0 }],
    ["move-window-next", { title: `Move ${allTabs} to ${next}`, enabled: allCount > 0 && source >= 0 }],
    ["selected", { title: `Move ${tabCount(count)} to Window`, enabled: count > 0 && compatible.length > 1 }],
    ["before-domain", { visible: Boolean(hostname) }]
  ];
  if (settings.showSortMenu) {
    updates.push(["sort-tabs", {
      title: highlighted.length > 1 ? `Sort ${highlighted.length} Selected Tabs` : `Sort ${tabCount(currentTabs.length)}`,
      enabled: highlighted.length > 1 ? withinSelection : currentTabs.length > 1
    }]);
  }
  if (settings.enablePageContextMenu && !info.contexts.includes("tab")) {
    const unloadCount = selected.filter(unloadable).length;
    const left = currentTabs.filter(tab => tab.index < anchor.index && unloadable(tab)).length;
    const others = currentTabs.filter(tab => tab.id !== anchor.id && unloadable(tab)).length;
    updates.push(
      ["suspend-current", { title: `Unload ${tabCount(unloadCount)}`, enabled: unloadCount > 0 }],
      ["suspend-left", { title: `Unload ${tabCount(left)} to the Left`, enabled: left > 0 }],
      ["suspend-others", { title: `Unload Other Tabs (${others})`, enabled: others > 0 }]
    );
  }

  const destinations = ["selected"];
  for (const [id] of DOMAIN_MENUS) {
    const hostOnly = id.startsWith("host");
    const global = id.endsWith("global");
    const visible = Boolean(hostname && (!hostOnly || hostname !== domain));
    const label = hostOnly ? hostname : domain;
    const scope = global ? "All Windows" : "This Window";
    updates.push([id, {
      title: `Move ${tabCount(counts[id])} from ${label} (${scope})`,
      visible,
      enabled: counts[id] > 0 && compatible.length > 1
    }]);
    if (visible) destinations.push(id);
  }

  // The unfiltered query already contains active titles. For internal pages,
  // query only active tabs in the other windows instead of scanning every tab.
  const activeTabs = hostname ? tabs.filter(tab => tab.active) : await browser.tabs.query({ active: true });
  if (generation !== shownMenu) return;
  const titles = new Map(activeTabs.map(tab => [tab.windowId, tabTitle(tab)]));
  const contexts = settings.enablePageContextMenu ? [...TAB_CONTEXT, ...PAGE_CONTEXTS] : TAB_CONTEXT;
  const items = destinations.flatMap(parentId => compatible.map(window => ({
    id: `destination:${parentId}:${window.id}`,
    parentId,
    title: (titles.get(window.id) || "New tab").slice(0, 100).replaceAll("&", "&&").replaceAll("%s", "% s"),
    visible: window.id !== anchor.windowId || parentId.endsWith("global")
  })));
  await Promise.all([
    updateDestinations(items, stored[DYNAMIC_MENU_KEY], contexts),
    Promise.all(updates.map(([id, properties]) => browser.menus.update(id, properties)))
  ]);
  if (generation === shownMenu) await browser.menus.refresh();
}

browser.menus.onShown.addListener((info, anchor) => {
  if (!anchor || !info.menuIds.includes("selected")) return;
  const generation = ++shownMenu;
  queueMenuUpdate(() => updateShownMenu(info, anchor, generation));
});

browser.menus.onHidden.addListener(() => ++shownMenu);

async function runAction(action, anchor) {
  if (!anchor) return;
  const settings = await browser.storage.local.get(DEFAULT_SETTINGS);
  if (UNLOAD_MENUS.some(([id]) => id === action)) return suspend(action, anchor, settings);
  if (ADJACENT_MENUS.some(([id]) => id === action) || WINDOW_MENUS.some(([id]) => id === action)) {
    return moveAdjacent(anchor, action.endsWith("prev") ? -1 : 1, action.startsWith("move-window-"), settings);
  }
  if (action.startsWith("destination:")) {
    const [, scope, target] = action.split(":");
    if (scope === "selected" || DOMAIN_MENUS.some(([id]) => id === scope)) {
      return moveToWindow(anchor, scope, Number(target), settings);
    }
  }
  if (settings.showSortMenu && action.startsWith("sort:")) {
    const option = SORT_OPTIONS.find(([id]) => action === `sort:${id}`);
    if (option) return sortTabs(anchor, option[2]);
  }
}

function logActionError(error) {
  console.error("Tab action failed", error);
}

browser.menus.onClicked.addListener((info, tab) => {
  runAction(String(info.menuItemId), tab).catch(logActionError);
});

const SHORTCUT_ACTIONS = {
  "suspend-current-tab": "suspend-current",
  "suspend-other-tabs": "suspend-others",
  "move-tabs-prev-window": "move-prev",
  "move-tabs-next-window": "move-next"
};

browser.commands.onCommand.addListener(async (command, tab) => {
  const action = SHORTCUT_ACTIONS[command];
  if (!action) return;
  try {
    const [anchor] = tab ? [tab] : await browser.tabs.query({ active: true, lastFocusedWindow: true });
    await runAction(action, anchor);
  } catch (error) {
    logActionError(error);
  }
});

browser.runtime.onMessage.addListener((message, sender) => {
  if (sender.url !== browser.runtime.getURL("options.html")) return undefined;
  if (message.action === "list-windows") return listWindows();
  if (message.action === "focus-window") return browser.windows.update(message.windowId, { focused: true });
  return undefined;
});
