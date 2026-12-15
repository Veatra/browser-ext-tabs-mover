const settingIds = {
  "opt-page-context": "enablePageContextMenu",
  "opt-focus-move": "focusTargetWindowOnMove",
  "opt-ignore-suspend": "ignorePinnedSuspend",
  "opt-ignore-move": "ignorePinnedMove",
  "opt-unload-move": "unloadAfterMove",
  "opt-move-feedback": "showMoveFeedback",
  "opt-sort-menu": "showSortMenu",
  "opt-group-site": "showGroupBySite",
  "opt-move-limit": "bulkMoveLimit",
  "opt-move-mode": "bulkMoveMode",
  "opt-bookmark-enabled": "bookmarkMovesEnabled",
  "opt-bookmark-first": "bookmarkMenuFirst",
  "opt-bookmark-submenu": "bookmarkFolderSubmenu",
  "opt-bookmark-keep-tabs": "bookmarkKeepTabsOpen",
  "opt-bookmark-use-parent": "bookmarkUseParent",
  "opt-bookmark-parent": "bookmarkParentId",
  "opt-bookmark-date": "bookmarkDateFormat"
};
const fields = Object.entries(settingIds).map(([id, key]) => [document.getElementById(id), key]);
const saveStatus = document.getElementById("save-status");
const bookmarkSettings = document.getElementById("bookmark-settings");
const parentField = document.getElementById("opt-bookmark-parent");
let settings;
let parentsLoaded = false;

function getValue(field) {
  if (field.type === "checkbox") return field.checked;
  return field.type === "number" ? field.valueAsNumber : field.value.trim();
}

function setValue(field, value) {
  if (field.type === "checkbox") field.checked = value;
  else field.value = value;
}

function validationError(key, value) {
  if (key === "bulkMoveLimit" && !validMoveLimit(value)) return "Enter a whole number greater than zero.";
  if (key === "bulkMoveMode" && !BULK_MOVE_MODES.includes(value)) return "Choose how to handle the limit.";
  if (key === "bookmarkDateFormat" && !validBookmarkDateFormat(value)) return "Include yyyy, mm and dd in the format.";
  return "";
}

function updateParentField() {
  parentField.disabled = !parentsLoaded || !settings.bookmarkUseParent || !settings.bookmarkMovesEnabled;
}

async function saveSetting(field, key) {
  const value = getValue(field);
  const error = validationError(key, value);
  if (error) {
    saveStatus.textContent = error;
    setValue(field, settings[key]);
    return;
  }
  field.disabled = true;
  try {
    await browser.storage.local.set({ [key]: value });
    settings[key] = value;
    saveStatus.textContent = "";
  } catch {
    setValue(field, settings[key]);
    saveStatus.textContent = "Could not save this setting.";
  } finally {
    field.disabled = false;
    updateParentField();
    if (bookmarkSettings.open && !parentsLoaded && settings.bookmarkMovesEnabled && settings.bookmarkUseParent) {
      void loadBookmarkParents();
    }
  }
}

function addBookmarkParents(nodes, path = []) {
  for (const node of nodes) {
    if (node.type !== "folder") continue;
    const ancestry = [...path, node.title || "Unnamed folder"];
    const option = new Option(ancestry.join(" / "), node.id);
    parentField.add(option);
    addBookmarkParents(node.children ?? [], ancestry);
  }
}

// Reading the bookmark tree is only needed when the user expands these settings.
let loadingParents = false;
async function loadBookmarkParents() {
  if (!settings?.bookmarkMovesEnabled || !settings.bookmarkUseParent || parentsLoaded || loadingParents) return;
  loadingParents = true;
  try {
    const tree = await browser.bookmarks.getTree();
    addBookmarkParents(tree[0]?.children ?? []);
    if (settings.bookmarkParentId && !Array.from(parentField.options).some(option => option.value === settings.bookmarkParentId)) {
      parentField.add(new Option("Selected folder is unavailable", settings.bookmarkParentId));
    }
    parentField.value = settings.bookmarkParentId;
    parentsLoaded = true;
    updateParentField();
  } catch {
    saveStatus.textContent = "Could not load bookmark folders.";
  } finally {
    loadingParents = false;
  }
}

async function initializeSettings() {
  for (const [field] of fields) field.disabled = true;
  try {
    settings = await browser.storage.local.get(DEFAULT_SETTINGS);
    for (const [field, key] of fields) {
      if (validationError(key, settings[key])) settings[key] = DEFAULT_SETTINGS[key];
      setValue(field, settings[key]);
      if (key === "showGroupBySite" && !supportsTabGroups()) {
        field.parentElement.title = "Native tab grouping is unavailable in this version of Firefox.";
        continue;
      }
      field.disabled = field === parentField;
      field.addEventListener("change", () => void saveSetting(field, key));
    }
    if (bookmarkSettings.open) void loadBookmarkParents();
  } catch {
    saveStatus.textContent = "Could not load settings.";
  }
}

bookmarkSettings.addEventListener("toggle", () => {
  if (bookmarkSettings.open) void loadBookmarkParents();
});

for (const button of document.querySelectorAll("[data-tool]")) {
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const current = await browser.windows.getCurrent();
      await openTool(button.dataset.tool, current.incognito);
    } catch {
      saveStatus.textContent = "Could not open this tool.";
    } finally {
      button.disabled = false;
    }
  });
}

const undoButton = document.getElementById("undo-move");
const undoStatus = document.getElementById("undo-status");
undoButton.addEventListener("click", async () => {
  undoButton.disabled = true;
  try {
    const current = await browser.windows.getCurrent();
    const result = await browser.runtime.sendMessage({ action: "undo", incognito: current.incognito });
    undoStatus.textContent = result.message;
  } catch {
    undoStatus.textContent = "Could not undo the window move.";
  } finally {
    undoButton.disabled = false;
  }
});

void initializeSettings();
