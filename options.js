/**
 * Handles both the Quick Actions Menu events and the persistent configuration settings.
 */

// UI Menu Buttons
const btnSuspendCurrent = document.getElementById('btn-suspend-current');
const btnSuspendOthers = document.getElementById('btn-suspend-others');
const btnSuspendLeft = document.getElementById('btn-suspend-left');

// Settings Elements
const optPageContext = document.getElementById('opt-page-context');
const optFocusMove = document.getElementById('opt-focus-move');
const optIgnoreSuspend = document.getElementById('opt-ignore-suspend');
const optIgnoreMove = document.getElementById('opt-ignore-move');
const saveStatus = document.getElementById('save-status');

// Load stored settings when UI initializes
document.addEventListener('DOMContentLoaded', async () => {
  const settings = await browser.storage.local.get({
    enablePageContextMenu: false,
    focusTargetWindowOnMove: true,
    ignorePinnedSuspend: true,
    ignorePinnedMove: true
  });

  optPageContext.checked = settings.enablePageContextMenu;
  optFocusMove.checked = settings.focusTargetWindowOnMove;
  optIgnoreSuspend.checked = settings.ignorePinnedSuspend;
  optIgnoreMove.checked = settings.ignorePinnedMove;
});

// Generic function to save settings and flash confirmation
async function saveSettings() {
  await browser.storage.local.set({
    enablePageContextMenu: optPageContext.checked,
    focusTargetWindowOnMove: optFocusMove.checked,
    ignorePinnedSuspend: optIgnoreSuspend.checked,
    ignorePinnedMove: optIgnoreMove.checked
  });

  // Brief flash to confirm save visually
  saveStatus.style.opacity = '1';
  setTimeout(() => {
    saveStatus.style.opacity = '0';
  }, 1500);
}

// Attach Configuration Listeners
optPageContext.addEventListener('change', saveSettings);
optFocusMove.addEventListener('change', saveSettings);
optIgnoreSuspend.addEventListener('change', saveSettings);
optIgnoreMove.addEventListener('change', saveSettings);

// Attach Action Menu Dispatchers (sends messages to background.js)
btnSuspendCurrent.addEventListener('click', () => {
  browser.runtime.sendMessage({ command: "menu-suspend-current" });
  window.close(); // Closes the popup immediately
});

btnSuspendOthers.addEventListener('click', () => {
  browser.runtime.sendMessage({ command: "menu-suspend-others" });
  window.close();
});

btnSuspendLeft.addEventListener('click', () => {
  browser.runtime.sendMessage({ command: "menu-suspend-left" });
  window.close();
});