# Tab Mover & Organizer

A Firefox extension for organizing tabs across windows, unloading tabs to free memory, and saving batches of tabs to bookmarks. Use the tab right-click menu for window and tab actions, or open the toolbar popup for settings, undo, and tools that work across windows.

## Features

| Feature | What you can do |
| --- | --- |
| Move tabs between windows | Move a tab, a selection, or an entire window’s tabs to the previous or next window. Moving forward from the last window opens a new one. Pick an existing window from the destination menu, or move tabs that share a domain or subdomain in the current window or across windows. |
| Name windows | Set or clear nicknames from the toolbar popup. Named destinations show a small ◆ and keep their nicknames when Firefox restores those windows after a restart. |
| Undo a move | Restore the last window move from the toolbar popup. Undo puts available tabs back in their original positions and can recreate a source window that closed. |
| Protect sites during bulk moves | Add hostname and URL patterns in **Ignored sites**. Use `*` as a wildcard, for example `*.example.com` or `https://example.net/private/*`. |
| Set a bulk move limit | The threshold starts at 50 tabs. Choose whether to ask before exceeding it, move only up to the threshold, or ignore it. **Ignore limit** is the default. |
| Review and move duplicates | Find exact-URL duplicates grouped by hostname. Move copies for one URL, one hostname, or all hostnames to an existing window or a new window. By default, the tool uses the same new window for subsequent moves until you close the Duplicate Tabs tool. Choose the first or last copy by window and tab position, or the oldest or newest by last-used time. Move one extra copy per URL or all extras while keeping one copy. **Last tab** is the default. |
| Unload tabs | Use Firefox’s native tab discard to unload the selected tab or tabs, tabs to the left, or other tabs in the window. Tabs remain in the tab bar and reload when opened. Enable the webpage right-click menu to see the unload actions there. |
| Sort tabs | Sort a selection or the current window by title, URL, domain, recent use, or loaded state. You can also reverse the current order. |
| Group tabs by site | Group selected tabs in the current window using Firefox’s native tab groups. This option is off by default and requires Firefox support for native tab groups. |
| Archive tabs to bookmarks | Use **Move Tabs to Bookmarks** in the tab right-click menu to save tabs into an existing folder, domain folders, or a date folder. Choose a folder with one click in the picker, or enable **List folders in right-click menu** to choose it directly in the right-click menu. Tabs close after saving by default. Enable **Keep tabs open after saving** to save bookmarks and leave the tabs open. Archiving is on by default and uses a **Tab Mover** parent and `yyyy-mm-dd` dates. You can choose a different parent or put folders directly in the Bookmarks Menu. An optional setting puts bookmarking first among Tab Mover’s actions and also shows it on webpages. |
| Adjust move and unload behavior | Choose whether to skip pinned tabs, follow moved tabs to their destination, unload tabs after moving, show move feedback, or enable the extension’s right-click menu on webpages. |

Duplicate scans, native grouping, and undo run on demand.

## Download and load in Firefox

The package on [GitHub Releases](https://github.com/Veatra/browser-ext-tabs-mover/releases/latest) is **unsigned**. Standard Firefox requires Mozilla’s signature for a permanent installation. To try the release temporarily in desktop Firefox:

1. Download the `-unsigned.xpi` file from the release’s **Assets**.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on**, then select the downloaded `.xpi`.

Firefox treats builds with the new extension ID as a separate add-on. Settings and window nicknames saved under the former ID stay with that installation.

Firefox removes temporary add-ons when it restarts. Pin the extension from Firefox’s Extensions menu for quick access to the toolbar popup.

## Keyboard shortcuts

| Action | Default shortcut |
| --- | --- |
| Move the active tab or selection to the previous window | `Alt+Shift+A` |
| Move the active tab or selection to the next window | `Alt+Shift+D` |
| Unload the active tab or selection | `Alt+Shift+Q` |
| Unload all other tabs in the current window | `Alt+Shift+W` |
| Open the toolbar popup | `Alt+Shift+M` |
| Open the Sort Tabs menu | Unassigned |
| Open the Move Tabs to Bookmarks menu | Unassigned |

To change or assign shortcuts, open `about:addons`, select the gear menu, and choose **Manage Extension Shortcuts**.
