/*
 * tools.js · 1.0.0
 * Renders the tool requested by the toolbar or a shortcut in a short-lived window.
 * All tab queries and writes are initiated by opening a tool or using its controls.
 */

const params = new URLSearchParams(location.search);
const content = document.getElementById("content");
const status = document.getElementById("status");

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label, action) {
  const node = element("button", label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

function useTemplate(id) {
  content.append(document.getElementById(id).content.cloneNode(true));
}

async function windowSnapshot(includeAllTabs = false) {
  const current = await browser.windows.getCurrent();
  const [allWindows, tabs] = await Promise.all([
    browser.windows.getAll(NORMAL_WINDOWS),
    browser.tabs.query(includeAllTabs ? { windowType: "normal" } : { windowType: "normal", active: true })
  ]);
  const windows = allWindows.filter(window => window.incognito === current.incognito).sort((a, b) => a.id - b.id);
  const ownTabs = tabs.filter(tab => tab.incognito === current.incognito);
  const titles = new Map(ownTabs.filter(tab => tab.active).map(tab => [tab.windowId, tabTitle(tab)]));
  const nicknames = await getWindowNicknames(windows);
  return { windows, tabs: ownTabs, titles, nicknames };
}

async function showNicknames() {
  const { windows, titles, nicknames } = await windowSnapshot();
  const list = element("div", "", "stack");
  for (const [index, window] of windows.entries()) {
    const form = element("form", "", "card");
    const id = `nickname-${window.id}`;
    const label = element("label", `Window ${index + 1} · ${titles.get(window.id) || "New tab"}`);
    label.htmlFor = id;
    const input = element("input");
    input.id = id;
    input.maxLength = 60;
    input.placeholder = "Nickname";
    input.value = nicknames.get(window.id) ?? "";
    const save = element("button", "Save");
    save.type = "submit";
    const row = element("div", "", "row");
    row.append(input, save);
    form.append(label, row);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      input.disabled = save.disabled = true;
      try {
        await browser.windows.get(window.id);
        const value = input.value.trim();
        const key = windowNicknameKey(window.id);
        if (value) await browser.storage.session.set({ [key]: value });
        else await browser.storage.session.remove(key);
        input.value = value;
        status.textContent = value ? "Nickname saved for this browser session." : "Nickname cleared.";
      } catch {
        status.textContent = "Could not save this nickname. The window may have closed.";
      } finally {
        input.disabled = save.disabled = false;
      }
    });
    list.append(form);
  }
  content.append(element("p", "Clear a nickname and save to use the active tab’s title.", "hint"), list);
  if (!windows.length) status.textContent = "No browser windows are available.";
}

async function showIgnored() {
  useTemplate("ignored-tool");
  const input = document.getElementById("patterns");
  const save = content.querySelector("button");
  input.disabled = save.disabled = true;
  const { bulkIgnorePatterns } = await browser.storage.local.get({ bulkIgnorePatterns: [] });
  input.value = Array.isArray(bulkIgnorePatterns) ? bulkIgnorePatterns.join("\n") : "";
  input.disabled = save.disabled = false;
  content.querySelector("form").addEventListener("submit", async event => {
    event.preventDefault();
    input.disabled = save.disabled = true;
    try {
      const patterns = [...new Set(input.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
      await browser.storage.local.set({ bulkIgnorePatterns: patterns });
      input.value = patterns.join("\n");
      status.textContent = "Ignored sites saved.";
    } catch {
      status.textContent = "Could not save ignored sites.";
    } finally {
      input.disabled = save.disabled = false;
    }
  });
}

function renderDuplicateHost(host, groups, labels, move) {
  const item = element("li", "", "card");
  const header = element("header");
  const moveHost = button("Move all URLs for this domain", () => void move(host));
  moveHost.setAttribute("aria-label", `Move all duplicate URLs for ${host}`);
  header.append(element("h2", host), moveHost);
  const addresses = element("div", "", "addresses");
  for (const { url, copies } of groups) {
    const details = element("details");
    const copyList = element("ul");
    for (const tab of copies) {
      const copy = element("li");
      const location = `[${labels.get(tab.windowId) ?? "Window " + tab.windowId}, tab ${tab.index + 1}]`;
      copy.append(element("span", tabTitle(tab)), element("span", location, "tab-location"));
      copyList.append(copy);
    }
    details.append(element("summary", `${url} (${copies.length} copies)`), copyList);
    const moveUrl = button("Move this URL", () => void move(host, url));
    moveUrl.setAttribute("aria-label", `Move duplicates for ${url}`);
    const row = element("div", "", "duplicate-url");
    row.append(details, moveUrl);
    addresses.append(row);
  }
  item.append(header, addresses);
  return item;
}

async function showDuplicates() {
  useTemplate("duplicate-tool");
  const controls = content.querySelector("fieldset");
  const target = document.getElementById("target-window");
  const list = document.getElementById("duplicate-hosts");
  const moveAll = document.getElementById("move-all");
  const order = document.getElementById("duplicate-order");
  const amount = document.getElementById("duplicate-amount");
  const { groupDuplicateTabs } = await import(browser.runtime.getURL("duplicates.js"));

  async function refresh(message = "") {
    const { windows, tabs, titles, nicknames } = await windowSnapshot(true);
    const currentTarget = target.value;
    const labels = new Map();
    const options = [new Option("New window", "")];
    for (const [index, window] of windows.entries()) {
      const label = windowLabel(nicknames.get(window.id), `Window ${index + 1}`);
      labels.set(window.id, label);
      const option = new Option(nicknames.get(window.id) ? label : `${label} · ${titles.get(window.id) || "New tab"}`, window.id);
      options.push(option);
    }
    target.replaceChildren(...options);
    if (options.some(option => option.value === currentTarget)) target.value = currentTarget;
    const groups = groupDuplicateTabs(tabs);
    list.replaceChildren(...[...groups].sort(([a], [b]) => a.localeCompare(b))
      .map(([host, matches]) => renderDuplicateHost(host, matches, labels, move)));
    moveAll.disabled = !groups.size;
    status.textContent = message || (groups.size ? "" : "No duplicate tabs found.");
  }

  async function move(host, url = null) {
    controls.disabled = true;
    try {
      const result = await browser.runtime.sendMessage({
        action: "move", host, url, order: order.value, amount: amount.value,
        targetId: target.value === "" ? null : Number(target.value)
      });
      if (result.pending) status.textContent = result.message;
      else await refresh(result.message);
    } catch {
      status.textContent = "Could not move these duplicates. Refresh the list and try again.";
    } finally {
      controls.disabled = false;
    }
  }

  moveAll.addEventListener("click", () => void move(null));
  document.getElementById("refresh-duplicates").addEventListener("click", async () => {
    controls.disabled = true;
    try {
      await refresh();
    } catch {
      status.textContent = "Could not refresh duplicates.";
    } finally {
      controls.disabled = false;
    }
  });
  controls.disabled = true;
  await refresh();
  controls.disabled = false;
}

async function showSort() {
  const { options, message } = await browser.runtime.sendMessage({ action: "options" });
  if (!options) {
    status.textContent = message;
    return;
  }
  const list = element("div", "", "stack menu");
  for (const { id, title } of options) {
    list.append(button(title, async () => {
      for (const item of list.children) item.disabled = true;
      try {
        const result = await browser.runtime.sendMessage({ action: "sort", option: id });
        if (result.close) window.close();
        else status.textContent = result.message;
      } catch {
        status.textContent = "Could not sort tabs.";
      } finally {
        for (const item of list.children) item.disabled = false;
      }
    }));
  }
  content.append(list);
  list.firstElementChild?.focus();
}

async function showBookmarks() {
  const { folders, message } = await browser.runtime.sendMessage({ action: "options" });
  if (!folders) {
    status.textContent = message;
    return;
  }
  useTemplate("bookmark-tool");
  const select = document.getElementById("bookmark-folder");
  const existing = document.getElementById("archive-existing");
  const domain = document.getElementById("archive-domain");
  const date = document.getElementById("archive-date");
  const folderOnly = params.get("folderOnly") === "1";
  domain.hidden = date.hidden = folderOnly;
  status.textContent = message || (folderOnly && !folders.length ? "No existing folders are available here." : "");

  for (const folder of folders) select.add(new Option(folder.title || "Unnamed folder", folder.id));
  select.disabled = !folders.length;
  select.addEventListener("change", () => { existing.disabled = !select.value; });

  async function archive(mode) {
    select.disabled = existing.disabled = domain.disabled = date.disabled = true;
    try {
      const result = await browser.runtime.sendMessage({ action: "bookmark", mode, folderId: select.value });
      if (result.pending || (result.moved && !result.skipped)) {
        window.close();
      } else {
        status.textContent = result.message;
        // A partial archive may have closed the shortcut's original tab.
        if (result.moved) {
          const close = button("Close", () => window.close());
          content.replaceChildren(close);
          close.focus();
        }
      }
    } catch {
      status.textContent = "Could not move the tabs to bookmarks.";
    } finally {
      select.disabled = !folders.length;
      existing.disabled = !select.value;
      domain.disabled = date.disabled = false;
    }
  }

  existing.addEventListener("click", () => void archive("folder"));
  domain.addEventListener("click", () => void archive("domain"));
  date.addEventListener("click", () => void archive("date"));
  if (folders.length) select.focus();
  else if (!folderOnly) domain.focus();
  else content.append(button("Close", () => window.close()));
}

async function showConfirmation() {
  const info = await browser.runtime.sendMessage({ action: "details" });
  if (!info.count) {
    status.textContent = info.message;
    content.append(button("Close", () => window.close()));
    return;
  }
  const verb = info.bookmark ? "Bookmark and close" : "Move";
  status.textContent = `${verb} ${info.count} tabs? The limit is ${info.limit}.`;
  let answered = false;
  window.addEventListener("pagehide", () => {
    // When the user closes the window directly, release the saved snapshot if
    // Firefox still accepts messages from this page.
    if (!answered) void browser.runtime.sendMessage({ action: "cancel" }).catch(() => {});
  }, { once: true });
  const actions = element("div", "", "actions");
  const cancel = button("Cancel", async () => {
    answered = true;
    try {
      await browser.runtime.sendMessage({ action: "cancel" });
    } finally {
      window.close();
    }
  });
  const confirm = button(`${verb} all ${info.count}`, async () => {
    answered = true;
    cancel.disabled = confirm.disabled = true;
    try {
      const result = await browser.runtime.sendMessage({ action: "confirm" });
      status.textContent = result.message;
    } catch {
      status.textContent = "Could not complete the move. Check the original tabs before trying again.";
    }
    const close = button("Close", () => window.close());
    actions.replaceChildren(close);
    close.focus();
  });
  actions.append(cancel, confirm);
  content.append(actions);
  cancel.focus();
}

async function initializeTool() {
  const views = {
    nicknames: ["Window nicknames", showNicknames],
    ignored: ["Ignored sites", showIgnored],
    duplicates: ["Duplicate tabs", showDuplicates],
    sort: ["Sort Tabs", showSort],
    bookmarks: ["Move Tabs to Bookmarks", showBookmarks],
    confirm: ["Confirm bulk move", showConfirmation]
  };
  const view = params.get("view");
  if (!Object.hasOwn(views, view)) return;
  const [title, show] = views[view];
  document.title = document.getElementById("heading").textContent = title;
  try {
    await show();
  } catch {
    status.textContent = "Could not load this tool.";
  }
}

void initializeTool();
