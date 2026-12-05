import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, powerMonitor, session, shell, type MenuItemConstructorOptions } from 'electron';
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  getCloseAction,
  getLastVersion,
  getServerUrl,
  getWindowState,
  isCloseAction,
  normaliseServerUrl,
  saveWindowState,
  setCloseAction,
  setLastVersion,
  setServerUrl,
  takeResume,
} from './config';
import { mayUse } from './permissions';
import { shellStrings } from './strings';
import { createTray, trayHostAvailable, type TrayHandle } from './tray';
import { createUpdater, type Updater } from './updater';
import { asUpdateState, type UpdateState } from './updater-state';

/**
 * The desktop app is a native window around the OS_Planner website. It adds only what a browser tab cannot
 * do (a real window, menus, a native "Save as" dialog, updates from the site). Every feature of the
 * app itself lives on the website and works the same in a browser.
 */

const PARTITION = 'persist:os_planner'; // cookies, IndexedDB and the service worker survive restarts
const RESOURCES = join(__dirname, '..', 'resources');

/** Only the end-to-end tests set this: it adds a small hook for them in the main process and stops a real install. */
const E2E = process.env['OS_PLANNER_E2E'] === '1';

let mainWindow: BrowserWindow | null = null;
let settingsWindow: BrowserWindow | null = null;
let splashWindow: BrowserWindow | null = null;
let updater: Updater;
let tray: TrayHandle | null = null;
/** False when the desktop has no notification area (a Linux desktop without a StatusNotifier host): "keep running" then means "exit". */
let trayAvailable = true;
/** Set once the app is really quitting (menu, tray, update, OS shutdown): closing a window then never asks or hides. */
let isQuitting = false;
let askingClose = false;
/** When the window went to the tray (null while it is on screen); an update may restart a hidden, idle app. */
let hiddenSince: number | null = null;
/** The website's report of a call, an open dialog or unsaved work: an update never restarts the app while this is true. */
let webBusy = false;
/** The version this install ran before an update, handed to the page once so it can say "updated". */
let updatedFrom: string | null = null;
const testLog = { installs: 0, checks: 0 };

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());
  void app.whenReady().then(start);
  app.on('before-quit', () => (isQuitting = true));
  app.on('will-quit', () => tray?.destroy());
  app.on('window-all-closed', () => {
    // A hidden window is not a closed one, so this only happens when the window is really gone.
    if (!isQuitting && tray && getCloseAction() === 'background') return;
    app.quit();
  });
  app.on('activate', () => showMainWindow());
}

const origin = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};
const serverOrigin = () => origin(getServerUrl());
const isHttp = (url: string) => /^https?:\/\//i.test(url);

async function start(): Promise<void> {
  const previous = getLastVersion();
  if (previous !== app.getVersion()) {
    if (previous) updatedFrom = previous;
    setLastVersion(app.getVersion());
  }
  // Windows does not send before-quit when it shuts down or signs out; neither may ever be held back by "keep running".
  powerMonitor.on('shutdown', () => (isQuitting = true));
  trayAvailable = await trayHostAvailable();
  updater = createUpdater(
    {
      currentUrl: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getURL() : ''),
      minimized: () => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isMinimized(),
      hiddenSince: () => hiddenSince,
      webBusy: () => webBusy,
      beforeInstall: () => (isQuitting = true),
      showSplash,
      installFailed: () => {
        isQuitting = false;
        splashWindow?.close();
      },
    },
    E2E
      ? {
          installer: () => {
            testLog.installs++;
            isQuitting = false; // the test keeps running
          },
        }
      : {},
  );
  updater.onState((state) => {
    tray?.refresh();
    if (mainWindow && !mainWindow.isDestroyed() && origin(mainWindow.webContents.getURL()) === serverOrigin()) mainWindow.webContents.send('update:state', state);
  });
  hardenSession();
  registerIpc();
  Menu.setApplicationMenu(buildMenu());
  if (E2E) installTestHook();

  // An update that was downloaded earlier and never installed (a crash, a shutdown) is installed now, before the window opens.
  if (await updater.launchCheck()) return;
  if (getCloseAction() === 'background') ensureTray();
  createMainWindow();
  updater.start();
}

/** A small "Updating…" window shown while the installer takes over at launch. */
function showSplash(): void {
  const strings = shellStrings(app.getLocale());
  splashWindow = new BrowserWindow({
    width: 320,
    height: 190,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    center: true,
    skipTaskbar: false,
    title: 'OS_Planner',
    icon: join(RESOURCES, 'icon.png'),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  splashWindow.on('closed', () => (splashWindow = null));
  void splashWindow.loadFile(join(RESOURCES, 'updating.html'), { search: new URLSearchParams({ text: strings.updating }).toString() });
}

/** Exposes what the end-to-end tests need to see and drive in the main process (only when OS_PLANNER_E2E=1). */
function installTestHook(): void {
  (globalThis as Record<string, unknown>)['__osPlannerTest'] = {
    setUpdateState: (value: unknown) => {
      const state = asUpdateState(value);
      if (state) updater.forceState(state);
    },
    installs: () => testLog.installs,
    quitting: () => isQuitting,
    hiddenSince: () => hiddenSince,
    hasTray: () => tray !== null,
    setTrayAvailable: (value: boolean) => (trayAvailable = value),
    trayMenu: () => (tray ? tray.menuLabels() : []),
    clickTray: (label: string) => tray?.click(label),
    checkRequests: () => testLog.checks,
  };
}

/**
 * The page may use the clipboard and fullscreen, and (only the OS_Planner site itself, for voice and video channels) the microphone,
 * the camera and the screen; location and the rest stay off. See permissions.ts. Sharing the screen asks the person which screen or
 * window, every time (a small menu), and nothing is captured without that choice.
 */
function hardenSession(): void {
  const ses = session.fromPartition(PARTITION);
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => callback(mayUse(permission, details.requestingUrl, serverOrigin())));
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => mayUse(permission, requestingOrigin, serverOrigin()));
  ses.setDisplayMediaRequestHandler((request, callback) => {
    if (!mayUse('display-capture', request.frame?.url, serverOrigin())) return callback({});
    void chooseScreen(callback);
  }, { useSystemPicker: false });
}

/** A menu of the screens and windows that can be shared; closing it without a choice refuses. */
async function chooseScreen(callback: (streams: { video?: Electron.DesktopCapturerSource; audio?: 'loopback' }) => void): Promise<void> {
  let answered = false;
  const answer = (streams: Parameters<typeof callback>[0]) => {
    if (answered) return;
    answered = true;
    callback(streams);
  };
  try {
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } });
    if (!sources.length || !mainWindow) return answer({});
    const menu = Menu.buildFromTemplate([
      { label: 'Share…', enabled: false },
      { type: 'separator' },
      ...sources.map((source): MenuItemConstructorOptions => ({
        label: source.name || source.id,
        // the sound of the whole screen is shared with a screen, not with a single window
        click: () => answer({ video: source, ...(source.id.startsWith('screen:') ? { audio: 'loopback' as const } : {}) }),
      })),
    ]);
    menu.popup({ window: mainWindow, callback: () => setTimeout(() => answer({}), 0) });
  } catch {
    answer({});
  }
}

function createMainWindow(): void {
  const state = getWindowState();
  const win = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: 420,
    minHeight: 520,
    show: false,
    backgroundColor: '#f8f9fc',
    title: 'OS_Planner',
    icon: join(RESOURCES, 'icon.png'),
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      partition: PARTITION,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  });
  mainWindow = win;
  if (state.maximized) win.maximize();
  // After an update the app comes back on the same page, and stays out of the way if it was minimised or in the tray.
  const resume = takeResume(serverOrigin());
  win.once('ready-to-show', () => {
    if (resume?.hidden && ensureTray()) {
      hiddenSince = Date.now(); // it was in the tray: it goes back there, nothing pops up
      return;
    }
    if (resume?.minimized) {
      win.showInactive();
      win.minimize();
    } else win.show();
  });

  const remember = () => {
    if (win.isDestroyed()) return;
    const b = win.getNormalBounds();
    saveWindowState({ ...b, maximized: win.isMaximized() });
  };
  win.on('close', (event) => {
    remember();
    if (isQuitting) return;
    const action = trayAvailable ? getCloseAction() : 'exit'; // without a tray there is nowhere to keep it
    if (action === 'background') {
      event.preventDefault();
      hideToBackground(win);
    } else if (action === 'exit') {
      isQuitting = true; // the window closes, and with it the app
    } else {
      event.preventDefault();
      void askBeforeClosing(win);
    }
  });
  win.on('resized', remember);
  win.on('moved', remember);
  win.on('hide', () => (hiddenSince = Date.now()));
  win.on('show', () => (hiddenSince = null));
  win.on('session-end', () => (isQuitting = true));
  win.on('closed', () => (mainWindow = null));

  // Links to other sites open in the real browser; the window never leaves the OS_Planner site.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttp(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (details) => {
    const { url } = details;
    if (url.startsWith('file:')) return; // our own offline page
    if (origin(url) !== serverOrigin()) {
      details.preventDefault();
      if (isHttp(url)) void shell.openExternal(url);
    }
  });

  // A page that is going away can no longer say it is busy; the next one reports for itself.
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) webBusy = false;
  });

  // No connection and nothing cached yet: show a friendly page with a retry button instead of a blank window.
  win.webContents.on('did-fail-load', (_e, code, _description, url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* aborted: a redirect or a newer navigation */) return;
    if (url.startsWith('file:')) return;
    const query = new URLSearchParams({ server: getServerUrl() }).toString();
    void win.loadFile(join(RESOURCES, 'offline.html'), { search: query });
  });

  void win.loadURL(resume?.url ?? getServerUrl());
}

/** Brings the window back from the tray, from the taskbar or from nothing (the dock icon, a second launch). */
function showMainWindow(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return void createMainWindow();
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}

function quitApp(): void {
  isQuitting = true;
  app.quit();
}

/** The icon in the notification area. False (and "keep running" becomes "exit") when the desktop cannot show one. */
function ensureTray(): boolean {
  if (tray) return true;
  if (!trayAvailable) return false;
  try {
    tray = createTray(RESOURCES, {
      open: showMainWindow,
      checkForUpdates: requestUpdateCheck,
      installUpdate: () => void installFromTray(),
      quit: quitApp,
      updateState: () => updater.state(),
    });
    return true;
  } catch (e) {
    console.error('no tray on this desktop', e);
    trayAvailable = false;
    return false;
  }
}

/** Closing the window while "keep running in the background" is chosen: the window hides, the app and its connections stay. */
function hideToBackground(win: BrowserWindow): void {
  if (!ensureTray()) return quitApp();
  win.hide();
}

/** The first time the window is closed: Exit or Keep running in the background, optionally for good. Esc or Cancel keeps the window open. */
async function askBeforeClosing(win: BrowserWindow): Promise<void> {
  if (askingClose) return;
  askingClose = true;
  try {
    const t = shellStrings(app.getLocale());
    const { response, checkboxChecked } = await dialog.showMessageBox(win, {
      type: 'question',
      title: 'OS_Planner',
      message: t.closeTitle,
      detail: t.closeDetail,
      buttons: [t.exit, t.background, t.cancel],
      defaultId: 1,
      cancelId: 2,
      noLink: true,
      checkboxLabel: t.remember,
      checkboxChecked: false,
    });
    if (response !== 0 && response !== 1) return;
    if (checkboxChecked) setCloseAction(response === 0 ? 'exit' : 'background');
    if (response === 0) quitApp();
    else if (!win.isDestroyed()) hideToBackground(win);
  } finally {
    askingClose = false;
  }
}

/** "Check for updates" from the native menu or the tray: the page shows the answer (it knows the person's language); the check itself never waits for it. */
function requestUpdateCheck(): void {
  testLog.checks++;
  void updater.check();
  const win = mainWindow;
  if (!win || win.isDestroyed() || origin(win.webContents.getURL()) !== serverOrigin()) return;
  showMainWindow();
  win.webContents.send('menu-command', 'check-updates');
}

/** "Restart to update" from the tray: a native question first when the page says something is in progress. */
async function installFromTray(): Promise<void> {
  if (webBusy) {
    const t = shellStrings(app.getLocale());
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'OS_Planner',
      message: t.restartBusyTitle,
      detail: t.restartBusyDetail,
      buttons: [t.restart, t.later],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response !== 0) return;
  }
  updater.install();
}

function buildMenu(): Menu {
  const send = (command: string) => mainWindow?.webContents.send('menu-command', command);
  const mac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        { label: 'New page', accelerator: 'CmdOrCtrl+N', click: () => send('new-page') },
        { label: 'Search…', accelerator: 'CmdOrCtrl+K', click: () => send('search') },
        { type: 'separator' },
        { label: 'Change server…', click: openSettings },
        { type: 'separator' },
        mac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : ([{ type: 'separator' }, { role: 'toggleDevTools' }] as MenuItemConstructorOptions[])),
      ],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Open the website in your browser', click: () => void shell.openExternal(getServerUrl()) },
        { label: 'Download page', click: () => void shell.openExternal(`${getServerUrl()}/download`) },
        { label: 'Check for updates…', click: requestUpdateCheck },
        { type: 'separator' },
        { label: `OS_Planner desktop ${app.getVersion()}`, enabled: false },
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}

/** A small window for changing which server the app shows (for self-hosted installs). */
function openSettings(): void {
  if (settingsWindow) return void settingsWindow.focus();
  settingsWindow = new BrowserWindow({
    width: 480,
    height: 260,
    parent: mainWindow ?? undefined,
    modal: !!mainWindow,
    resizable: false,
    minimizable: false,
    maximizable: false,
    autoHideMenuBar: true,
    title: 'Server',
    webPreferences: { preload: join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  settingsWindow.removeMenu();
  settingsWindow.on('closed', () => (settingsWindow = null));
  void settingsWindow.loadFile(join(RESOURCES, 'server.html'));
}

function registerIpc(): void {
  const fromSite = (event: { senderFrame?: { url: string } | null }) => origin(event.senderFrame?.url ?? '') === serverOrigin();

  // Native "Save as": only the OS_Planner site itself may ask for it.
  ipcMain.handle('save-file', async (event, data: ArrayBuffer, suggestedName: string) => {
    if (!fromSite(event)) throw new Error('not allowed');
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const name = basename(String(suggestedName)).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || 'os-planner';
    const { canceled, filePath } = await dialog.showSaveDialog(win!, { defaultPath: name });
    if (canceled || !filePath) return false;
    await writeFile(filePath, Buffer.from(data));
    return true;
  });

  // The website tells the shell when a restart would cost the person something (a call, a dialog, unsaved work).
  ipcMain.on('app:busy', (event, busy: unknown) => {
    if (!fromSite(event)) return;
    webBusy = busy === true;
  });
  // Read by the preload script at start-up: the real version (a packaged app has no npm_package_version) and, once, what it was updated from.
  ipcMain.on('desktop:info', (event) => {
    const info = { version: app.getVersion(), updatedFrom, trayAvailable };
    if (fromSite(event)) updatedFrom = null; // our own local pages must not use it up
    event.returnValue = info;
  });

  // Updates and the close choice: the website's own pages only.
  const UNSUPPORTED: UpdateState = { kind: 'unsupported' };
  ipcMain.on('update:get', (event) => {
    event.returnValue = fromSite(event) ? updater.state() : UNSUPPORTED;
  });
  ipcMain.handle('update:check', async (event) => {
    if (!fromSite(event)) throw new Error('not allowed');
    return updater.check();
  });
  ipcMain.handle('update:install', (event) => {
    if (!fromSite(event)) throw new Error('not allowed');
    updater.install(); // does nothing unless an update is ready
  });
  ipcMain.on('close:get', (event) => {
    event.returnValue = fromSite(event) ? getCloseAction() : 'ask';
  });
  ipcMain.on('close:set', (event, value: unknown) => {
    if (!fromSite(event) || !isCloseAction(value)) return;
    if (value === 'background' && !trayAvailable) return; // nowhere to keep it: the page says so
    setCloseAction(value);
    if (value === 'background') ensureTray();
  });

  // Settings and the offline page are our own local files; nothing from the web may read or change the server address.
  const fromLocalPage = (url: string | undefined) => !!url && url.startsWith('file:');
  ipcMain.handle('config:get', (event) => {
    if (!fromLocalPage(event.senderFrame?.url)) throw new Error('not allowed');
    return getServerUrl();
  });
  ipcMain.handle('config:set', (event, value: string) => {
    if (!fromLocalPage(event.senderFrame?.url)) throw new Error('not allowed');
    const saved = setServerUrl(String(value));
    if (!saved) return { ok: false as const };
    settingsWindow?.close();
    void mainWindow?.loadURL(saved);
    return { ok: true as const, url: saved };
  });
  ipcMain.handle('config:validate', (_event, value: string) => normaliseServerUrl(String(value)) !== null);
  ipcMain.handle('config:open', (event) => {
    if (!fromLocalPage(event.senderFrame?.url)) throw new Error('not allowed');
    openSettings();
  });
}

