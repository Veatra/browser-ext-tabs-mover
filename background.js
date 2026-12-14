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

async function listWindows(windowTypes = ["normal", "popup"]) {
  const [windows, activeTabs] = await Promise.all([
    browser.windows.getAll({ windowTypes }),
    browser.tabs.query({ active: true })
  ]);
  const activeByWindow = new Map(activeTabs.map(tab => [tab.windowId, tab]));
  return windows.sort((a, b) => a.id - b.id).map(window => {
    const tab = activeByWindow.get(window.id);
    return {
      id: window.id,
      title: tab?.title?.trim() || tab?.url || "New Tab",
      focused: window.focused
    };
  });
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
}

async function moveAdjacent(anchor, direction, wholeWindow, settings) {
  const windows = (await browser.windows.getAll(NORMAL_WINDOWS)).sort((a, b) => a.id - b.id);
  const index = windows.findIndex(window => window.id === anchor.windowId);
  const target = index < 0 ? undefined : windows[index + direction];
  const tabs = wholeWindow
    ? await browser.tabs.query({ windowId: anchor.windowId })
    : await getSelectedTabs(anchor);
  if (!target) {
    await reportMove(settings, 0, tabs.length, ["No window in that direction."]);
    return;
  }
  await moveTabs(tabs, target.id, settings);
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
  await moveTabs(tabs.filter(tab => group(getHostname(tab.url)) === key), targetId, settings);
}

const SUSPEND_MENUS = [
  ["suspend-current", "Suspend Tab or Selected Tabs"],
  ["suspend-left", "Suspend Tabs to the Left"],
  ["suspend-others", "Suspend Other Tabs in This Window"]
];

const ADJACENT_MENUS = [
  ["move-prev", "Move Tab or Selection to Previous Window"],
  ["move-next", "Move Tab or Selection to Next Window"],
  ["move-window-prev", "Move All Tabs in This Window to Previous Window"],
  ["move-window-next", "Move All Tabs in This Window to Next Window"]
];

const DESTINATION_MENUS = [
  ["selected", "Move Tab or Selection to Window"],
  ["domain-local", "Move Domain Tabs (This Window)"],
  ["host-local", "Move Subdomain Tabs (This Window)"],
  ["domain-global", "Move Domain Tabs (All Windows)"],
  ["host-global", "Move Subdomain Tabs (All Windows)"]
];

const DYNAMIC_MENU_KEY = "dynamicMenuIds";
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

async function buildMenus() {
  const { enablePageContextMenu } = await browser.storage.local.get(DEFAULT_SETTINGS);
  const contexts = enablePageContextMenu ? ["tab", "page"] : ["tab"];
  await browser.menus.removeAll();
  await browser.storage.session.remove(DYNAMIC_MENU_KEY);

  const items = [
    ...(enablePageContextMenu ? SUSPEND_MENUS.map(([id, title]) => ({ id, title, contexts: ["page"] })) : []),
    ...ADJACENT_MENUS.map(([id, title]) => ({ id, title, contexts })),
    ...DESTINATION_MENUS.map(([id, title]) => ({ id, title, contexts }))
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
  if (area === "local" && changes.enablePageContextMenu) refreshStaticMenus();
});

browser.menus.onShown.addListener((info, anchor) => {
  if (!anchor || !info.contexts.some(context => context === "tab" || context === "page")) return;
  if (!info.menuIds.some(id => DESTINATION_MENUS.some(([parent]) => parent === id))) return;
  const generation = ++shownMenu;
  queueMenuUpdate(async () => {
    if (generation !== shownMenu) return;
    const [windows, stored, settings] = await Promise.all([
      listWindows(NORMAL_WINDOWS.windowTypes),
      browser.storage.session.get({ [DYNAMIC_MENU_KEY]: [] }),
      browser.storage.local.get(DEFAULT_SETTINGS)
    ]);
    if (generation !== shownMenu) return;

    const hostname = getHostname(anchor.url);
    const domain = getBaseDomain(hostname);
    const contexts = settings.enablePageContextMenu ? ["tab", "page"] : ["tab"];
    const items = [];
    const updates = DESTINATION_MENUS.map(([id, title]) => {
      const sameWindowAllowed = id.endsWith("global");
      const targets = windows.filter(window => sameWindowAllowed || window.id !== anchor.windowId);
      const group = id.startsWith("domain") ? domain : hostname;
      const visible = id === "selected" || Boolean(group && (!id.startsWith("host") || hostname !== domain));
      if (visible) {
        for (const window of targets) {
          items.push({
            id: `destination:${id}:${window.id}`,
            parentId: id,
            title: `Window ${window.id} · ${window.title.replaceAll("%s", "% s").slice(0, 100)}`,
            contexts
          });
        }
      }
      return { id, title: group && id !== "selected" ? title.replace("Tabs", `${group} Tabs`) : title,
        visible, enabled: targets.length > 0 };
    });

    await Promise.allSettled(stored[DYNAMIC_MENU_KEY].map(id => browser.menus.remove(id)));
    await browser.storage.session.set({ [DYNAMIC_MENU_KEY]: items.map(item => item.id) });
    await Promise.allSettled(items.map(createMenu));
    await Promise.all(updates.map(({ id, ...properties }) => browser.menus.update(id, properties)));
    if (generation === shownMenu) await browser.menus.refresh();
  });
});

browser.menus.onHidden.addListener(() => ++shownMenu);

async function runAction(action, anchor) {
  if (!anchor) return;
  const settings = await browser.storage.local.get(DEFAULT_SETTINGS);
  if (SUSPEND_MENUS.some(([id]) => id === action)) return suspend(action, anchor, settings);
  if (ADJACENT_MENUS.some(([id]) => id === action)) {
    return moveAdjacent(anchor, action.endsWith("prev") ? -1 : 1, action.startsWith("move-window-"), settings);
  }
  if (action.startsWith("destination:")) {
    const [, scope, target] = action.split(":");
    if (DESTINATION_MENUS.some(([id]) => id === scope)) {
      return moveToWindow(anchor, scope, Number(target), settings);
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
  if (Number.isInteger(message.tabId) && SUSPEND_MENUS.some(([id]) => id === message.action)) {
    return browser.tabs.get(message.tabId).then(tab => runAction(message.action, tab));
  }
  return undefined;
});
