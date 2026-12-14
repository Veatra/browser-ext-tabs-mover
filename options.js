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

void initializeSettings();
