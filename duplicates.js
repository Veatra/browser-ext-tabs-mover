/*
 * duplicates.js · 1.0.0
 * Groups a fresh snapshot of tabs by exact URL and selects extra copies to move.
 * Loaded on demand by the duplicate tool. No tab tracking is needed.
 */

function comparePosition(a, b) {
  return a.windowId - b.windowId || a.index - b.index;
}

export function groupDuplicateTabs(tabs) {
  const byUrl = new Map();
  for (const tab of tabs) {
    if (!tab.url) continue;
    if (!byUrl.has(tab.url)) byUrl.set(tab.url, []);
    byUrl.get(tab.url).push(tab);
  }
  const byHost = new Map();
  for (const [url, copies] of byUrl) {
    if (copies.length < 2) continue;
    let host;
    try {
      const parsed = new URL(url);
      host = parsed.hostname || parsed.protocol;
    } catch {
      continue;
    }
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push({ url, copies: copies.sort(comparePosition) });
  }
  return byHost;
}

// Select the requested copies before applying move rules. A protected copy or
// a copy already in the destination must not be replaced by the one meant to stay.
export function pickDuplicateTabs(groups, order, amount) {
  // Groups are already in window and tab order. Only last-access ranking
  // needs a separate comparison, with position used to break ties.
  if (order === "first") {
    return groups.flatMap(({ copies }) => copies.slice(0, amount === "all" ? -1 : 1));
  }
  if (order === "last") {
    return groups.flatMap(({ copies }) => copies.slice(amount === "all" ? 1 : -1).reverse());
  }
  const compare = order === "oldest"
    ? (a, b) => (a.lastAccessed ?? 0) - (b.lastAccessed ?? 0) || comparePosition(a, b)
    : (a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0) || comparePosition(b, a);
  if (amount === "one") {
    return groups.map(({ copies }) => copies.reduce((best, tab) => compare(tab, best) < 0 ? tab : best));
  }
  return groups.flatMap(({ copies }) => [...copies].sort(compare).slice(0, -1));
}
