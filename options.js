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
const PAGE_SIZE = 5;

let windows = [];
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

function renderWindowPage() {
  const offset = page * PAGE_SIZE;
  const rows = windows.slice(offset, offset + PAGE_SIZE).map((windowInfo, index) => {
    const row = document.createElement("li");
    const button = document.createElement("button");
    button.className = "window";
    const label = document.createElement("span");
    label.className = "window-label";
    label.textContent = windowInfo.focused ? "Current window" : `Window ${offset + index + 1}`;
    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = windowInfo.title;
    title.title = windowInfo.title;
    button.append(label, title);
    button.addEventListener("click", async () => {
      try {
        await browser.runtime.sendMessage({ action: "focus-window", windowId: windowInfo.id });
        window.close();
      } catch {
        windowStatus.textContent = "That window could not be opened.";
      }
    });
    row.append(button);
    return row;
  });

  windowList.replaceChildren(...rows);
  pagination.hidden = windows.length <= PAGE_SIZE;
  previousPage.disabled = page === 0;
  nextPage.disabled = offset + PAGE_SIZE >= windows.length;
  windowRange.textContent = `${offset + 1}–${offset + rows.length} of ${windows.length}`;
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
    windows = result;
    page = 0;
    windowStatus.textContent = windows.length ? "" : "No windows with active tabs.";
    if (windows.length) renderWindowPage();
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
