/*
 * bookmark-moves.js · 1.0.0
 * Resolves bookmark destinations and archives tabs with Firefox's native APIs.
 * The default parent is created on the first write. When the user wants tabs
 * closed, each URL must first be saved or found directly in the destination.
 */

const BOOKMARK_MENU_ID = "menu________";
const DEFAULT_BOOKMARK_PARENT = "Tab Mover";

function bookmarkFolders(nodes) {
  return nodes.filter(node => node.type === "folder");
}

async function bookmarkBase(settings, createDefault = false) {
  if (!settings.bookmarkUseParent) return BOOKMARK_MENU_ID;
  if (settings.bookmarkParentId) {
    const [folder] = await browser.bookmarks.get(settings.bookmarkParentId);
    if (folder?.type !== "folder") throw new Error("The selected bookmark parent is unavailable.");
    return folder.id;
  }
  const folders = bookmarkFolders(await browser.bookmarks.getChildren(BOOKMARK_MENU_ID));
  const existing = folders.find(folder => folder.title === DEFAULT_BOOKMARK_PARENT);
  if (existing || !createDefault) return existing?.id;
  const folder = await browser.bookmarks.create({
    parentId: BOOKMARK_MENU_ID, title: DEFAULT_BOOKMARK_PARENT
  });
  return folder.id;
}

async function existingBookmarkTargets(base, children, settings) {
  // A selected parent with no subfolders can itself receive bookmarks.
  if (!children.length && settings.bookmarkUseParent && settings.bookmarkParentId === base) {
    return bookmarkFolders(await browser.bookmarks.get(base));
  }
  return children;
}

async function listBookmarkFolders(settings) {
  const base = await bookmarkBase(settings);
  if (!base) return [];
  const children = bookmarkFolders(await browser.bookmarks.getChildren(base));
  return existingBookmarkTargets(base, children, settings);
}

function bookmarkDate(format, date = new Date()) {
  const pattern = validBookmarkDateFormat(format) ? format : DEFAULT_SETTINGS.bookmarkDateFormat;
  const parts = {
    yyyy: String(date.getFullYear()).padStart(4, "0"),
    mm: String(date.getMonth() + 1).padStart(2, "0"),
    dd: String(date.getDate()).padStart(2, "0")
  };
  return pattern.replace(/yyyy|mm|dd/g, token => parts[token]);
}

async function archiveTabs(tabs, request, settings) {
  if (!settings.bookmarkMovesEnabled) return { moved: 0, reasons: ["Bookmark moves are disabled."] };
  let parentId;
  let children = [];
  let fixed;
  try {
    parentId = await bookmarkBase(settings, request.mode !== "folder");
    if (parentId) {
      children = bookmarkFolders(await browser.bookmarks.getChildren(parentId));
      if (request.mode === "folder") {
        const targets = await existingBookmarkTargets(parentId, children, settings);
        fixed = targets.find(folder => folder.id === request.folderId);
      }
    }
  } catch {
    return { moved: 0, reasons: ["The bookmark parent is unavailable. Check your settings."] };
  }

  if (request.mode === "folder" && !fixed) {
    return { moved: 0, reasons: ["The bookmark folder is no longer available."] };
  }
  const folders = new Map(children.map(folder => [folder.title, folder]));
  const urlsByFolder = new Map();
  const date = bookmarkDate(settings.bookmarkDateFormat);
  let moved = 0;
  let failed = 0;
  for (const original of tabs) {
    if (!original.url) continue;
    try {
      const current = await browser.tabs.get(original.id);
      if (current.windowId !== original.windowId || current.url !== original.url ||
          (settings.ignorePinnedMove && current.pinned)) continue;

      const name = request.mode === "date" ? date : getBaseDomain(getHostname(original.url)) || "Other Tabs";
      let folder = fixed ?? folders.get(name);
      if (!folder) {
        folder = await browser.bookmarks.create({ parentId, title: name });
        folders.set(name, folder);
      }
      if (!urlsByFolder.has(folder.id)) {
        const children = await browser.bookmarks.getChildren(folder.id);
        urlsByFolder.set(folder.id, new Set(children.map(node => node.url)));
      }
      const saved = urlsByFolder.get(folder.id);
      if (!saved.has(original.url)) {
        await browser.bookmarks.create({ parentId: folder.id, title: tabTitle(original), url: original.url });
        saved.add(original.url);
      }

      if (settings.bookmarkKeepTabsOpen) {
        moved++;
        continue;
      }

      // Saving and closing are separate browser calls. If the tab changed during
      // the write, leave its current page open.
      const latest = await browser.tabs.get(original.id);
      if (latest.windowId !== original.windowId || latest.url !== original.url ||
          (settings.ignorePinnedMove && latest.pinned)) continue;
      await browser.tabs.remove(original.id);
      moved++;
    } catch {
      failed++;
    }
  }
  const failedAction = settings.bookmarkKeepTabsOpen ? "save" : "save or close";
  const reasons = failed ? [`Could not ${failedAction} ${failed} tabs.`] : [];
  return { moved, reasons };
}
