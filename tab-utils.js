/*
 * tab-utils.js · 1.0.0
 * Shared tab, window, and site-pattern helpers for the background and toolbar tools.
 * Firefox session restore keeps nicknames attached to their windows across restarts.
 */

const NORMAL_WINDOWS = { windowTypes: ["normal"] };

function getHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// Keep the existing domain grouping heuristic, including common suffixes such as co.uk.
function getBaseDomain(hostname) {
  const parts = hostname.split(".");
  if (parts.length <= 2 || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname)) return hostname;
  const suffix = parts.at(-1);
  const secondLevel = parts.at(-2);
  return parts.slice(suffix.length === 2 && secondLevel.length <= 3 ? -3 : -2).join(".");
}

function tabTitle(tab) {
  return tab?.title?.trim() || tab?.url || "New tab";
}

const WINDOW_NICKNAME = "nickname";

function legacyNicknameKey(id) {
  return `windowNickname:${id}`;
}

async function saveWindowNickname(id, nickname) {
  if (nickname) {
    await browser.sessions.setWindowValue(id, WINDOW_NICKNAME, nickname);
  } else {
    // Drop the legacy value first so a cleared nickname cannot be migrated again.
    await browser.storage.session.remove(legacyNicknameKey(id));
    await browser.sessions.removeWindowValue(id, WINDOW_NICKNAME);
  }
}

async function getWindowNicknames(windows) {
  if (!windows.length) return new Map();
  const legacy = await browser.storage.session.get(windows.map(({ id }) => legacyNicknameKey(id)));
  const entries = await Promise.all(windows.map(async ({ id }) => {
    const key = legacyNicknameKey(id);
    const previous = legacy[key];
    try {
      const nickname = await browser.sessions.getWindowValue(id, WINDOW_NICKNAME);
      if (nickname !== undefined || !previous) return [id, nickname];
      // Migrate only live window IDs from older builds. Session restore owns the
      // new value, so a fresh window cannot inherit another window's nickname.
      await saveWindowNickname(id, previous);
      await browser.storage.session.remove(key);
    } catch {
      // A window can close while the destination menu is being populated.
    }
    return [id, previous];
  }));
  return new Map(entries);
}

function windowLabel(nickname, fallback) {
  return nickname ? `◆ ${nickname}` : fallback;
}

function safeMenuTitle(title) {
  return title.slice(0, 100).replaceAll("&", "&&").replaceAll("%s", "% s");
}

// A hostname or scheme and hostname covers every path on that site. Rules
// with an explicit path compare that part of the URL case-sensitively.
function createIgnoreMatcher(patterns) {
  const rules = (Array.isArray(patterns) ? patterns : [])
    .filter(pattern => typeof pattern === "string" && pattern.trim())
    .map(pattern => {
      const value = pattern.trim();
      const authority = value.match(/^(?:[^/]*:\/\/)?[^/?#]*/)[0];
      // A pasted homepage URL often includes a trailing slash.
      const suffix = value.slice(authority.length);
      const tail = suffix === "/" ? "" : suffix;
      return {
        full: authority.includes("://"),
        withPath: Boolean(tail),
        withPort: !authority.includes("://") && authority.includes(":"),
        parts: (authority.toLowerCase() + tail).split(/\*+/)
      };
    });

  return value => {
    if (!rules.length || !value) return false;
    let url;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    return rules.some(({ full, withPath, withPort, parts }) => {
      if (full) {
        const text = withPath ? url.href : `${url.protocol}//${url.host}`;
        return matchesWildcard(text, parts);
      }
      if (!url.hostname) return false;
      const host = withPort ? url.host : url.hostname;
      const text = withPath ? host + url.pathname + url.search + url.hash : host;
      return matchesWildcard(text, parts);
    });
  };
}

function matchesWildcard(text, parts) {
  if (parts.length === 1) return text === parts[0];
  const prefix = parts[0];
  const suffix = parts.at(-1);
  const end = text.length - suffix.length;
  if (!text.startsWith(prefix) || !text.endsWith(suffix) || prefix.length > end) return false;

  // Match literal pieces in order to avoid regex backtracking on user-entered rules.
  let start = prefix.length;
  for (let part = 1; part < parts.length - 1; part++) {
    const piece = parts[part];
    const index = text.indexOf(piece, start);
    if (index < 0 || index + piece.length > end) return false;
    start = index + piece.length;
  }
  return true;
}

function openTool(view, incognito, query = {}) {
  const url = new URL(browser.runtime.getURL("tools.html"));
  url.search = new URLSearchParams({ view, ...query });
  const sizes = {
    nicknames: [490, 460],
    ignored: [470, 380],
    duplicates: [820, 690],
    sort: [310, 460],
    bookmarks: [390, 440],
    confirm: [380, 260]
  };
  const [width, height] = sizes[view];
  return browser.windows.create({ url: url.href, incognito, type: "popup", width, height });
}
