/*
 * move-operations.js · 1.0.0
 * Applies shared move rules and keeps the last successful window move undoable.
 * The Firefox event page can unload between actions. Session storage keeps one
 * undo record and one pending confirmation per browsing context.
 */

let moveQueue = Promise.resolve();

function queueMove(action) {
  const operation = moveQueue.then(action);
  moveQueue = operation.catch(() => {});
  return operation;
}

function moveStorageKey(name, incognito) {
  return `${name}:${incognito ? "private" : "normal"}`;
}

function moveCandidates(tabs, request, settings) {
  const ignoredSite = createIgnoreMatcher(request.bulk ? settings.bulkIgnorePatterns : []);
  let alreadyThere = 0;
  let pinned = 0;
  let ignored = 0;
  const eligible = tabs.filter(tab => {
    if (!Number.isInteger(tab.id) || tab.incognito !== request.incognito) return false;
    if (tab.windowId === request.targetId) {
      alreadyThere++;
      return false;
    }
    if (settings.ignorePinnedMove && tab.pinned) {
      pinned++;
      return false;
    }
    if (ignoredSite(tab.url)) {
      ignored++;
      return false;
    }
    return true;
  });
  const reasons = [];
  if (alreadyThere) reasons.push(`${alreadyThere} already in destination.`);
  if (pinned) reasons.push(`${pinned} pinned.`);
  if (ignored) reasons.push(`${ignored} matched ignored sites.`);
  return { eligible, reasons };
}

function windowMove(anchor, tabs, targetId, settings, bulk = tabs.length > 1) {
  return prepareMove({ type: "window", targetId, bulk, incognito: anchor.incognito }, tabs, settings);
}

const DUPLICATE_DESTINATION = "duplicateDestination";

async function reusableDestination(toolTabId, incognito) {
  // Tie the destination to the open tool tab, including while a confirmation
  // dialog is waiting. A closed destination is replaced on the next move.
  const saved = await browser.sessions.getTabValue(toolTabId, DUPLICATE_DESTINATION).catch(() => undefined);
  if (saved?.toolTabId !== toolTabId) return null;
  const window = await browser.windows.get(saved.windowId).catch(() => null);
  return window?.type === "normal" && window.incognito === incognito ? window.id : null;
}

// Plans contain tab snapshots only when confirmation is needed. The queue is
// released while the confirmation window is open so it never blocks later moves.
async function prepareMove(request, tabs, settings, confirmed = false) {
  if (request.reuseForTab !== undefined) {
    request = { ...request, targetId: await reusableDestination(request.reuseForTab, request.incognito) };
  }
  const { eligible, reasons } = moveCandidates(tabs, request, settings);
  const limit = validMoveLimit(settings.bulkMoveLimit) ? settings.bulkMoveLimit : DEFAULT_SETTINGS.bulkMoveLimit;
  let candidates = eligible;
  if (eligible.length > limit && !confirmed) {
    if (settings.bulkMoveMode === "confirm") {
      const key = moveStorageKey("confirmMove", request.incognito);
      const token = crypto.randomUUID();
      const pending = {
        token, request, limit,
        keepTabsOpen: request.type === "bookmark" && settings.bookmarkKeepTabsOpen === true,
        tabs: eligible.map(({ id, windowId, url }) => ({ id, windowId, url }))
      };
      await browser.storage.session.set({ [key]: pending });
      try {
        await openTool("confirm", request.incognito, { token });
      } catch (error) {
        await browser.storage.session.remove(key);
        throw error;
      }
      return { message: "Move confirmation opened.", pending: true };
    }
    if (settings.bulkMoveMode === "limit") {
      candidates = eligible.slice(0, limit);
      reasons.push(`Move limit of ${limit} reached.`);
    }
  }

  let outcome = { moved: 0, reasons: [] };
  if (candidates.length) {
    if (request.type === "bookmark") {
      outcome = await archiveTabs(candidates, request, settings);
    } else if (request.targetId === null) {
      outcome = await moveToNewWindow(candidates, request.incognito, settings);
      if (outcome.moved && request.reuseForTab !== undefined) {
        try {
          await browser.sessions.setTabValue(request.reuseForTab, DUPLICATE_DESTINATION, {
            toolTabId: request.reuseForTab, windowId: outcome.targetId
          });
        } catch {
          reasons.push("Could not save this window for reuse.");
        }
      }
    } else {
      const target = await browser.windows.get(request.targetId);
      if (target.type !== "normal" || target.incognito !== request.incognito) {
        throw new Error("Choose a compatible browser window.");
      }
      outcome = await moveTabs(candidates, target.id, settings);
    }
  }
  let action = "moved";
  if (request.type === "bookmark") action = settings.bookmarkKeepTabsOpen ? "bookmarked" : "bookmarked and closed";
  const skipped = tabs.length - outcome.moved;
  const message = [
    `${outcome.moved} ${action}, ${skipped} skipped.`,
    ...reasons, ...outcome.reasons
  ].join(" ");
  await reportMove(settings, message);
  return { moved: outcome.moved, skipped, message };
}

async function resolveConfirmation(incognito, token, action) {
  const key = moveStorageKey("confirmMove", incognito);
  const { [key]: pending } = await browser.storage.session.get(key);
  if (!pending || pending.token !== token) return { message: "This confirmation has expired." };
  if (action === "details") {
    return {
      count: pending.tabs.length, limit: pending.limit,
      bookmark: pending.request.type === "bookmark", keepTabsOpen: pending.keepTabsOpen
    };
  }
  await browser.storage.session.remove(key);
  if (action === "cancel") return { cancelled: true };

  // Tabs can close, navigate, or change windows while the user is deciding.
  // Never apply confirmation to a different page or add new tabs to the batch.
  const [settings, live] = await Promise.all([
    browser.storage.local.get(DEFAULT_SETTINGS),
    browser.tabs.query({})
  ]);
  if (pending.request.type === "bookmark" && !settings.bookmarkMovesEnabled) {
    return { message: "Bookmark moves are disabled." };
  }
  if (pending.request.type === "bookmark" &&
      Boolean(pending.keepTabsOpen) !== Boolean(settings.bookmarkKeepTabsOpen)) {
    return { message: "The Keep tabs open setting changed. Start the bookmark move again." };
  }
  const positions = new Map(live.map(tab => [tab.id, tab]));
  const tabs = pending.tabs.flatMap(snapshot => {
    const tab = positions.get(snapshot.id);
    return tab?.windowId === snapshot.windowId && tab.url === snapshot.url ? [tab] : [];
  });
  const result = await prepareMove(pending.request, tabs, settings, true);
  const changed = pending.tabs.length - tabs.length;
  if (changed) {
    result.skipped += changed;
    result.message += ` ${changed} tabs changed or closed during confirmation.`;
  }
  return result;
}

async function rememberWindowMove(originals, destination, moved, nicknames) {
  if (!moved.size) return true;
  const key = moveStorageKey("undoMove", originals[0].incognito);
  const tabs = originals.filter(tab => moved.has(tab.id))
    .map(({ id, windowId, index, active }) => ({ id, windowId, index, active }));
  try {
    const sourceNicknames = Object.fromEntries([...nicknames].filter(([, name]) => name));
    await browser.storage.session.set({ [key]: { destination, tabs, sourceNicknames } });
    return true;
  } catch {
    // A prior action should not be offered as the undo of a newer move.
    await browser.storage.session.remove(key).catch(() => {});
    return false;
  }
}

// Undo works with live tab IDs only. It avoids pulling back tabs the user moved
// elsewhere and recreates an original window if its last tab had closed it.
async function undoWindowMove(incognito) {
  const key = moveStorageKey("undoMove", incognito);
  const { [key]: record } = await browser.storage.session.get(key);
  if (!record) return { message: "No window move to undo this session." };

  const windows = await browser.windows.getAll(NORMAL_WINDOWS);
  const compatible = new Set(windows.filter(window => window.incognito === incognito).map(window => window.id));
  const destinationTabs = compatible.has(record.destination)
    ? await browser.tabs.query({ windowId: record.destination }) : [];
  const available = new Set(destinationTabs.map(tab => tab.id));
  const byOrigin = new Map();
  for (const original of record.tabs) {
    if (!available.has(original.id)) continue;
    if (!byOrigin.has(original.windowId)) byOrigin.set(original.windowId, []);
    byOrigin.get(original.windowId).push(original);
  }

  const previous = await browser.windows.getLastFocused();
  let restored = 0;
  const remaining = [];
  for (const [windowId, originals] of byOrigin) {
    try {
      const result = await restoreOriginalWindow(
        originals, compatible.has(windowId) ? windowId : undefined, record.destination, incognito, previous.id,
        record.sourceNicknames?.[windowId]
      );
      restored += result.restored;
      remaining.push(...result.remaining);
    } catch {
      remaining.push(...originals);
    }
  }

  if (remaining.length) await browser.storage.session.set({ [key]: { ...record, tabs: remaining } });
  else await browser.storage.session.remove(key);
  const skipped = record.tabs.length - restored;
  const retry = remaining.length ? ` You can retry ${remaining.length}.` : "";
  return { message: `${restored} restored, ${skipped} unavailable or skipped.${retry}` };
}

async function restoreOriginalWindow(originals, windowId, fromId, incognito, previousId, nickname) {
  const created = windowId === undefined ? await createBlankWindow(incognito, false) : null;
  const targetId = created?.id ?? windowId;
  const moved = new Map();
  const candidates = [];
  const remaining = [];
  try {
    let count = 0;
    let pinned = 0;
    if (!created) {
      const current = await browser.tabs.query({ windowId: targetId });
      count = current.length;
      pinned = current.filter(tab => tab.pinned).length;
    } else {
      count = created.tabs?.length ?? 1;
    }

    for (const original of originals.sort((a, b) => a.index - b.index)) {
      try {
        const tab = await browser.tabs.get(original.id);
        if (tab.windowId !== fromId || tab.incognito !== incognito) continue;
        // Tabs may have closed from the original window since the move. Keep the
        // restored index within its current pinned or unpinned section.
        const index = tab.pinned ? Math.min(original.index, pinned) :
          Math.max(pinned, Math.min(original.index, count));
        const [returned] = await moveBatch([tab], { windowId: targetId, index });
        if (!returned) {
          remaining.push(original);
          continue;
        }
        count++;
        if (tab.pinned) pinned++;
        moved.set(returned.id, returned);
        candidates.push({ ...tab, active: original.active });
      } catch {
        remaining.push(original);
      }
    }
    await preserveUnloaded(candidates, moved, targetId, false);
  } finally {
    if (created) {
      // If the original source window had closed, retain its replacement for a
      // second attempt at any tabs Firefox could only partially restore.
      const active = candidates.find(tab => tab.active && !tab.discarded);
      await finishBlankWindow(created, active ? [active] : candidates, moved, false, previousId);
      if (moved.size && nickname) {
        try {
          await saveWindowNickname(targetId, nickname);
        } catch {
          console.warn("Could not restore the window nickname");
        }
      }
    }
  }
  return {
    restored: moved.size,
    remaining: created && moved.size ? remaining.map(tab => ({ ...tab, windowId: targetId })) : remaining
  };
}
