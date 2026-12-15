/*
 * move-tools.test.cjs · 1.0.0
 * Regression tests for move rules and bookmark write failures. Run with node --test.
 * The Firefox APIs are stubbed here so the cases run without a browser profile.
 */

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function readSource(file) {
  return readFileSync(path.join(__dirname, "..", file), "utf8");
}

function makeTab(id, url, fields = {}) {
  return { id, url, title: `Tab ${id}`, windowId: 1, index: id - 1, incognito: false, ...fields };
}

function testContext(api = {}) {
  const session = new Map();
  const local = {};
  const plans = [];
  const opened = [];
  const tabs = [];
  const browser = {
    storage: {
      session: {
        async get(keys) {
          return Object.fromEntries([keys].flat().filter(key => session.has(key)).map(key => [key, session.get(key)]));
        },
        async set(values) { for (const [key, value] of Object.entries(values)) session.set(key, value); },
        async remove(key) { session.delete(key); }
      },
      local: { async get(defaults) { return { ...defaults, ...local }; } }
    },
    windows: {
      async get(id) { return { id, type: "normal", incognito: false }; },
      async create(params) { opened.push(params); }
    },
    tabs: { async query() { return tabs; } },
    runtime: { getURL(file) { return `moz-extension://test/${file}`; } },
    ...api
  };
  const globals = {
    browser, URL, URLSearchParams, crypto: { randomUUID },
    async reportMove() {},
    async moveTabs(candidates, targetId) {
      plans.push({ ids: Array.from(candidates, tab => tab.id), targetId });
      return { moved: candidates.length, reasons: [] };
    }
  };
  const context = vm.createContext(globals);
  for (const file of ["settings.js", "tab-utils.js", "move-operations.js", "bookmark-moves.js"]) {
    vm.runInContext(readSource(file), context, { filename: file });
  }
  const methods = vm.runInContext("({ createIgnoreMatcher, prepareMove, resolveConfirmation, archiveTabs, listBookmarkFolders, getWindowNicknames, saveWindowNickname })", context);
  return { ...methods, session, local, plans, opened, tabs };
}

test("wildcards distinguish exact hosts and case-sensitive paths", () => {
  const { createIgnoreMatcher } = testContext();
  const ignores = createIgnoreMatcher([
    "Example.test", "*.docs.test", "https://portal.test/Private/*", "cdn.test/assets/*",
    "https://whole.test", "https://homepage.test/", "cdn.test:8443/internal/*"
  ]);
  assert.equal(ignores("https://example.test/anything"), true);
  assert.equal(ignores("https://www.example.test/anything"), false);
  assert.equal(ignores("https://a.b.docs.test/anything"), true);
  assert.equal(ignores("https://docs.test/anything"), false);
  assert.equal(ignores("https://portal.test/Private/report"), true);
  assert.equal(ignores("https://portal.test/private/report"), false);
  assert.equal(ignores("https://cdn.test/assets/one.png"), true);
  assert.equal(ignores("https://cdn.test.other/assets/one.png"), false);
  assert.equal(ignores("https://whole.test/path"), true);
  assert.equal(ignores("http://whole.test/path"), false);
  assert.equal(ignores("https://homepage.test/path"), true);
  assert.equal(ignores("https://cdn.test:8443/assets/one.png"), true);
  assert.equal(ignores("https://cdn.test:8443/internal/one.png"), true);
  assert.equal(ignores("https://cdn.test:8444/internal/one.png"), false);
});

test("bulk caps count only eligible tabs and leave an explicit single-tab move available", async () => {
  const { prepareMove, plans } = testContext();
  const request = { type: "window", targetId: 2, incognito: false, bulk: true };
  const settings = { ignorePinnedMove: true, bulkIgnorePatterns: ["*.example.test"], bulkMoveMode: "limit", bulkMoveLimit: 2 };
  const protectedTab = makeTab(2, "https://mail.example.test/");
  const tabs = [
    makeTab(1, "https://docs.test/", { pinned: true }),
    protectedTab,
    makeTab(3, "https://docs.test/3", { windowId: 2 }),
    makeTab(4, "https://docs.test/4"),
    makeTab(5, "https://docs.test/5"),
    makeTab(6, "https://docs.test/6")
  ];
  const capped = await prepareMove(request, tabs, settings);
  assert.deepEqual(plans[0], { ids: [4, 5], targetId: 2 });
  assert.match(capped.message, /matched ignored sites.*limit of 2/);
  await prepareMove({ ...request, bulk: false }, [protectedTab], settings);
  assert.deepEqual(plans[1], { ids: [2], targetId: 2 });
});

test("confirmation is single-use and excludes tabs that navigated or moved while pending", async () => {
  const { prepareMove, resolveConfirmation, plans, local, tabs, opened } = testContext();
  const request = { type: "window", targetId: 2, incognito: false, bulk: true };
  Object.assign(local, { bulkMoveLimit: 1, bulkMoveMode: "confirm" });
  tabs.push(
    makeTab(1, "https://one.test/"),
    makeTab(2, "https://two.test/"),
    makeTab(3, "https://three.test/"),
    makeTab(4, "https://four.test/")
  );
  const pending = await prepareMove(request, tabs, local);
  assert.equal(pending.pending, true);
  assert.deepEqual(plans, []);
  const token = new URL(opened[0].url).searchParams.get("token");
  tabs[1].url = "https://new.test/";
  tabs[2].windowId = 3;
  const result = await resolveConfirmation(false, token, "confirm");
  assert.deepEqual(plans, [{ ids: [1, 4], targetId: 2 }]);
  assert.equal(result.skipped, 2);
  assert.match(result.message, /2 tabs changed/);
  const retry = await resolveConfirmation(false, token, "confirm");
  assert.match(retry.message, /expired/);
  assert.equal(plans.length, 1);
});

test("duplicate picking compares exact URLs and keeps one copy even in all mode", async () => {
  const source = Buffer.from(readSource("duplicates.js")).toString("base64");
  const { groupDuplicateTabs, pickDuplicateTabs } = await import(`data:text/javascript;base64,${source}`);
  const url = "https://docs.test/path";
  const groups = groupDuplicateTabs([
    makeTab(1, url, { lastAccessed: 20 }),
    makeTab(2, url, { lastAccessed: 30 }),
    makeTab(3, url, { index: 0, windowId: 2, lastAccessed: 10 }),
    makeTab(4, url + "#fragment"),
    makeTab(5, "https://mail.docs.test/path")
  ]);
  assert.deepEqual([...groups.keys()], ["docs.test"]);
  const set = groups.get("docs.test");
  assert.equal(pickDuplicateTabs(set, "last", "one")[0].id, 3);
  assert.equal(pickDuplicateTabs(set, "newest", "one")[0].id, 2);
  assert.deepEqual(pickDuplicateTabs(set, "first", "all").map(tab => tab.id), [1, 2]);
  assert.deepEqual(pickDuplicateTabs(set, "oldest", "all").map(tab => tab.id), [3, 1]);
  const tied = groupDuplicateTabs([
    makeTab(7, url, { windowId: 2, lastAccessed: 20 }),
    makeTab(6, url, { lastAccessed: 20 })
  ]).get("docs.test");
  assert.equal(pickDuplicateTabs(tied, "oldest", "one")[0].id, 6);
  assert.equal(pickDuplicateTabs(tied, "newest", "one")[0].id, 7);

  const { prepareMove, plans } = testContext();
  const request = { type: "window", targetId: 2, incognito: false, bulk: true };
  const skipped = await prepareMove(request, pickDuplicateTabs(set, "last", "one"), {});
  assert.equal(skipped.skipped, 1);
  assert.match(skipped.message, /already in destination/);
  assert.deepEqual(plans, []);
  await prepareMove(request, pickDuplicateTabs(set, "last", "all"), {});
  assert.deepEqual(plans, [{ ids: [2], targetId: 2 }]);
});

test("bookmark moves close only saved tabs and reuse links after an unsuccessful close", async () => {
  const unsaved = makeTab(1, "https://unsaved.test/");
  const saved = makeTab(2, "https://saved.test/");
  const closed = [];
  const menu = "menu________";
  const folder = { id: "archive", type: "folder", title: "Archive" };
  const links = [];
  let closeFails = true;
  const { archiveTabs, listBookmarkFolders } = testContext({
    bookmarks: {
      async getChildren(id) {
        return id === menu ? [folder] : links;
      },
      async create(value) {
        if (value.url === unsaved.url) throw new Error("Write failed");
        links.push({ id: "saved", ...value });
      }
    },
    tabs: {
      async get(id) { return id === 1 ? unsaved : saved; },
      async remove(id) {
        if (closeFails) throw new Error("Close failed");
        closed.push(id);
      }
    }
  });
  const settings = { bookmarkMovesEnabled: true, bookmarkUseParent: false };
  const request = { mode: "folder", folderId: folder.id };
  assert.equal((await listBookmarkFolders(settings))[0].id, folder.id);
  const first = await archiveTabs([unsaved, saved], request, settings);
  assert.equal(first.moved, 0);
  assert.equal(links.length, 1);
  closeFails = false;
  const retried = await archiveTabs([unsaved, saved], request, settings);
  assert.equal(retried.moved, 1);
  assert.equal(links.length, 1);
  assert.deepEqual(closed, [2]);
});

test("the selected bookmark parent is a usable destination when it has no child folders", async () => {
  const parent = { id: "parent", type: "folder", title: "Archive" };
  const child = { id: "child", type: "folder", title: "Reading" };
  const tab = makeTab(1, "https://docs.test/");
  const children = [];
  const saved = [];
  const closed = [];
  const { archiveTabs, listBookmarkFolders } = testContext({
    bookmarks: {
      async get(id) { return id === parent.id ? [parent] : []; },
      async getChildren() { return children; },
      async create(bookmark) { saved.push({ ...bookmark }); },
    },
    tabs: {
      async get() { return tab; },
      async remove(id) { closed.push(id); }
    }
  });
  const settings = { bookmarkMovesEnabled: true, bookmarkUseParent: true, bookmarkParentId: parent.id };
  const displayedIds = async () => Array.from(await listBookmarkFolders(settings), folder => folder.id);
  assert.deepEqual(await displayedIds(), [parent.id]);
  assert.equal((await archiveTabs([tab], { mode: "folder", folderId: parent.id }, settings)).moved, 1);
  assert.deepEqual(saved, [{ title: tab.title, url: tab.url, parentId: parent.id }]);
  assert.deepEqual(closed, [tab.id]);
  children.push(child);
  assert.deepEqual(await displayedIds(), [child.id]);
});

test("window nickname migration stays scoped to live windows and clearing removes the value", async () => {
  const values = new Map([[2, "Already saved"]]);
  const { getWindowNicknames, saveWindowNickname, session } = testContext({
    sessions: {
      async getWindowValue(id) { return values.get(id); },
      async setWindowValue(id, key, value) { values.set(id, value); },
      async removeWindowValue(id) { values.delete(id); }
    }
  });
  session.set("windowNickname:1", "Migrated");
  session.set("windowNickname:2", "Older name");
  const nicknames = await getWindowNicknames([{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.equal(nicknames.get(1), "Migrated");
  assert.equal(nicknames.get(2), "Already saved");
  assert.equal(nicknames.get(3), undefined);
  assert.equal(values.get(1), "Migrated");
  await saveWindowNickname(2, "");
  assert.equal((await getWindowNicknames([{ id: 2 }])).get(2), undefined);
});

test("keeping tabs open saves bookmarks without removing the tabs", async () => {
  const tab = makeTab(1, "https://docs.test/");
  const folder = { id: "archive", type: "folder", title: "Archive" };
  const saved = [];
  const closed = [];
  const { archiveTabs } = testContext({
    bookmarks: {
      async getChildren(id) { return id === "menu________" ? [folder] : []; },
      async create(bookmark) { saved.push(bookmark.url); }
    },
    tabs: {
      async get() { return tab; },
      async remove(id) { closed.push(id); }
    }
  });
  const result = await archiveTabs([tab], { mode: "folder", folderId: folder.id }, {
    bookmarkMovesEnabled: true, bookmarkUseParent: false, bookmarkKeepTabsOpen: true
  });
  assert.equal(result.moved, 1);
  assert.deepEqual(saved, [tab.url]);
  assert.deepEqual(closed, []);
});

test("bookmark confirmation cannot close tabs after the keep-open setting changes", async () => {
  const { prepareMove, resolveConfirmation, opened, local } = testContext();
  Object.assign(local, { bulkMoveLimit: 1, bulkMoveMode: "confirm", bookmarkKeepTabsOpen: true });
  const request = { type: "bookmark", mode: "folder", folderId: "archive", incognito: false, bulk: true };
  const tabs = [makeTab(1, "https://one.test/"), makeTab(2, "https://two.test/")];
  const pending = await prepareMove(request, tabs, local);
  assert.equal(pending.pending, true);
  const token = new URL(opened[0].url).searchParams.get("token");
  assert.equal((await resolveConfirmation(false, token, "details")).keepTabsOpen, true);
  local.bookmarkKeepTabsOpen = false;
  assert.match((await resolveConfirmation(false, token, "confirm")).message, /Keep tabs open setting changed/);
});
