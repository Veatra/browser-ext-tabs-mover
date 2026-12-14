const settingIds = {
  "opt-page-context": "enablePageContextMenu",
  "opt-focus-move": "focusTargetWindowOnMove",
  "opt-ignore-suspend": "ignorePinnedSuspend",
  "opt-ignore-move": "ignorePinnedMove",
  "opt-unload-move": "unloadAfterMove",
  "opt-move-feedback": "showMoveFeedback"
};
const fields = Object.entries(settingIds).map(([id, key]) => [document.getElementById(id), key]);
const saveStatus = document.getElementById("save-status");
const actionStatus = document.getElementById("action-status");
const quickMenu = document.getElementById("quick-menu");
const overview = document.getElementById("window-overview");
const showWindows = document.getElementById("show-windows");
const back = document.getElementById("back-to-menu");
const windowStatus = document.getElementById("window-status");
const windowList = document.getElementById("window-list");

async function initializeSettings() {
  for (const [field] of fields) field.disabled = true;
  try {
    const settings = await browser.storage.local.get(DEFAULT_SETTINGS);
    for (const [field, key] of fields) {
      field.checked = settings[key];
      field.disabled = false;
      field.addEventListener("change", async () => {
        try {
          await browser.storage.local.set({ [key]: field.checked });
          saveStatus.textContent = "Settings saved.";
        } catch {
          saveStatus.textContent = "Could not save this setting.";
        }
        saveStatus.style.opacity = "1";
      });
    }
  } catch {
    saveStatus.textContent = "Could not load settings.";
    saveStatus.style.opacity = "1";
  }
}

for (const button of document.querySelectorAll("[data-action]")) {
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const [tab] = await browser.tabs.query({ currentWindow: true, active: true });
      if (!tab) throw new Error("Missing active tab");
      await browser.runtime.sendMessage({ action: button.dataset.action, tabId: tab.id });
      window.close();
    } catch {
      actionStatus.textContent = "Could not run the tab action.";
      button.disabled = false;
    }
  });
}

showWindows.addEventListener("click", async () => {
  quickMenu.hidden = true;
  overview.hidden = false;
  back.focus();
  windowList.replaceChildren();
  windowStatus.textContent = "Loading windows…";
  try {
    const windows = await browser.runtime.sendMessage({ action: "list-windows" });
    windowStatus.textContent = `${windows.length} ${windows.length === 1 ? "window" : "windows"}`;
    const rows = windows.map(windowInfo => {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.className = "action-btn";
      const label = document.createElement("span");
      label.className = "window-label";
      label.textContent = `Window ${windowInfo.id}${windowInfo.focused ? " · Current window" : ""}`;
      button.append(label, windowInfo.title);
      button.addEventListener("click", async () => {
        try {
          await browser.runtime.sendMessage({ action: "focus-window", windowId: windowInfo.id });
          window.close();
        } catch {
          windowStatus.textContent = "Could not switch windows. Reopen the overview to refresh it.";
        }
      });
      row.append(button);
      return row;
    });
    windowList.replaceChildren(...rows);
  } catch {
    windowStatus.textContent = "Could not load the window list.";
  }
});

back.addEventListener("click", () => {
  overview.hidden = true;
  quickMenu.hidden = false;
  showWindows.focus();
});

void initializeSettings();
