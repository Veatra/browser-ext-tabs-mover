const DEFAULT_SETTINGS = {
  enablePageContextMenu: false,
  focusTargetWindowOnMove: false,
  ignorePinnedSuspend: true,
  ignorePinnedMove: true,
  unloadAfterMove: false,
  showMoveFeedback: false,
  showSortMenu: true,
  bulkIgnorePatterns: [],
  bulkMoveLimit: 50,
  bulkMoveMode: "ignore",
  showGroupBySite: false,
  bookmarkMovesEnabled: true,
  bookmarkMenuFirst: false,
  bookmarkFolderSubmenu: false,
  bookmarkKeepTabsOpen: false,
  bookmarkUseParent: true,
  bookmarkParentId: "",
  bookmarkDateFormat: "yyyy-mm-dd"
};

const BULK_MOVE_MODES = ["ignore", "confirm", "limit"];

function validMoveLimit(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validBookmarkDateFormat(format) {
  return typeof format === "string" && format.length <= 64 &&
    ["yyyy", "mm", "dd"].every(token => format.includes(token));
}

function supportsTabGroups() {
  return typeof browser.tabs.group === "function" && typeof browser.tabGroups?.update === "function";
}
