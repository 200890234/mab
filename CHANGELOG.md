# Changelog

## v1.7.3

### Fixes
- Fixed F5 / Ctrl+R appearing dead on pages that guard unload with `beforeunload` (for example ComfyUI with an unsaved workflow): Electron silently blocked the reload without showing any prompt. A browser-like "Leave site?" confirmation is now shown, and the page reloads only after the user confirms.
- Reload shortcuts now also work while focus is in the sidebar or toolbar, reloading the active page.

## v1.7.2

### Improvements
- Content pages now reload with `F5` / `Ctrl+R`, and force-reload (bypassing the cache) with `Ctrl+Shift+R` / `Ctrl+F5`. Electron ships no browser refresh shortcut, so pages previously had none. A renderer-side fallback covers pages that consume the key before the main-process handler (e.g. ComfyUI).
- The intro video is reachable from `Help > Watch Intro Video` and from the About dialog; both open it in the system browser, since embedded playback would require Widevine.
- New profiles see a one-time "watch the intro video" hint in the sidebar. Watching or dismissing it stores `introSeen` in `config.json` and it never appears again.
- Both READMEs now embed the intro video right below the description.

## v1.7.1

### Improvements
- Bookmarks can now be organized into single-level groups ("folders"). A `📁 Groups` button pinned to the left of the bookmark row lists every group; hovering a group cascades into its bookmarks, and each bookmark cascades into open/focus, close tab, edit and remove. Nothing changes for existing profiles: bookmarks without a group stay pinned in the row exactly as before, and older `sessions.json` files are read as fully ungrouped.
- The new-bookmark form (`+`) gained a group selector, so a bookmark can be created straight into a group. Editing an existing bookmark pre-fills its current group and lets you move it.
- Group names are entered in a small dedicated window (create / rename). Groups can be renamed or deleted from the group menu; deleting a group returns its bookmarks to the ungrouped row instead of removing them.

### Fixes
- Fixed the bookmark context menu appearing towards the bottom-right corner on non-maximized windows.
- Fixed a tab opened from a grouped bookmark having no close entry: the group menu now offers `Close Tab` for open bookmarks.

## v1.7.0

### Bookmark password lock (opt-in)
- A single global password (scrypt hash + salt stored in `config.json`) can protect individual toolbar bookmarks: right-click a bookmark → `Require Password`, or click it without a password first to open the setup window.
- Opening a protected bookmark asks for the password; protected tabs are never restored into view while locked, not even after a restart.
- The app re-locks itself after idle time, when MAB stays in the background, when protected tabs are in the background, on OS lock/suspend, via `File > Lock Now`, on restart and when a protected tab is closed.
- Unlock state is tracked per bookmark: unlocking one protected bookmark never unlocks another.
- Locking never destroys pages — unlocking resumes exactly where you left off.
- Removing protection (per bookmark or globally) requires the current password. Forgetting it means editing `config.json`; everything else keeps working and nothing is lost.
- Its UI strings are intentionally English-only, independent of the UI language.

### Focus mode
- `Shift+F11` switches a distraction-free full-screen mode (sidebar and toolbar hidden, page fills the window); `Esc` leaves it. Plain `F11` is reserved by Chromium's own fullscreen shortcut.
- The find bar moves to the top edge in focus mode.

### Downloads
- Page downloads are now tracked: Chromium's own save dialog is kept (exactly one prompt), and every download appears in a new downloads window (`⤓` in the toolbar) with live progress, cancel, open and show-in-folder.
- Download history persists across restarts in `downloads.json`; entries interrupted by an exit are restored as interrupted. Names follow the file you actually saved.

### Page context menu
- Right-clicking a link now offers `Copy Link Address` and `Open Link in New Tab`; right-clicking an image offers `Copy Image Address`. The existing menu (back/forward/reload/copy/paste, devtools, `Copy page URL`, pronunciation/read-aloud) is unchanged.

### UI and layout
- The top-bar language toggle is hidden; language switching stays in the settings panel (it is a low-frequency action).
- Toolbar labels are 13px with line-height 1.4, so descenders (`g`, `p`, `y`) are no longer clipped.
- Re-layout after full-screen transitions and after a resize drag settles, then nudge the window 1px so Windows refreshes the right/bottom resize handles.
- Configuration backups: `.bak` plus dated archives (10 kept) for sessions and services.

## v1.6.10
- Removing a service in `Manage AI Services` now always asks for confirmation. Previously the dialog only appeared when the service had open sessions, so a single click could delete a service by accident. The dialog defaults to Cancel and follows the UI language.

## v1.6.9
- Fixed the Manage AI Services window being blank in installed builds: `tools.html` and `tools-preload.js` were missing from the electron-builder `files` whitelist, so the packaged app could not load the management window. Running from source was unaffected.

## v1.6.8
- Fixed sessions being lost when the app was closed and reopened later: renderer processes left running after the window closed could still trigger a navigation-triggered save, overwriting `sessions.json` with an empty tab list.
- Any state write is now refused once the window starts closing (and whenever no views are mounted). On close, every content view, child view and floating window is destroyed and the process exits cleanly on Windows, so no MAB processes linger in Task Manager.
- A `sessions.json.bak` copy is kept before every save; an empty or corrupt `sessions.json` is automatically restored from that backup on the next launch.
- Added a per-userData single-instance lock: launching MAB twice (e.g. auto-start plus a manual double-click of the installed version) now focuses the existing window instead of starting a second instance that would overwrite the shared state. Isolated `MAB_USER_DATA` instances can still run side by side.

## v1.6.7
- Fresh installs now start with one ChatGPT session and one Gemini session (previously two Gemini and one DeepSeek), which shows service isolation more clearly with a tidier initial sidebar. Existing profiles keep their tabs.

## v1.6.6
- Added Microsoft Copilot to the built-in service list, between Gemini and Claude, pointing at `https://copilot.microsoft.com`.
- The built-in seeds only apply to new or reset profiles; existing profiles keep their own list and order. Add Copilot from `Manage AI Services` if it is not there yet.

## v1.6.5
- Added optional sponsorship entry points: `Help > About` now offers a Sponsor button that opens the project's Afdian page, both READMEs gained a Support section, and `.github/FUNDING.yml` enables GitHub's Sponsor button. The project stays MIT-licensed and no features are gated behind sponsorship.

## v1.6.4
- Isolated instances (`MAB_USER_DATA`) now mark their window title with a `(Demo)` prefix, so a demo/guest instance can run side by side with the normal one and be targeted precisely (for example by an AutoHotkey launcher) without touching real data.

## v1.6.3
- Added an optional `MAB_USER_DATA` environment variable: it runs MAB with a completely separate profile (sessions, login state, bookmarks, services and caches) while leaving the normal userData untouched. Useful for demos, testing or a guest profile — delete the directory to reset that instance.
- Documented the isolated-instance workflow in both READMEs.

## v1.6.2
- Fixed the find bar not re-running the current query after switching sessions: the active query was never recorded, so the re-search introduced in v1.6.1 silently did nothing.
- Updated both READMEs (EN/ZH): the feature list now reflects the current product (bookmarks, configurable services, in-page search, pronunciation, themes, cache cleanup, system proxy, update check), the Settings table is complete, and the settings entry location is corrected.

## v1.6.1
- Fixed Ctrl+F being captured system-wide: in-page search no longer uses a global hotkey, which could hijack Ctrl+F from every other application when focus tracking slipped and kept affecting the system while a leftover process was alive. It is now handled per view via `before-input-event` and can never touch other software.
- Fixed the find bar disappearing after switching sessions: the newly activated content view was raised above it; the bar is now re-raised, stays visible and re-runs the last query on the new page.
- Pressing Ctrl+F while the find bar is focused now re-selects the existing query; the shortcut also works with focus in the sidebar or the toolbar URL box (searching the active page).
- The find bar now targets the view that actually fired the shortcut, covering startup and view-switch timing.

## v1.6.0
- Added a user-configurable AI service list: the sidebar entries are no longer hardcoded and live in `services.json` inside the user data directory as the single source of truth (seeded with the 7 built-in services on first launch).
- Added a management window (`Settings > Manage AI Services…`): add, rename, edit URLs, remove and drag-to-reorder services; every change applies immediately to the sidebar and the `File > New Session` menu.
- Removing a service that still has open sessions asks for confirmation first: its tabs disappear on the next launch, while its login data stays on disk and remains cleanable in `Settings > Cache`.
- Added `File > Open services.json` for manual editing of the configuration; external edits are picked up live (fs.watch), no restart needed.
- Automatically migrates the earlier `tools.json` configuration to the new `services.json` name.
- Settings panel improvements: the panel now collapses when the mouse moves off it (with a 300ms grace period), when the sidebar loses focus (clicking an AI page, the toolbar, or another app), and on `Esc` — no second click on the gear icon needed.

## v1.5.1
- Added toolbar bookmarks ("favorites"): persistent shortcuts for frequently visited sites such as daily check-in pages. Each bookmark gets a dedicated partition, so its login state survives closing the tab — open the site, check in, close the tab, and you are still logged in the next day. Bookmarks are managed from a right-click menu (open/close tab, edit name & URL, remove), can be reordered by drag & drop, and the row scrolls horizontally when they overflow it.
- The toolbar `+` button now adds a bookmark (name optional) and opens it immediately, instead of opening a blank tab.
- Sidebar: removed the unusable "Web" entry — creating a session there opened an empty `about:blank` page with no address bar; arbitrary web pages are added via the toolbar `+` only.
- AI tools in the sidebar are reordered and renamed to: ChatGPT, Gemini, Claude, DeepSeek, Qwen, Doubao, ChatGLM.
- Fixed false "Failed to load (-3)" error pages: a navigation interrupted by the site itself (e.g. a redirect replacing its own load) is now ignored instead of retried until an error page appeared.
- Fixed reloading a web tab resetting it to a blank page: the reload now uses the live page URL or, on an error page, the bookmark URL.
- Fixed the Cancel button in the toolbar "+" form being pushed out of the visible area.
- Removing a bookmark now also closes its open tab, so the toolbar reflects the removal immediately.

## v1.5.0
- Added a **Cache** entry to the Settings panel: it shows how much disk the tab partitions currently occupy, and a `Clean` action that clears the HTTP and code caches of every partition still in use (through Electron's own APIs, so cookies, local storage and login state are preserved) and deletes partition directories that no longer belong to any tab, such as closed web-tool tabs and leftovers from older naming schemes. A partition is only removed when nothing references it, and the freed space is reported when the cleanup finishes.
- Tabs are now written to `sessions.json` as soon as they are created or closed, instead of waiting for the debounced save, so a crash or a forced kill no longer loses tab changes.
- Fixed the app not exiting completely: the floating pronunciation window is destroyed on `before-quit`, so no lingering process keeps it alive in the background.
- Removed the noisy session-save logging.
- Removed the dead `cleanupLegacyPartitions()` helper, which relied on a `session.getAllPaths` API that does not exist and therefore never ran; orphaned partition cleanup is now handled by the Settings action instead.

## v1.4.0
- Added in-page search (`Ctrl+F`): a floating find bar shows match count (e.g. `3/12`) with previous/next navigation; `Enter` jumps to the next match, `Shift+Enter` to the previous, and `Esc` closes the bar. The shortcut is scoped so it won't conflict with the browser's native search.
- Added phonetic lookup & read-aloud on right-click: select any text and right-click to show IPA phonetics, part of speech, and a speaker button that plays either the dictionary's official audio or synthesized speech.
- Added a self-contained Microsoft Edge online neural TTS engine (`tts-edge.js`): re-implements the edge-tts protocol including the Sec-MS-GEC anti-bot token, fixing the HTTP 403 error from the stale npm `edge-tts` package; pure Node.js with no Python runtime required (defaults to `en-US-AriaNeural`).
- Added the `ws` dependency for WebSocket communication used by the TTS engine and find bar.

## v1.3.1
- Fixed a blank strip at the bottom of the sidebar and the content area on startup (re-run layout to resync the viewport).
- Hidden the vertical scrollbar on the left session list while keeping scrolling functional.

## v1.3.0
- Redesigned the menu bar and removed the native menu: the system native menu bar is gone, and a self-drawn `MAB | File | View | Help` menu is rendered on the same row as the toolbar just below the native title bar, opening as a native popup menu without covering page content.
- Added a web toolbar: a custom web toolbar now sits to the right of the menu, where you can click `+` to open any URL as an in-app tab; tabs align to the content area in real time as the sidebar is resized.

## v1.2.4
- Proxy logic now defaults to following the system proxy (`mode: 'system'`), removing the previous restriction that only some sites used the proxy.
- Clash's system-proxy / TUN mode now automatically takes over traffic for all tabs, and rule-based domain routing applies to every site.
- You can still override the system setting by specifying explicit proxy rules via the `AI_BROWSER_PROXY` environment variable.
- Release notes are now auto-generated (`generate_release_notes: true`).

## v1.2.3
- Fixed an issue where the theme content went blank after running for a while (only the title bar and menu bar remained):
  - Added automatic reload recovery after renderer crashes / process loss (for both views and the sidebar).
  - Refresh layout on window restore / show / minimize to fix stale view bounds after hide-and-show.

## v1.2.2
- Fixed an issue where the update-reminder badge always showed: root cause was CSS `.update-badge { display:inline-flex }` overriding the HTML `hidden` attribute; added `.update-badge[hidden] { display:none !important }`.
- The Help menu's "Check for Updates" now checks first and then shows a dialog (displaying the latest version and release notes, with an "Open Download" button only when a newer version truly exists).

## v1.2.1
- Removed the debug-only simulated update reminder.
