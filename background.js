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

async function reportMove(settings, message) {
  if (!settings.showMoveFeedback) return;
  try {
    await browser.notifications.create({
      type: "basic",
      iconUrl: browser.runtime.getURL("icons/tab-mover-48.png"),
      title: browser.runtime.getManifest().name,
      message
    });
  } catch (error) {
    console.warn("Could not display move feedback", error);
  }
}

async function moveBatch(tabs, destination) {
  if (!tabs.length) return [];
  try {
    const result = await browser.tabs.move(tabs.map(tab => tab.id), destination);
    return Array.isArray(result) ? result : [result];
  } catch (error) {
    // Firefox can reject after moving part of a batch. Check each tab before retrying.
    console.warn("Batch tab move failed", error);
    const moved = [];
    for (const original of tabs) {
      try {
        let tab = await browser.tabs.get(original.id);
        if (tab.windowId === original.windowId) {
          const result = await browser.tabs.move(original.id, destination);
          tab = Array.isArray(result) ? result[0] : result;
        }
        if (tab?.windowId === destination.windowId) moved.push(tab);
      } catch (tabError) {
        console.warn("Could not move tab", original.id, tabError);
      }
    }
    return moved;
  }
}

async function preserveUnloaded(originals, moved, targetId, unloadAfterMove) {
  let skipped = 0;
  for (const original of originals) {
    const tab = moved.get(original.id);
    if (!tab || tab.discarded || !(original.discarded || unloadAfterMove)) continue;
    try {
      const current = await browser.tabs.get(tab.id);
      if (current.windowId !== targetId || current.active) {
        skipped++;
      } else if (!current.discarded) {
        await browser.tabs.discard(tab.id);
        if (!(await browser.tabs.get(tab.id)).discarded) skipped++;
      }
    } catch {
      skipped++;
    }
  }
  return skipped;
}

async function moveTabs(tabs, targetId, settings) {
  // Moving the last tab can close its source and make its Firefox session value
  // inaccessible by window ID. Capture the nickname before moving any tabs.
  const sourceWindows = [...new Set(tabs.map(tab => tab.windowId))].map(id => ({ id }));
  const nicknames = await getWindowNicknames(sourceWindows).catch(() => new Map());
  const pinned = tabs.filter(tab => tab.pinned);
  const unpinned = tabs.filter(tab => !tab.pinned);
  // Firefox ignores moves that place pinned tabs outside the pinned section.
  const movedPinned = await moveBatch(pinned, { windowId: targetId, index: 0 });
  const movedUnpinned = await moveBatch(unpinned, { windowId: targetId, index: -1 });
  const moved = new Map([...movedPinned, ...movedUnpinned].map(tab => [tab.id, tab]));

  const undoSaved = await rememberWindowMove(tabs, targetId, moved, nicknames);
  const unloadSkipped = await preserveUnloaded(tabs, moved, targetId, settings.unloadAfterMove);
  if (moved.size && settings.focusTargetWindowOnMove) {
    try {
      await browser.windows.update(targetId, { focused: true });
    } catch (error) {
      console.warn("Could not focus destination window", error);
    }
  }

  const reasons = [];
  if (tabs.length > moved.size) reasons.push("Firefox could not move some tabs.");
  if (!undoSaved) reasons.push("Undo is unavailable for this move.");
  if (unloadSkipped) reasons.push(`Unload skipped for ${unloadSkipped} moved tabs.`);
  return { moved: moved.size, movedTabs: moved, reasons };
}

function createBlankWindow(incognito, focused) {
  return browser.windows.create({ url: "about:blank", incognito, focused });
}

async function finishBlankWindow(created, candidates, moved, keepBlank, previousId) {
  try {
    const placeholder = created.tabs?.[0];
    if (placeholder) {
      // Keep a blank tab active when opening a moved tab would undo unloading.
      const loaded = !keepBlank && candidates.find(tab => !tab.discarded && moved.has(tab.id));
      const destinationTabs = await browser.tabs.query({ windowId: created.id });
      const blank = destinationTabs.find(tab => tab.id === placeholder.id && tab.url === "about:blank");
      if (loaded && blank?.active && destinationTabs.some(tab => tab.id === loaded.id)) {
        await browser.tabs.update(loaded.id, { active: true });
        await browser.tabs.remove(blank.id);
      } else if (!moved.size && blank && destinationTabs.length === 1) {
        await browser.windows.remove(created.id);
      }
    }
  } catch {
    console.warn("Could not finish setting up the destination window");
  } finally {
    // Firefox can focus a newly created window even when focused is false.
    if (previousId !== undefined) {
      try {
        const current = await browser.windows.getLastFocused();
        if (current.id === created.id) await browser.windows.update(previousId, { focused: true });
      } catch {
        // The source window may have closed when its last tab moved.
      }
    }
  }
}

async function moveToNewWindow(tabs, incognito, settings) {
  const previous = settings.focusTargetWindowOnMove ? null : await browser.windows.getLastFocused();
  const created = await createBlankWindow(incognito, settings.focusTargetWindowOnMove);
  let moved = new Map();
  try {
    const result = await moveTabs(tabs, created.id, settings);
    moved = result.movedTabs;
    return { ...result, targetId: created.id };
  } finally {
    await finishBlankWindow(created, tabs, moved, settings.unloadAfterMove, previous?.id);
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
  const bulk = wholeWindow || tabs.length > 1;
  if (target) return windowMove(anchor, tabs, target.id, settings, bulk);
  if (index >= 0 && direction > 0) return windowMove(anchor, tabs, null, settings, bulk);
  await reportMove(settings, `0 moved, ${tabs.length} skipped. No previous window.`);
}

async function moveToWindow(anchor, scope, targetId, settings) {
  if (scope === "selected") {
    return windowMove(anchor, await getSelectedTabs(anchor), targetId, settings);
  }
  const hostname = getHostname(anchor.url);
  if (!hostname) return;
  const group = scope.startsWith("domain") ? getBaseDomain : value => value;
  const key = group(hostname);
  const query = scope.endsWith("local") ? { windowId: anchor.windowId } : { windowType: "normal" };
  const tabs = await browser.tabs.query(query);
  const matching = tabs.filter(tab => group(getHostname(tab.url)) === key);
  return windowMove(anchor, matching, targetId, settings, true);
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
      const result = await browser.tabs.move(tabs[from].id, { index: destination });
      const moved = Array.isArray(result) ? result[0] : result;
      if (moved?.index !== destination || moved.windowId !== tabs[from].windowId) return false;

      const [tab] = tabs.splice(from, 1);
      tabs.splice(to, 0, tab);
    }
  }
  return true;
}

const sortingWindows = new Set();

async function changeTabOrder(anchor, action) {
  if (sortingWindows.has(anchor.windowId)) return;
  sortingWindows.add(anchor.windowId);
  try {
    await action();
  } finally {
    sortingWindows.delete(anchor.windowId);
  }
}

function sortTabs(anchor, compare) {
  return changeTabOrder(anchor, () => sortWindowTabs(anchor, compare));
}

function groupTabsBySite(anchor) {
  return changeTabOrder(anchor, async () => {
    const selected = await getSelectedTabs(anchor);
    if (selected.length < 2) return;
    const sites = new Map();
    for (const tab of selected) {
      const site = getBaseDomain(getHostname(tab.url));
      if (!site || tab.pinned || tab.splitViewId >= 0) continue;
      if (!sites.has(site)) sites.set(site, []);
      sites.get(site).push(tab.id);
    }
    for (const [title, tabIds] of sites) {
      try {
        const groupId = await browser.tabs.group({ tabIds, createProperties: { windowId: anchor.windowId } });
        await browser.tabGroups.update(groupId, { title });
      } catch {
        console.warn("Could not group selected tabs by site");
      }
    }
  });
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
const BOOKMARK_FOLDER_MENU_KEY = "bookmarkFolderMenus";
const BOOKMARK_FOLDER_PREFIX = "bookmark-folder:";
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
  const settings = await browser.storage.local.get(DEFAULT_SETTINGS);
  const { enablePageContextMenu, showSortMenu, showGroupBySite, bookmarkMovesEnabled,
    bookmarkMenuFirst, bookmarkFolderSubmenu } = settings;
  const contexts = enablePageContextMenu ? [...TAB_CONTEXT, ...PAGE_CONTEXTS] : TAB_CONTEXT;
  const bookmarkContexts = bookmarkMenuFirst ? [...TAB_CONTEXT, ...PAGE_CONTEXTS] : contexts;
  const bookmarkItems = bookmarkMovesEnabled ? [
    { id: "move-to-bookmarks", title: "Move Tabs to Bookmarks", contexts: bookmarkContexts },
    ...menuItems([
      ["bookmark-existing", bookmarkFolderSubmenu ? "Choose Existing Folder" : "Choose Existing Folder…"],
      ["bookmark-domain", "By Domain"],
      ["bookmark-date", "By Date"]
    ], bookmarkContexts).map(item => ({ ...item, parentId: "move-to-bookmarks" })),
    ...(bookmarkFolderSubmenu ? [{
      id: "bookmark-no-folders", parentId: "bookmark-existing",
      title: "No existing folders available", contexts: bookmarkContexts, enabled: false
    }] : [])
  ] : [];
  await browser.menus.removeAll();
  await browser.storage.session.remove([DYNAMIC_MENU_KEY, BOOKMARK_FOLDER_MENU_KEY]);

  const items = [
    ...(bookmarkItems.length && bookmarkMenuFirst ? [
      ...bookmarkItems, { id: "after-bookmarks", type: "separator", contexts }
    ] : []),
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
    ] : []),
    ...(showGroupBySite && supportsTabGroups() ? [
      { id: "group-by-site", title: "Group Selected Tabs by Site", contexts: TAB_CONTEXT }
    ] : []),
    ...(bookmarkItems.length && !bookmarkMenuFirst ? [
      { id: "before-bookmarks", type: "separator", contexts }, ...bookmarkItems
    ] : [])
  ];
  await Promise.all(items.map(createMenu));
  await refreshBookmarkFolderMenu(settings);
}

function refreshStaticMenus() {
  ++shownMenu;
  queueMenuUpdate(buildMenus);
}

browser.runtime.onInstalled.addListener(refreshStaticMenus);
browser.runtime.onStartup.addListener(refreshStaticMenus);
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" &&
      (changes.enablePageContextMenu || changes.showSortMenu || changes.showGroupBySite ||
       changes.bookmarkMovesEnabled || changes.bookmarkMenuFirst || changes.bookmarkFolderSubmenu ||
       changes.bookmarkUseParent || changes.bookmarkParentId)) {
    refreshStaticMenus();
  }
});

function tabCount(count) {
  return count === 1 ? "Tab" : `${count} Tabs`;
}

function countDomainTabs(tabs, hostname, domain, anchor, settings, ignored) {
  const counts = { "domain-local": 0, "host-local": 0, "domain-global": 0, "host-global": 0 };
  if (!hostname) return counts;
  for (const tab of tabs) {
    if (tab.incognito !== anchor.incognito || (settings.ignorePinnedMove && tab.pinned) || ignored(tab.url)) continue;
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

async function updateDynamicMenuItems(items, stored, storageKey) {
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
  const updates = items.map(async ({ id, parentId, title, visible, contexts }) => {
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
  if (changed) await browser.storage.session.set({ [storageKey]: next });
}

async function refreshBookmarkFolderMenu(settings) {
  if (!settings.bookmarkMovesEnabled || !settings.bookmarkFolderSubmenu) return;
  // Prime the native menu when it is built, then refresh it on next use so
  // bookmark edits show up without a persistent bookmark change listener.
  const [folders, stored] = await Promise.all([
    listBookmarkFolders(settings).catch(() => null),
    browser.storage.session.get({ [BOOKMARK_FOLDER_MENU_KEY]: {} })
  ]);
  const contexts = settings.enablePageContextMenu || settings.bookmarkMenuFirst
    ? [...TAB_CONTEXT, ...PAGE_CONTEXTS] : TAB_CONTEXT;
  const items = (folders ?? []).map(folder => ({
    id: BOOKMARK_FOLDER_PREFIX + folder.id,
    parentId: "bookmark-existing",
    title: safeMenuTitle(folder.title || "Unnamed folder"),
    visible: true,
    contexts
  }));
  await Promise.all([
    updateDynamicMenuItems(items, stored[BOOKMARK_FOLDER_MENU_KEY], BOOKMARK_FOLDER_MENU_KEY),
    browser.menus.update("bookmark-no-folders", {
      visible: !items.length,
      title: folders ? "No existing folders available" : "Could not read bookmark folders"
    })
  ]);
}

async function updateShownMenu(info, anchor, generation) {
  if (generation !== shownMenu) return;
  // The bookmark-first option can expose just bookmarking on webpages.
  if (!info.menuIds.includes("selected")) {
    const [selected, settings] = await Promise.all([
      getSelectedTabs(anchor), browser.storage.local.get(DEFAULT_SETTINGS)
    ]);
    if (generation !== shownMenu) return;
    await Promise.all([
      browser.menus.update("move-to-bookmarks", { enabled: canBookmarkSelection(selected, settings) }),
      refreshBookmarkFolderMenu(settings)
    ]);
    if (generation === shownMenu) await browser.menus.refresh();
    return;
  }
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
  const ignored = createIgnoreMatcher(settings.bulkIgnorePatterns);
  const movable = tab => !settings.ignorePinnedMove || !tab.pinned;
  const bulkMovable = tab => movable(tab) && !ignored(tab.url);
  const count = selected.filter(selected.length > 1 ? bulkMovable : movable).length;
  const allCount = currentTabs.filter(bulkMovable).length;
  const allTabs = allCount > 1 ? `All ${allCount} Tabs` : "All Tabs";
  const unloadable = tab => !tab.discarded && (!settings.ignorePinnedSuspend || !tab.pinned);
  const counts = countDomainTabs(tabs, hostname, domain, anchor, settings, ignored);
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
  if (settings.showGroupBySite && supportsTabGroups() && info.contexts.includes("tab")) {
    updates.push(["group-by-site", {
      enabled: withinSelection && selected.length > 1 &&
        selected.some(tab => !tab.pinned && !(tab.splitViewId >= 0) && getHostname(tab.url))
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
  const [activeTabs, nicknames] = await Promise.all([
    hostname ? tabs.filter(tab => tab.active) : browser.tabs.query({ active: true }),
    getWindowNicknames(compatible)
  ]);
  if (generation !== shownMenu) return;
  const titles = new Map(activeTabs.map(tab => [tab.windowId, tabTitle(tab)]));
  const contexts = settings.enablePageContextMenu ? [...TAB_CONTEXT, ...PAGE_CONTEXTS] : TAB_CONTEXT;
  const items = destinations.flatMap(parentId => compatible.map(window => ({
    id: `destination:${parentId}:${window.id}`,
    parentId,
    title: safeMenuTitle(windowLabel(nicknames.get(window.id), titles.get(window.id) || "New tab")),
    visible: window.id !== anchor.windowId || parentId.endsWith("global"),
    contexts
  })));
  if (settings.bookmarkMovesEnabled) {
    updates.push(["move-to-bookmarks", { enabled: canBookmarkSelection(selected, settings, ignored) }]);
  }
  await Promise.all([
    updateDynamicMenuItems(items, stored[DYNAMIC_MENU_KEY], DYNAMIC_MENU_KEY),
    refreshBookmarkFolderMenu(settings),
    Promise.all(updates.map(([id, properties]) => browser.menus.update(id, properties)))
  ]);
  if (generation === shownMenu) await browser.menus.refresh();
}

function canBookmarkSelection(tabs, settings, ignored = createIgnoreMatcher(settings.bulkIgnorePatterns)) {
  return tabs.some(tab => tab.url && (!tab.pinned || !settings.ignorePinnedMove) &&
    (tabs.length === 1 || !ignored(tab.url)));
}

browser.menus.onShown.addListener((info, anchor) => {
  if (!anchor || !info.menuIds.some(id => id === "selected" || id === "move-to-bookmarks")) return;
  const generation = ++shownMenu;
  queueMenuUpdate(() => updateShownMenu(info, anchor, generation));
});

browser.menus.onHidden.addListener(() => ++shownMenu);

function queueAnchorMove(anchor, action) {
  return queueMove(async () => {
    const current = await browser.tabs.get(anchor.id);
    if (current.windowId === anchor.windowId && current.url === anchor.url) return action(current);
  });
}

function bookmarkMove(anchor, mode, folderId, settings) {
  return queueAnchorMove(anchor, async current => {
    const tabs = await getSelectedTabs(current);
    const request = { type: "bookmark", mode, folderId, bulk: tabs.length > 1, incognito: current.incognito };
    return prepareMove(request, tabs, settings);
  });
}

async function runAction(action, anchor) {
  if (!anchor) return;
  const settings = await browser.storage.local.get(DEFAULT_SETTINGS);
  if (UNLOAD_MENUS.some(([id]) => id === action)) return suspend(action, anchor, settings);
  if (ADJACENT_MENUS.some(([id]) => id === action) || WINDOW_MENUS.some(([id]) => id === action)) {
    return queueAnchorMove(anchor, current =>
      moveAdjacent(current, action.endsWith("prev") ? -1 : 1, action.startsWith("move-window-"), settings));
  }
  if (action.startsWith("destination:")) {
    const [, scope, target] = action.split(":");
    if (scope === "selected" || DOMAIN_MENUS.some(([id]) => id === scope)) {
      return queueAnchorMove(anchor, current => moveToWindow(current, scope, Number(target), settings));
    }
  }
  if (settings.showSortMenu && action.startsWith("sort:")) {
    const option = SORT_OPTIONS.find(([id]) => action === `sort:${id}`);
    if (option) return sortTabs(anchor, option[2]);
  }
  if (settings.showGroupBySite && action === "group-by-site" && supportsTabGroups()) return groupTabsBySite(anchor);
  if (settings.bookmarkMovesEnabled) {
    if (action === "bookmark-domain") return bookmarkMove(anchor, "domain", null, settings);
    if (action === "bookmark-date") return bookmarkMove(anchor, "date", null, settings);
    if (settings.bookmarkFolderSubmenu && action.startsWith(BOOKMARK_FOLDER_PREFIX)) {
      return bookmarkMove(anchor, "folder", action.slice(BOOKMARK_FOLDER_PREFIX.length), settings);
    }
    if (!settings.bookmarkFolderSubmenu && action === "bookmark-existing") {
      return openTool("bookmarks", anchor.incognito, { anchor: anchor.id, source: anchor.windowId, folderOnly: 1 });
    }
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
  if (!action && command !== "open-sort-menu" && command !== "open-bookmark-menu") return;
  try {
    const [anchor] = tab ? [tab] : await browser.tabs.query({ active: true, lastFocusedWindow: true });
    if (!anchor) return;
    if (action) return await runAction(action, anchor);
    const view = command === "open-sort-menu" ? "sort" : "bookmarks";
    if (view === "bookmarks" && !(await browser.storage.local.get(DEFAULT_SETTINGS)).bookmarkMovesEnabled) return;
    await openTool(view, anchor.incognito, { anchor: anchor.id, source: anchor.windowId });
  } catch (error) {
    logActionError(error);
  }
});

async function moveDuplicates(message, toolTab) {
  const { incognito } = toolTab;
  const { host, url = null, order, amount, targetId } = message;
  if ((host !== null && typeof host !== "string") ||
      (url !== null && (typeof url !== "string" || host === null)) ||
      !["first", "last", "oldest", "newest"].includes(order) ||
      !["one", "all"].includes(amount) || (targetId !== "reuse" && targetId !== null && !Number.isInteger(targetId))) {
    throw new Error("Invalid duplicate move options.");
  }
  const [settings, tabs, { groupDuplicateTabs, pickDuplicateTabs }] = await Promise.all([
    browser.storage.local.get(DEFAULT_SETTINGS),
    browser.tabs.query({ windowType: "normal" }),
    import(browser.runtime.getURL("duplicates.js"))
  ]);
  const byHost = groupDuplicateTabs(tabs.filter(tab => tab.incognito === incognito));
  const groups = host === null ? [...byHost.values()].flat() : byHost.get(host) ?? [];
  const selected = pickDuplicateTabs(url === null ? groups : groups.filter(group => group.url === url), order, amount);
  if (!selected.length) return { message: "No eligible duplicates to move to that window." };
  if (targetId !== "reuse") return windowMove({ incognito }, selected, targetId, settings, true);
  return prepareMove({
    type: "window", targetId: null, bulk: true, incognito, reuseForTab: toolTab.id
  }, selected, settings);
}

async function runShortcutTool(view, message, params, incognito) {
  if (view === "sort" && message.action === "options") {
    return { options: SORT_OPTIONS.map(([id, title]) => ({ id, title })) };
  }
  const anchorId = Number(params.get("anchor"));
  const sourceId = Number(params.get("source"));
  const anchor = await browser.tabs.get(anchorId).catch(() => null);
  if (!anchor || anchor.windowId !== sourceId || anchor.incognito !== incognito) {
    return { message: "The original tab is no longer in that window." };
  }
  if (view === "sort" && message.action === "sort") {
    const option = SORT_OPTIONS.find(([id]) => id === message.option);
    if (!option) return { message: "Choose a sort option." };
    await sortTabs(anchor, option[2]);
    return { close: true };
  }
  if (view === "bookmarks") {
    const settings = await browser.storage.local.get(DEFAULT_SETTINGS);
    if (!settings.bookmarkMovesEnabled) return { message: "Bookmark moves are disabled." };
    if (message.action === "options") {
      try {
        return { folders: await listBookmarkFolders(settings) };
      } catch {
        return { folders: [], message: "Could not read the bookmark folders. Check the selected parent in Settings." };
      }
    }
    if (message.action === "bookmark" && ["folder", "domain", "date"].includes(message.mode)) {
      return (await bookmarkMove(anchor, message.mode, message.folderId, settings)) ??
        { message: "The original tab changed before the move." };
    }
  }
  return { message: "This action is unavailable." };
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (!message || sender.id !== browser.runtime.id) return undefined;
  if (sender.url === browser.runtime.getURL("options.html") && message.action === "undo" &&
      typeof message.incognito === "boolean") {
    return queueMove(() => undoWindowMove(message.incognito));
  }

  if (!sender.url || sender.url.split("?")[0] !== browser.runtime.getURL("tools.html") || !sender.tab) return undefined;
  const params = new URL(sender.url).searchParams;
  const view = params.get("view");
  const incognito = sender.tab.incognito;
  if (view === "duplicates" && message.action === "move") return queueMove(() => moveDuplicates(message, sender.tab));
  if (view === "confirm" && ["details", "confirm", "cancel"].includes(message.action)) {
    return queueMove(() => resolveConfirmation(incognito, params.get("token"), message.action));
  }
  if (view === "sort" || view === "bookmarks") return runShortcutTool(view, message, params, incognito);
  return undefined;
});
