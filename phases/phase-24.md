# Phase 24: Desktop shell: updates on close or launch, Update button, tray and background mode

## Goal
Make the desktop app update at calm moments (when it closes, or before it opens), tell the person inside the app when an update is ready (a green **Update** button next to the profile button, plus **Check for updates**), and let the close button either exit or keep the app running in the background with an icon in the system tray (the Windows notification area, and the tray where the OS has one).

**Depends on:** 0 (API URL and desktop config), the auto-update work of 2026-11-27 (`apps/desktop/src/updater.ts`). **Needed by:** nothing.

## In scope / Out of scope
- In: the new update flow and state in the shell, the bridge and the web UI for it, the close choice, the tray, the launch splash, tests.
- Out: a macOS build target (the code uses `Tray` correctly there, but no installer is built); delta updates; update channels (beta); changing how installers are published (`scripts/publish-desktop.mjs`); portable `.exe` and deb/rpm self-update (they stay unsupported and the UI says so).

## Decisions (answered by the project owner, 2026-12-04)
- **Updates download quietly and install when the app quits, or at the next launch** behind a short "Updating…" window if a downloaded update was never installed. While the app is running, a green **Update** button restarts it and installs on demand. Nothing restarts the app by itself in the middle of a session any more.
- **Closing the window:** the first time, a dialog asks **Exit** or **Keep running in the background** with "Remember my choice"; the choice can be changed in Settings. The tray menu always offers Open, Check for updates and Quit.

## Today (what changes)
- `updater.ts` checks at start, every 4 hours and on resume, downloads automatically, and `tryInstall` (every 60 s, and 30 s after the window is minimised, hidden or unfocused) calls `quitAndInstall(true, true)` when `shouldInstallNow` (`updater-policy.ts`) allows it. That silent mid-session restart goes away.
- `autoInstallOnAppQuit` is already on; it becomes the main path ("install on close").
- `main.ts`: `window-all-closed` quits; the `close` event only remembers the window size; `second-instance` restores a minimised window but never `show()`s a hidden one; no `before-quit`; no tray; only 1024 px PNG icons (`build/icon.png`, `resources/icon.png`).
- The page cannot see the update state; the native menu has no "Check for updates".

## Update flow
Pure state machine in `apps/desktop/src/updater-state.ts` (unit tested), driven by electron-updater events (`checking-for-update`, `update-available`, `download-progress`, `update-not-available`, `update-downloaded`, `error`):

```
unsupported | idle | checking | downloading(percent) | ready(version) | up-to-date | error(message)
```
- Checks stay as today: at start, every 4 hours, on resume, and now also on demand (`check()`). Feed URL lookup (`updateFeedUrl()`) is unchanged. `canSelfUpdate()` false → state `unsupported`.
- **On launch**, before the main window is created: a check with a cap of about 3 seconds. If an update is already downloaded and cached (an install that a crash or a shutdown skipped), show `resources/updating.html` and call `quitAndInstall(true, true)`. Otherwise open the window and carry on in the background. A failed or slow check never delays the window.
- **On close:** `autoInstallOnAppQuit` installs the downloaded update when the app really quits (Exit, the tray's Quit, OS shutdown). Hiding to the tray is **not** a quit.
- **Install now** (`updates.install()`): the shell asks the page whether it is busy (`setBusy`, voice call, unsaved work); if so, the page shows a confirmation first. Then it writes the `resume` note (`{ url, minimized, hidden }`) and calls `quitAndInstall(true, true)`. The app comes back on the same page.
- **App hidden in the tray with an update ready:** if the page is not busy, install and relaunch **hidden** (the `resume.hidden` flag). Today `resume.minimized` is `isMinimized()` only (`updater.ts:85`), so a hidden window would pop up after the restart: fixed by this flag. Policy stays pure in `updater-policy.ts` (new rule: ready, window hidden to the tray, page not busy, at least 5 minutes since the window was hidden).

## Bridge (`preload.ts`, `web/core/platform.ts`)
`osPlannerDesktop` gains:
- `updates: { state(): UpdateState, onState(cb): () => void, check(): Promise<UpdateState>, install(): Promise<void> }`
- `closeAction: { get(): 'ask' | 'exit' | 'background', set(v): void }`
- `trayAvailable: boolean` (false when the OS has no tray; see Linux below).

IPC channels `update:state` (main → page), `update:check`, `update:install`, `close:get`, `close:set`. Every handler checks the sender's origin against the server origin, like the existing ones (`main.ts:236-279`). Update `DesktopBridge` in `platform.ts` and the key list asserted in `apps/desktop/e2e/desktop.e2e.mjs:49`.

## Close choice and tray
- `config.ts` gains `closeAction: 'ask' | 'exit' | 'background'` (default `ask`) with `getCloseAction`/`setCloseAction`, validated on read.
- `main.ts` keeps an `isQuitting` flag set in `before-quit`. Quit from the menu, the tray, `quitAndInstall` and OS shutdown are never blocked.
- `close` event when not quitting:
  - `background` → `preventDefault()` and `hide()`;
  - `ask` → `dialog.showMessageBox` with **Exit** and **Keep running in the background** and the checkbox "Remember my choice" (texts in en and pt chosen from `app.getLocale()` in a small `strings.ts`); closing the dialog with Esc cancels the close;
  - `exit` → quit.
- `window-all-closed` no longer quits on its own while the app is meant to stay in the background.
- `Tray` (`apps/desktop/src/tray.ts`): created when the app first goes to the background (and at launch while `closeAction` is `background`). Icons `resources/tray.ico` (Windows), `resources/tray.png` and `tray@2x.png` (Linux; a Template image if a macOS target is added), generated from `build/icon.png` by `scripts/prepare.mjs` (resize with a pinned dev dependency, or commit the generated files with a note). Left click → show and focus; menu: **Open OS_Planner**, **Check for updates**, **Restart to update (vX)** (only when ready), **Quit**. Tooltip `OS_Planner`.
- `second-instance` and `activate` call `show()` then `focus()`, so a hidden window comes back.
- **Linux**: a tray needs a status-notifier/AppIndicator host. If creating the tray throws, or the desktop has none, `trayAvailable` is false, `background` falls back to `exit`, and the Settings card says "needs a system tray".
- While hidden the page keeps running (notifications, realtime, voice stay connected); the hidden window must not be throttled to death (`backgroundThrottling` stays default; the realtime client already reconnects).

## Web UI
- `AppUpdates` (`core/app-updates.ts`) gets a `desktop` signal fed by `onState`, and `checkDesktop()` / `installDesktop()` (which sets `hold` while the confirm shows). It registers the page's busy state for the new policy as today.
- **Update button**: `features/shell/shell.html` between the sync chip (line 62) and the avatar (line 64): a green icon button (`mat-icon-button`, class `update-ready`, `aria-label` "Update to vX and restart", tooltip, `role="status"` text for screen readers) shown only when the state is `ready`. Contrast of the green on every theme must pass `npm run check:themes` (add a `--update` token to `themes.scss`).
- **User menu** (`shell.html:65-74`): "Check for updates" (desktop only). Result in a snackbar: up to date / downloading n % / ready (with the button) / "Updates are installed from the downloads page for this kind of install" (unsupported).
- **Settings**: new `features/settings/desktop-card.ts` (own `<section class="card" id="desktop">`, shown with `@if (platform.desktop)`): app version, the update state text, **Check for updates**, and the select "When I close the window: Ask / Exit / Keep running in the background".
- **Native menu** (Help): "Check for updates…" sends the same IPC (labels stay English like the rest of the native menu, except the close dialog, which uses `strings.ts`).

## i18n keys
`desktop.update.*` (ready, button, checking, downloading, upToDate, error, unsupported, restartBusy), `desktop.close.*` (label, ask, exit, background, needsTray), `desktop.card.*` (title, version). `en.json` and `pt.json`.

## Security & permissions
- IPC is accepted only from the server's origin (or the local `file:` pages for the existing config channels); `update:install` ignores a request while no update is `ready`.
- The close dialog is native, not page-driven, so a page cannot trigger "Exit" silently.
- No new network access: the feed URL logic is unchanged (`<api>/downloads/`).

## Quota impact
None.

## Proxy
Nothing changes: the feed stays under `/downloads/` (already served and cached by the server; nginx upload size for installers was handled in phase 17).

## Implementation steps
1. `updater-state.ts` + rewritten `updater.ts` and `updater-policy.ts` (remove the idle rules), launch check and splash.
2. `config.ts` (`closeAction`, `resume.hidden`), `strings.ts`, close handler, `isQuitting`, `tray.ts`, icons in `prepare.mjs`, `second-instance`/`activate`.
3. Preload and IPC, `DesktopBridge`, e2e key list.
4. Web: `AppUpdates`, shell button, menu item, Settings card, theme token, i18n.
5. Tests, README (Desktop section: updates, background mode, Linux tray note), `phases/todo.md`.

## Acceptance criteria
1. [desktop unit] State machine: each event sequence gives the expected state; `unsupported` never leaves; the policy installs a hidden, idle, not-busy app and never a busy one or a visible one.
2. [desktop e2e] `closeAction` persists in `config.json`; with `background`, closing hides the window (the process keeps running) and a second launch shows it; with `exit`, closing quits; the tray's Quit and a `before-quit` always exit.
3. [desktop e2e] The `ask` dialog's two answers and "Remember" are honoured (dialog stubbed in test mode).
4. [desktop e2e] A test-mode `update:state` message reaches the page; `updates.install()` is refused unless `ready`; the bridge's keys are exactly the documented list.
5. [web e2e, stub bridge via `addInitScript`] The green button appears only when `ready`, is next to the avatar, restarts through the bridge, asks for confirmation while busy; the menu and Settings "Check for updates" show the right messages; the Settings select writes through the bridge.
6. [web] `npm run check:themes` passes with the new token; axe passes on the shell and Settings.
7. [i18n] `node scripts/i18n-check.mjs` passes.
8. [manual] A real installer-to-installer update on Windows (two builds): downloaded in the background, installed on quit, installed at the next launch when skipped, and the green button path. The tray on Windows 11 and on one Linux desktop with AppIndicator; the notification area after "Keep running"; an update installed while hidden relaunches hidden.

## Definition of done
See [overview §4.3](overview.md#43-definition-of-done-all-phases). Installers must be rebuilt and published for the change to reach users (the shell is not served by the website).

## Result
Built 2026-12-04 (uncommitted on branch `phases23-26`).

- **Update state machine:** `apps/desktop/src/updater-state.ts` (pure `reduceUpdateState`; a downloaded update stays `ready` through later checks, progress and errors, `unsupported` never leaves; `asUpdateState` narrows what the test hook sends). `updater.ts` is now `createUpdater(hooks)`: `check()` (deduplicated), `install()` (only when `ready`; writes `resume` with `hidden`, then `quitAndInstall(true, true)`), `launchCheck(3000)`, `start()` (4-hour check, resume check, 60 s hidden-in-the-tray rule). The old idle rules and the `blur/hide/minimise` grace timers are gone: nothing restarts a visible app. `updater-policy.ts` is now only `shouldInstallWhileHidden` (ready, hidden, not busy, hidden for 5 minutes).
- **At launch:** a capped check (3 s) before the window exists; if the update is already downloaded (electron-updater re-validates the cached file and emits `update-downloaded`), `resources/updating.html` is shown and the app installs. A `launchInstall` note in `config.json` stops the same version being tried at launch again for 6 hours (an installer that fails would otherwise loop); if the installer cannot start, the splash closes and the app opens normally.
- **Close choice and tray:** `config.ts` `closeAction` (validated on read), `main.ts` `isQuitting` (set in `before-quit`, `powerMonitor 'shutdown'`, window `session-end` and before an install), `close` handler (background → hide; exit → quit; ask → native dialog), `tray.ts` (Open OS_Planner, Check for updates, Restart to update (vX) only when ready, Quit; left click opens), `showMainWindow()` for `second-instance`, `activate` and the tray. The ask dialog has a third button, **Cancel** (Esc), because Windows has no reliable "Esc with two buttons"; Cancel is never remembered. The "Restart to update" tray item asks natively first when the page reports it is busy.
- **Linux tray:** `trayHostAvailable()` asks the session bus whether `org.kde.StatusNotifierWatcher` has an owner (`dbus-send`); no answer means "no tray", so `background` becomes `exit` and the page gets `trayAvailable: false`. Windows and macOS are always "yes". Not tried on a real Linux desktop.
- **Tray icons:** `resources/tray.ico`, `tray.png`, `tray@2x.png` are generated by `scripts/make-tray-icons.mjs` (sharp, from `favicon.svg`) and committed, instead of by `prepare.mjs`, so building the desktop needs no image library. macOS Template image: not added (no macOS target).
- **Bridge:** `updates { state, onState, check, install }`, `closeAction { get, set }`, `trayAvailable`. Channels `update:get` (sync, initial state), `update:state` (push), `update:check`, `update:install`, `close:get`, `close:set`; every one checks the sender's origin, and a foreign origin gets `unsupported` / `ask` / "not allowed". The members are optional in `DesktopBridge` because the website outlives old shells (an older shell shows only its version).
- **Web:** `AppUpdates.desktop` / `desktopReady` / `checkDesktop()` / `installDesktop()` (asks through the usual confirm dialog when `busy()`, holding while it shows), shell button `.update-ready` between the sync chip and the avatar plus a `role="status"` text that is always in the DOM, "Check for updates" in the account menu, `features/settings/desktop-card.ts` (`#desktop`), `--update` token (`light-dark(#157a32, #5fd68a)`, checked on all three surfaces in `check-theme-contrast.mjs`), native menu command `check-updates` (Help menu and tray both send it; the main process also starts the check itself so an older website still gets one). i18n `desktop.*` in en and pt.
- **Tests:** desktop unit 12 (`updater.e2e.mjs`: state machine, hidden rule, strings), desktop e2e 13 new in `shell.e2e.mjs` (close choice persisted/validated, exit, background + second launch, tray Quit and real quit, no tray falls back to exit, ask dialog answers and Remember, state reaches the page, install refused unless ready, foreign origin refused, tray menu, hidden relaunch; the shell runs with `OS_PLANNER_E2E=1`, which adds `globalThis.__osPlannerTest` in the main process and replaces the real install by a counter), the key list in `desktop.e2e.mjs`, web e2e 10 in `desktop-updates.e2e.mjs` (stub bridge via `addInitScript`; includes axe on the shell and Settings and the button colour on every theme), `check:themes` 103/103, i18n check.
- **Not done / for a person:** acceptance 8 (a real installer-to-installer update on Windows with two builds, the tray on Windows 11 and on a Linux desktop with AppIndicator, an update installed while hidden relaunching hidden). Installers must be rebuilt and published, and `apps/desktop/package.json` raised, for any of this to reach users. `scripts/lib/backup.test.mjs` fails on this Windows machine (`tar` cannot read a `C:` path); it does not touch this phase.
