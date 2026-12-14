const settingIds = {
  "opt-page-context": "enablePageContextMenu",
  "opt-focus-move": "focusTargetWindowOnMove",
  "opt-ignore-suspend": "ignorePinnedSuspend",
  "opt-ignore-move": "ignorePinnedMove",
  "opt-unload-move": "unloadAfterMove",
  "opt-move-feedback": "showMoveFeedback",
  "opt-sort-menu": "showSortMenu"
};
const fields = Object.entries(settingIds).map(([id, key]) => [document.getElementById(id), key]);
const saveStatus = document.getElementById("save-status");
const settingsPanel = document.getElementById("settings");
const overview = document.getElementById("window-overview");
const showWindows = document.getElementById("show-windows");
const back = document.getElementById("back-to-settings");
const windowStatus = document.getElementById("window-status");
const windowList = document.getElementById("window-list");
const pagination = document.getElementById("pagination");
const previousPage = document.getElementById("previous-page");
const nextPage = document.getElementById("next-page");
const windowRange = document.getElementById("window-range");
const PAGE_ROWS = 8;

let pages = [];
let page = 0;
let overviewRequest = 0;

async function initializeSettings() {
  for (const [field] of fields) field.disabled = true;
  try {
    const settings = await browser.storage.local.get(DEFAULT_SETTINGS);
    for (const [field, key] of fields) {
      field.checked = settings[key];
      field.disabled = false;
      field.addEventListener("change", async () => {
        const checked = field.checked;
        field.disabled = true;
        try {
          await browser.storage.local.set({ [key]: checked });
          saveStatus.textContent = "";
        } catch {
          field.checked = !checked;
          saveStatus.textContent = "Could not save this setting.";
        } finally {
          field.disabled = false;
        }
      });
    }
  } catch {
    saveStatus.textContent = "Could not load settings.";
  }
}

function paginateWindows(windows) {
  const result = [];
  let groups = [];
  let remaining = PAGE_ROWS;
  for (const [index, windowInfo] of windows.entries()) {
    let offset = 0;
    while (offset < windowInfo.tabs.length) {
      // Each group needs room for its window heading and at least one tab.
      if (remaining < 2) {
        result.push(groups);
        groups = [];
        remaining = PAGE_ROWS;
      }
      const tabs = windowInfo.tabs.slice(offset, offset + remaining - 1);
      groups.push({ windowInfo, number: index + 1, tabs });
      offset += tabs.length;
      remaining -= tabs.length + 1;
    }
  }
  if (groups.length) result.push(groups);
  return result;
}

function renderWindowPage() {
  const groups = pages[page].map(({ windowInfo, number, tabs }) => {
    const group = document.createElement("li");
    const button = document.createElement("button");
    button.className = "window";
    const label = windowInfo.focused ? "Current window" : `Window ${number}`;
    button.textContent = `${label} · ${windowInfo.tabs.length} loaded`;
    button.addEventListener("click", async () => {
      try {
        await browser.runtime.sendMessage({ action: "focus-window", windowId: windowInfo.id });
        window.close();
      } catch {
        windowStatus.textContent = "That window could not be opened.";
      }
    });

    const list = document.createElement("ul");
    list.className = "loaded-tabs";
    for (const tab of tabs) {
      const row = document.createElement("li");
      row.className = "tab-title";
      row.textContent = tab.title;
      row.title = tab.title;
      if (tab.active) row.setAttribute("aria-current", "true");
      list.append(row);
    }
    group.append(button, list);
    return group;
  });

  windowList.replaceChildren(...groups);
  pagination.hidden = pages.length <= 1;
  previousPage.disabled = page === 0;
  nextPage.disabled = page === pages.length - 1;
  windowRange.textContent = `Page ${page + 1} of ${pages.length}`;
}

showWindows.addEventListener("click", async () => {
  const request = ++overviewRequest;
  settingsPanel.hidden = true;
  overview.hidden = false;
  pagination.hidden = true;
  back.focus();
  windowList.replaceChildren();
  windowStatus.textContent = "Loading windows…";
  try {
    const result = await browser.runtime.sendMessage({ action: "list-windows" });
    if (request !== overviewRequest) return;
    pages = paginateWindows(result);
    page = 0;
    windowStatus.textContent = pages.length ? "" : "No windows with loaded tabs.";
    if (pages.length) renderWindowPage();
  } catch {
    if (request === overviewRequest) windowStatus.textContent = "Could not load the window list.";
  }
});

back.addEventListener("click", () => {
  ++overviewRequest;
  overview.hidden = true;
  settingsPanel.hidden = false;
  showWindows.focus();
});

previousPage.addEventListener("click", () => {
  page--;
  renderWindowPage();
  if (previousPage.disabled) nextPage.focus();
});

nextPage.addEventListener("click", () => {
  page++;
  renderWindowPage();
  if (nextPage.disabled) previousPage.focus();
});

void initializeSettings();
