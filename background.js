/**
 * ============================================================================
 * CODES KEEPING NOTES & ARCHITECTURAL SUMMARY
 * ============================================================================
 * Developer / System Note:
 * This script is a non-persistent background script (Event Page) fully compatible
 * with Firefox Manifest V3 standards on Firefox 115 ESR (and subsequent versions).
 * It is built to maintain an extremely low CPU/memory footprint and does not
 * block the background thread during active garbage collection or event loops.
 * 
 * CORE DESIGN CONSTRAINTS & SOLUTIONS:
 * 
 * 1. Native Suspension & Low-Footprint Discard:
 *    We rely strictly on `browser.tabs.discard`. It is highly performant, consumes
 *    no memory for tab-injection scripts, does not require activeTab/content
 *    permissions, and functions without injecting overlays or custom HTML.
 * 
 * 2. Multi-Select Tab Suspension & Active Tab Focus Transition:
 *    Firefox natively forbids discarding an active tab. If an active tab is inside
 *    the suspension batch (either individually or as part of a multi-selection):
 *      - We query all tabs in the source window.
 *      - We identify a non-highlighted, non-discarded fallback tab.
 *      - We programmatically transition the active focus to this fallback tab.
 *      - We delay execution by 150 milliseconds to allow Firefox to complete 
 *        rendering, then safely discard the targeted batch.
 * 
 * 3. Tab Movement & Chronological Windows:
 *    Window IDs in Firefox strictly increment sequentially across a browser session. 
 *    By sorting windows ascending by `id` (e.g., `windows.sort((a,b) => a.id - b.id)`), 
 *    we establish the true chronological creation order to determine adjacent windows.
 * 
 * 4. Scope-Targeted Movements & Window Protection:
 *    Unlike generic movers, "Move to Specific Window" operates strictly on the 
 *    active tab or the multi-selected (highlighted) set. It no longer sweeps 
 *    the entire window. Domain/Subdomain actions are split between Global sweeps 
 *    (all windows) and Local sweeps (current window only) separated by visual dividers.
 * 
 * 5. Preserving Suspended States & Window Focus during Move:
 *    When moving tabs, they are appended to the extreme right edge of the target 
 *    window (`index: -1`). To prevent Firefox from auto-waking suspended (discarded) 
 *    tabs, we explicitly avoid triggering `browser.tabs.update(id, {active: true})` 
 *    during transfer. Target windows retain their existing active tabs. Focus shifting 
 *    to the target OS window is governed strictly by the user settings.
 * 
 * 6. Dynamic Context Menus, Submenus, & Performance Optimization (onShown):
 *    Rather than monitoring every tab activation, URL load, or title update globally
 *    (which degrades performance), we use `browser.menus.onShown`. Instantly before 
 *    the right-click menu renders:
 *      - We clean and parse domains/subdomains.
 *      - We calculate tab counts matching domain scopes (ignoring pinned tabs JIT).
 *      - We dynamically format menu titles with counts (e.g. "Move [domain] 3 Tabs").
 *      - We dynamically toggle visibility of the Subdomain entry (hidden if the 
 *        hostname matches the base domain).
 *    Note on MV3 Event Page Lifecycle & Temporary Loading:
 *    - Because Firefox suspends non-persistent background scripts when idle (wiping
 *      in-memory variables) and temporary add-ons loaded via startup AutoConfig or
 *      reloaded in-place do not always re-trigger `onStartup` with intact persisted
 *      menus, `ensureStaticMenus()` probes for the static root item on script startup
 *      and rebuilds static menus only when missing.
 *    - `dynamicMenuIds` are mirrored in `browser.storage.session` so `onShown` only
 *      removes dynamic child submenus and NEVER calls `browser.menus.removeAll()`
 *      while a context menu is already open (which would strip the top-level menu).
 * 
 * 7. Pinned Tabs Isolation & JIT Settings Data Flow:
 *    Extension options are stored in `browser.storage.local`. To allow clean workflows, 
 *    the exclusion of pinned tabs is strictly isolated between Suspension tasks and 
 *    Movement tasks. These configurations are queried Just-In-Time (JIT) before any 
 *    batch array filter is calculated.
 * 
 * 8. Quick Menu Hotkey Fallback (Context Menu Limitation):
 *    Modern WebExtensions security policies prohibit programmatic invocation of native 
 *    right-click context menus via keyboard shortcuts. 
 *    To bypass this, we bind a global command (`Alt+Shift+M`) to `_execute_action`. This 
 *    instantly opens the extension's interactive action popup. The popup is dual-purpose:
 *    it acts as a fast, accessible Quick Menu for immediate tab controls and keeps 
 *    the persistent settings cleanly below.
 * ============================================================================
 */

/**
 * ============================================================================
 * CONFIGURATION & HELPER UTILITIES
 * ============================================================================
 */

// Default Configuration schema mapped to UI options
const DEFAULT_SETTINGS = {
  enablePageContextMenu: false,
  focusTargetWindowOnMove: true,
  ignorePinnedSuspend: true,
  ignorePinnedMove: true
};

/**
 * Extracts a heuristic "base domain" from a raw hostname.
 * Accounts for IP addresses, localhost, and common two-letter extensions (.co.uk).
 * 
 * @param {string} hostname - The raw hostname from a URL.
 * @returns {string} The base domain string.
 */
function getBaseDomain(hostname) {
  if (!hostname) return "unknown";
  
  const ipRegex = /^(?:\d{1,3}\.){3}\d{1,3}$|^\[?[a-fA-F0-9]*:[a-fA-F0-9:]+\]?$/;
  if (ipRegex.test(hostname) || hostname === "localhost") {
    return hostname;
  }
  
  const parts = hostname.split('.');
  if (parts.length <= 2) return hostname;
  
  const tld = parts[parts.length - 1];
  const sld = parts[parts.length - 2];
  
  if (tld.length === 2 && sld.length <= 3) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}


/**
 * ============================================================================
 * CORE TAB SUSPENSION LOGIC
 * ============================================================================
 */

/**
 * Suspends either the specific anchor tab or all currently highlighted/selected tabs.
 * Includes robust fallback shifting if the active tab is included in the suspension batch.
 */
async function suspendSelectedTabs(anchorTab) {
  if (!anchorTab) return;
  const sourceWindowId = anchorTab.windowId;
  const settings = await browser.storage.local.get(DEFAULT_SETTINGS);

  const highlightedTabs = await browser.tabs.query({ highlighted: true, windowId: sourceWindowId });
  
  // Base batch of tabs to discard
  let tabsToSuspend = highlightedTabs.length > 1 ? highlightedTabs : [anchorTab];
  
  // Filter out already suspended and globally pinned tabs based on user settings
  tabsToSuspend = tabsToSuspend.filter(t => !t.discarded && !(settings.ignorePinnedSuspend && t.pinned));
  if (tabsToSuspend.length === 0) return;

  // Determine if Firefox active focus needs to be safely shifted before bulk discard
  const activeTabInBatch = tabsToSuspend.find(t => t.active);
  if (activeTabInBatch) {
    const allTabs = await browser.tabs.query({ windowId: sourceWindowId });
    const sortedTabs = allTabs.sort((a, b) => a.index - b.index);
    
    // Convert target IDs to a Set for O(1) lookups
    const suspendIds = new Set(tabsToSuspend.map(t => t.id));
    
    // Find the index of the currently active tab within the sorted tabs list
    const currentIndex = sortedTabs.findIndex(t => t.id === activeTabInBatch.id);
    let fallbackTab = null;

    // 1. Search for the nearest eligible tab to the right
    for (let i = currentIndex + 1; i < sortedTabs.length; i++) {
      if (!suspendIds.has(sortedTabs[i].id) && !sortedTabs[i].discarded) {
        fallbackTab = sortedTabs[i];
        break;
      }
    }

    // 2. If none found to the right, search for the nearest eligible tab to the left
    if (!fallbackTab) {
      for (let i = currentIndex - 1; i >= 0; i--) {
        if (!suspendIds.has(sortedTabs[i].id) && !sortedTabs[i].discarded) {
          fallbackTab = sortedTabs[i];
          break;
        }
      }
    }

    if (!fallbackTab) {
      try {
        fallbackTab = await browser.tabs.create({ windowId: sourceWindowId, active: true });
        await new Promise(resolve => setTimeout(resolve, 150));
      } catch (error) { return; }
    } else {
      try {
        await browser.tabs.update(fallbackTab.id, { active: true });
        await new Promise(resolve => setTimeout(resolve, 150));
      } catch (error) {}
    }
  }

  // Execute native discards on the validated batch
  for (const t of tabsToSuspend) {
    try { await browser.tabs.discard(t.id); } 
    catch (error) { console.warn(`[Tab Suspender] Failed to discard tab ${t.id}.`); }
  }
}

async function suspendTabsToLeft(anchorTab) {
  if (!anchorTab) return;
  const settings = await browser.storage.local.get(DEFAULT_SETTINGS);

  const allTabsInWindow = await browser.tabs.query({ windowId: anchorTab.windowId });
  const tabsToLeft = allTabsInWindow
    .filter(t => t.index < anchorTab.index && !(settings.ignorePinnedSuspend && t.pinned))
    .sort((a, b) => a.index - b.index);

  if (tabsToLeft.length === 0) return;

  const activeTabInBatch = tabsToLeft.some(t => t.active);
  if (activeTabInBatch) {
    await browser.tabs.update(anchorTab.id, { active: true });
    await new Promise(resolve => setTimeout(resolve, 150));
  }

  for (const targetTab of tabsToLeft) {
    if (targetTab.active || targetTab.discarded) continue;
    try { await browser.tabs.discard(targetTab.id); } 
    catch (error) {}
  }
}

async function suspendOtherTabs(anchorTab) {
  let targetAnchor = anchorTab;
  if (!targetAnchor) {
    const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
    targetAnchor = activeTab;
  }

  if (!targetAnchor) return;
  const settings = await browser.storage.local.get(DEFAULT_SETTINGS);

  const allTabsInWindow = await browser.tabs.query({ windowId: targetAnchor.windowId });
  const otherTabs = allTabsInWindow.filter(t => 
    t.id !== targetAnchor.id && !t.discarded && !(settings.ignorePinnedSuspend && t.pinned)
  );

  for (const targetTab of otherTabs) {
    try { await browser.tabs.discard(targetTab.id); } 
    catch (error) {}
  }
}

/**
 * ============================================================================
 * CORE TAB MOVEMENT LOGIC
 * ============================================================================
 */

async function moveTabsToAdjacentWindow(anchorTab, direction) {
  try {
    let sourceWindowId = anchorTab ? anchorTab.windowId : (await browser.windows.getCurrent()).id;
    const settings = await browser.storage.local.get(DEFAULT_SETTINGS);

    const allWindows = await browser.windows.getAll({ windowTypes: ["normal"] });
    const sortedWindows = allWindows.sort((a, b) => a.id - b.id);
    const currentIndex = sortedWindows.findIndex(w => w.id === sourceWindowId);
    if (currentIndex === -1) return;

    let targetWindow = null;
    if (direction === 'prev' && currentIndex > 0) targetWindow = sortedWindows[currentIndex - 1];
    else if (direction === 'next' && currentIndex < sortedWindows.length - 1) targetWindow = sortedWindows[currentIndex + 1];
    if (!targetWindow) return;

    const highlightedTabs = await browser.tabs.query({ highlighted: true, windowId: sourceWindowId });
    let tabsToMove = [];

    if (highlightedTabs.length > 1) {
      tabsToMove = highlightedTabs;
    } else {
      // Restore original behavior: Move ALL tabs in the window if no multi-selection is active
      tabsToMove = await browser.tabs.query({ windowId: sourceWindowId });
    }

    tabsToMove = tabsToMove.filter(t => !(settings.ignorePinnedMove && t.pinned));
    if (tabsToMove.length === 0) return;

    const tabIdsToMove = tabsToMove.map(t => t.id);
    await browser.tabs.move(tabIdsToMove, { windowId: targetWindow.id, index: -1 });
    
    // Explicitly avoids modifying the target window's active tab so focus is retained inside it.
    if (settings.focusTargetWindowOnMove) {
      await browser.windows.update(targetWindow.id, { focused: true });
    }
  } catch (error) {
    console.error(`[Tab Mover] Adjacent Movement error:`, error);
  }
}

/**
 * Moves explicitly highlighted tabs (or single current tab) to an exact window.
 */
async function moveTabsToSpecificWindow(anchorTab, targetWindowId) {
  try {
    const sourceWindowId = anchorTab ? anchorTab.windowId : (await browser.windows.getCurrent()).id;
    const settings = await browser.storage.local.get(DEFAULT_SETTINGS);

    const highlightedTabs = await browser.tabs.query({ highlighted: true, windowId: sourceWindowId });
    let tabsToMove = highlightedTabs.length > 1 ? highlightedTabs : (anchorTab ? [anchorTab] : []);

    tabsToMove = tabsToMove.filter(t => !(settings.ignorePinnedMove && t.pinned));
    if (tabsToMove.length === 0) return;

    const tabIdsToMove = tabsToMove.map(t => t.id);
    await browser.tabs.move(tabIdsToMove, { windowId: targetWindowId, index: -1 });
    
    if (settings.focusTargetWindowOnMove) {
      await browser.windows.update(targetWindowId, { focused: true });
    }
  } catch (error) {
    console.error(`[Tab Mover] Specific movement error:`, error);
  }
}

/**
 * Sweeps domains either globally across all windows, or locally strictly within the anchor's window.
 */
async function moveTabsByDomain(anchorTab, targetWindowId, matchMode, localOnly = false) {
  try {
    if (!anchorTab || !anchorTab.url) return;
    const settings = await browser.storage.local.get(DEFAULT_SETTINGS);

    let targetHostname, targetDomain;
    try {
      const urlObj = new URL(anchorTab.url);
      targetHostname = urlObj.hostname;
      targetDomain = getBaseDomain(targetHostname);
    } catch (e) { return; }

    const allTabs = await browser.tabs.query(localOnly ? { windowId: anchorTab.windowId } : {});
    const tabsToMove = allTabs.filter(tab => {
      if (settings.ignorePinnedMove && tab.pinned) return false;
      if (!tab.url) return false;
      try {
        const u = new URL(tab.url);
        if (matchMode === "subdomain") return u.hostname === targetHostname;
        if (matchMode === "domain") return getBaseDomain(u.hostname) === targetDomain;
      } catch (e) { return false; }
      return false;
    });

    if (tabsToMove.length === 0) return;

    const tabIdsToMove = tabsToMove.map(t => t.id);
    await browser.tabs.move(tabIdsToMove, { windowId: targetWindowId, index: -1 });
    
    if (settings.focusTargetWindowOnMove) {
      await browser.windows.update(targetWindowId, { focused: true });
    }
  } catch (error) {
    console.error(`[Tab Mover] Domain sweep failure:`, error);
  }
}


/**
 * ============================================================================
 * MENU INFRASTRUCTURE & INITIALIZATION
 * ============================================================================
 */

const DYNAMIC_MENU_STORAGE_KEY = "dynamicMenuIds";

let dynamicMenuIds = [];
let menuBuildPromise = null;
let lastMenuInstanceId = 0;
let nextMenuInstanceId = 1;

/**
 * Reads previously created dynamic submenu IDs from session storage (if supported)
 * merged with in-memory tracking so Event Page suspension does not orphan IDs.
 */
async function getStoredDynamicMenuIds() {
  if (browser.storage?.session) {
    try {
      const data = await browser.storage.session.get({ [DYNAMIC_MENU_STORAGE_KEY]: [] });
      const stored = Array.isArray(data[DYNAMIC_MENU_STORAGE_KEY]) ? data[DYNAMIC_MENU_STORAGE_KEY] : [];
      return Array.from(new Set([...dynamicMenuIds, ...stored]));
    } catch (e) {}
  }
  return [...dynamicMenuIds];
}

/**
 * Persists the current list of dynamic submenu IDs in memory and session storage.
 */
async function setStoredDynamicMenuIds(ids) {
  dynamicMenuIds = [...ids];
  if (browser.storage?.session) {
    try {
      await browser.storage.session.set({ [DYNAMIC_MENU_STORAGE_KEY]: dynamicMenuIds });
    } catch (e) {}
  }
}

/**
 * Promisified wrapper around `browser.menus.create` (which uses a callback instead
 * of returning a Promise) so menu registration order can be reliably awaited.
 */
function createMenuItem(createProperties) {
  return new Promise((resolve) => {
    browser.menus.create(createProperties, () => {
      if (browser.runtime.lastError) {
        console.warn(`[Menu Create] "${createProperties.id}":`, browser.runtime.lastError.message);
      }
      resolve();
    });
  });
}

/**
 * Bootstraps the static root context menus based on user settings.
 * Uses a promise lock so concurrent lifecycle triggers cannot interleave removeAll/create.
 */
async function buildContextMenus() {
  if (menuBuildPromise) {
    return menuBuildPromise;
  }

  menuBuildPromise = (async () => {
    try {
      const settings = await browser.storage.local.get(DEFAULT_SETTINGS);
      const contexts = settings.enablePageContextMenu ? ["tab", "page"] : ["tab"];

      await browser.menus.removeAll();
      await setStoredDynamicMenuIds([]);

      await Promise.all([
        createMenuItem({ id: "menu-suspend-single", title: "Suspend Tab", contexts }),
        createMenuItem({ id: "menu-suspend-left", title: "Suspend Tabs to the Left", contexts }),
        createMenuItem({ id: "menu-suspend-others", title: "Suspend Other Tabs", contexts }),
        createMenuItem({ id: "menu-separator-1", type: "separator", contexts }),

        createMenuItem({ id: "menu-move-prev", title: "Move Tabs to Previous Window", contexts }),
        createMenuItem({ id: "menu-move-next", title: "Move Tabs to Next Window", contexts }),
        createMenuItem({ id: "menu-separator-2", type: "separator", contexts }),

        createMenuItem({ id: "menu-move-specific-parent", title: "Move Tab to Specific Window", contexts }),

        // Local (Current Window) Domain Actions
        createMenuItem({ id: "menu-move-domain-local-parent", title: 'Move [Domain] Tabs (This Window)', contexts }),
        createMenuItem({ id: "menu-move-subdomain-local-parent", title: 'Move [Subdomain] Tabs (This Window)', contexts }),
        createMenuItem({ id: "menu-separator-3", type: "separator", contexts }),

        // Global (All Windows) Domain Actions
        createMenuItem({ id: "menu-move-domain-parent", title: 'Move [Domain] Tabs (All Windows)', contexts }),
        createMenuItem({ id: "menu-move-subdomain-parent", title: 'Move [Subdomain] Tabs (All Windows)', contexts })
      ]);
    } finally {
      menuBuildPromise = null;
    }
  })();

  return menuBuildPromise;
}

/**
 * Ensures the static parent menu entries exist without tearing them down if
 * they are already registered. Prevents MV3 startup/reload/sleep gaps.
 */
async function ensureStaticMenus() {
  if (menuBuildPromise) {
    return menuBuildPromise;
  }

  try {
    await browser.menus.update("menu-suspend-single", { enabled: true });
  } catch (missingErr) {
    await buildContextMenus();
  }
}

// Rebuild menus on install, browser startup, and option changes; also probe on script load
// so mid-session temporary installs/reloads (like AutoConfig or addon.reload) never miss menus.
browser.runtime.onInstalled.addListener(() => {
  buildContextMenus();
});
browser.runtime.onStartup.addListener(() => {
  buildContextMenus();
});

// Listen to Option modifications to instantly remap Contexts natively without reload
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.enablePageContextMenu) {
    buildContextMenus();
  }
});

// Top-level startup check (safe if already registered; builds immediately if missing).
void ensureStaticMenus();

// Invalidate in-flight async onShown updates as soon as a context menu closes.
browser.menus.onHidden.addListener(() => {
  lastMenuInstanceId = nextMenuInstanceId++;
});

/**
 * Dynamically resolves Subdomain visibility, Domain counting, and Window names immediately prior to render.
 * Never invokes `menus.removeAll()` while a menu is open so top-level tab menu items remain anchored.
 */
browser.menus.onShown.addListener(async (info, tab) => {
  if (!tab) {
    return;
  }

  const menuInstanceId = nextMenuInstanceId++;
  lastMenuInstanceId = menuInstanceId;

  try {
    // Wait for any in-flight static menu rebuild before checking/updating items.
    if (menuBuildPromise) {
      await menuBuildPromise;
      if (menuInstanceId !== lastMenuInstanceId) return;
    }

    const settings = await browser.storage.local.get(DEFAULT_SETTINGS);
    if (menuInstanceId !== lastMenuInstanceId) return;

    const menuContexts = settings.enablePageContextMenu ? ["tab", "page"] : ["tab"];
    const shownContexts = Array.isArray(info.contexts) ? info.contexts : [];
    const isRelevantContext = shownContexts.some((ctx) => menuContexts.includes(ctx));
    if (!isRelevantContext) {
      return;
    }

    // Ensure static parent items exist without calling removeAll() when already present.
    await ensureStaticMenus();
    if (menuInstanceId !== lastMenuInstanceId) return;

    const currentWinId = tab.windowId;
    const highlightedTabs = await browser.tabs.query({ highlighted: true, windowId: currentWinId });
    if (menuInstanceId !== lastMenuInstanceId) return;
    const hCount = highlightedTabs.length;

    // Purge only previously generated dynamic child submenus so static parents stay intact.
    const existingDynamicIds = await getStoredDynamicMenuIds();
    if (menuInstanceId !== lastMenuInstanceId) return;

    if (existingDynamicIds.length > 0) {
      await Promise.all(
        existingDynamicIds.map((id) => browser.menus.remove(id).catch(() => null))
      );
      await setStoredDynamicMenuIds([]);
      if (menuInstanceId !== lastMenuInstanceId) return;
    }

    // Dynamically rename base single-target items based on highlights.
    await browser.menus.update("menu-suspend-single", {
      title: hCount > 1 ? `Suspend ${hCount} Tabs` : "Suspend Tab"
    });
    await browser.menus.update("menu-move-specific-parent", {
      title: hCount > 1 ? `Move ${hCount} Tabs to Specific Window` : "Move Tab to Specific Window"
    });

    let hostname = "unknown", domain = "unknown";
    if (tab.url) {
      try {
        const urlObj = new URL(tab.url);
        hostname = urlObj.hostname || "unknown";
        domain = getBaseDomain(hostname) || "unknown";
      } catch (e) {}
    }

    // Determine matching tab quantities across all windows globally 
    // respecting the ignorePinnedMove logic so the count is strictly accurate
    const allGlobalTabs = await browser.tabs.query({});
    if (menuInstanceId !== lastMenuInstanceId) return;

    let domGlobal = 0, subGlobal = 0;
    let domLocal = 0, subLocal = 0;

    allGlobalTabs.forEach(t => {
      if (settings.ignorePinnedMove && t.pinned) return;
      if (!t.url) return;
      try {
        const u = new URL(t.url);
        if (getBaseDomain(u.hostname) === domain) {
          domGlobal++;
          if (t.windowId === currentWinId) domLocal++;
        }
        if (u.hostname === hostname) {
          subGlobal++;
          if (t.windowId === currentWinId) subLocal++;
        }
      } catch(e) {}
    });

    // Formatting string injection for Domain menus
    await browser.menus.update("menu-move-domain-local-parent", {
      title: `Move [${domain}] ${domLocal} Tabs (This Window)`
    });
    await browser.menus.update("menu-move-domain-parent", {
      title: `Move [${domain}] ${domGlobal} Tabs (All Windows)`
    });

    // If the domain and hostname are identical, there is no sub-domain, so hide the menu entry cleanly
    if (hostname !== domain) {
      await browser.menus.update("menu-move-subdomain-local-parent", {
        title: `Move [${hostname}] ${subLocal} Tabs (This Window)`, visible: true
      });
      await browser.menus.update("menu-move-subdomain-parent", {
        title: `Move [${hostname}] ${subGlobal} Tabs (All Windows)`, visible: true
      });
    } else {
      await browser.menus.update("menu-move-subdomain-local-parent", { visible: false });
      await browser.menus.update("menu-move-subdomain-parent", { visible: false });
    }

    // Assign Chronological Window Menus
    const allWindows = await browser.windows.getAll({ windowTypes: ["normal"] });
    const sortedWindows = allWindows.sort((a, b) => a.id - b.id);
    const allActiveTabs = await browser.tabs.query({ active: true });
    if (menuInstanceId !== lastMenuInstanceId) return;
    
    const windowContexts = sortedWindows.map(win => {
      const activeTab = allActiveTabs.find(t => t.windowId === win.id);
      const finalTitle = (activeTab && activeTab.title && activeTab.title.trim() !== "") ? activeTab.title : "New Tab";
      return { id: win.id, title: finalTitle };
    });

    // Inject entries mapping to each target window and await completion before refresh()
    const nextDynamicIds = [];
    const createPromises = [];
    for (const winContext of windowContexts) {
      // Base specific
      const specId = `move-spec_${winContext.id}`;
      nextDynamicIds.push(specId);
      createPromises.push(createMenuItem({ id: specId, parentId: "menu-move-specific-parent", title: winContext.title, contexts: menuContexts }));

      // Local Domain
      const domLocalId = `move-domlocal_${winContext.id}`;
      nextDynamicIds.push(domLocalId);
      createPromises.push(createMenuItem({ id: domLocalId, parentId: "menu-move-domain-local-parent", title: winContext.title, contexts: menuContexts }));

      const subLocalId = `move-sublocal_${winContext.id}`;
      nextDynamicIds.push(subLocalId);
      createPromises.push(createMenuItem({ id: subLocalId, parentId: "menu-move-subdomain-local-parent", title: winContext.title, contexts: menuContexts }));

      // Global Domain
      const domId = `move-dom_${winContext.id}`;
      nextDynamicIds.push(domId);
      createPromises.push(createMenuItem({ id: domId, parentId: "menu-move-domain-parent", title: winContext.title, contexts: menuContexts }));

      const subId = `move-sub_${winContext.id}`;
      nextDynamicIds.push(subId);
      createPromises.push(createMenuItem({ id: subId, parentId: "menu-move-subdomain-parent", title: winContext.title, contexts: menuContexts }));
    }

    await setStoredDynamicMenuIds(nextDynamicIds);
    await Promise.all(createPromises);

    if (menuInstanceId !== lastMenuInstanceId) return;
    await browser.menus.refresh();
  } catch (error) {
    console.warn("[Menu Render] Failed dynamically generating submenus:", error);
  }
});

// Listener: Native Context Menu Route Dispatcher
browser.menus.onClicked.addListener(async (info, tab) => {
  if (!tab) return;

  try {
    if (info.menuItemId === "menu-suspend-single") await suspendSelectedTabs(tab);
    else if (info.menuItemId === "menu-suspend-left") await suspendTabsToLeft(tab);
    else if (info.menuItemId === "menu-suspend-others") await suspendOtherTabs(tab);
    else if (info.menuItemId === "menu-move-prev") await moveTabsToAdjacentWindow(tab, 'prev');
    else if (info.menuItemId === "menu-move-next") await moveTabsToAdjacentWindow(tab, 'next');
    else if (info.menuItemId.startsWith("move-spec_")) {
      await moveTabsToSpecificWindow(tab, parseInt(info.menuItemId.split("_")[1], 10));
    } 
    else if (info.menuItemId.startsWith("move-domlocal_")) {
      await moveTabsByDomain(tab, parseInt(info.menuItemId.split("_")[1], 10), "domain", true);
    } 
    else if (info.menuItemId.startsWith("move-sublocal_")) {
      await moveTabsByDomain(tab, parseInt(info.menuItemId.split("_")[1], 10), "subdomain", true);
    }
    else if (info.menuItemId.startsWith("move-dom_")) {
      await moveTabsByDomain(tab, parseInt(info.menuItemId.split("_")[1], 10), "domain", false);
    } 
    else if (info.menuItemId.startsWith("move-sub_")) {
      await moveTabsByDomain(tab, parseInt(info.menuItemId.split("_")[1], 10), "subdomain", false);
    }
  } catch (error) {
    console.error("[Event Listener] Execution Error mapped to Context Menu Route:", error);
  }
});

// Listener: Popup Menu Remote Message API
browser.runtime.onMessage.addListener(async (message) => {
  try {
    const [currentActiveTab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!currentActiveTab) return;

    if (message.command === "menu-suspend-current") {
      await suspendSelectedTabs(currentActiveTab);
    } else if (message.command === "menu-suspend-others") {
      await suspendOtherTabs(currentActiveTab);
    } else if (message.command === "menu-suspend-left") {
      await suspendTabsToLeft(currentActiveTab);
    }
  } catch (error) {
    console.error("[Popup Event] Execution Error:", error);
  }
});

// Listener: Hotkeys
browser.commands.onCommand.addListener(async (command) => {
  try {
    if (command === "suspend-current-tab") {
      const [currentActiveTab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (currentActiveTab) await suspendSelectedTabs(currentActiveTab);
    } 
    else if (command === "suspend-other-tabs") await suspendOtherTabs();
    else if (command === "move-tabs-prev-window") await moveTabsToAdjacentWindow(null, 'prev');
    else if (command === "move-tabs-next-window") await moveTabsToAdjacentWindow(null, 'next');
  } catch (error) {
    console.error(`[Event Listener] Error executing hotkey command "${command}":`, error);
  }
});