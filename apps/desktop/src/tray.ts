import { Menu, nativeImage, Tray, type MenuItemConstructorOptions } from 'electron';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import type { UpdateState } from './updater-state';

/**
 * The icon in the notification area (the system tray) that keeps the app reachable while its window is hidden.
 * Left click opens the window; the menu offers Open, Check for updates, Restart to update (only when an update is ready) and Quit.
 */

export interface TrayHooks {
  open: () => void;
  checkForUpdates: () => void;
  installUpdate: () => void;
  quit: () => void;
  updateState: () => UpdateState;
}

export interface TrayHandle {
  /** Rebuilds the menu (the update state changed). */
  refresh: () => void;
  destroy: () => void;
  /** The labels of the current menu (for tests). */
  menuLabels: () => string[];
  /** Presses a menu item by its label (for tests). */
  click: (label: string) => void;
}

/** Windows takes an .ico; Linux a PNG (tray@2x.png next to it is picked up for high-density screens). */
export const trayIconFile = (resources: string): string =>
  join(resources, process.platform === 'win32' ? 'tray.ico' : 'tray.png');

export function buildTrayMenu(hooks: TrayHooks): MenuItemConstructorOptions[] {
  const state = hooks.updateState();
  return [
    { label: 'Open OS_Planner', click: hooks.open },
    { label: 'Check for updates', click: hooks.checkForUpdates },
    ...(state.kind === 'ready'
      ? [
          {
            label: `Restart to update (v${state.version})`,
            click: hooks.installUpdate,
          } as MenuItemConstructorOptions,
        ]
      : []),
    { type: 'separator' },
    { label: 'Quit', click: hooks.quit },
  ];
}

/** Throws when the system gives no tray at all; the caller then falls back to "exit". */
export function createTray(resources: string, hooks: TrayHooks): TrayHandle {
  const image = nativeImage.createFromPath(trayIconFile(resources));
  if (image.isEmpty()) throw new Error('the tray icon is missing');
  const tray = new Tray(image);
  tray.setToolTip('OS_Planner');
  tray.on('click', hooks.open);
  let menu = Menu.buildFromTemplate(buildTrayMenu(hooks));
  const refresh = () => {
    if (tray.isDestroyed()) return;
    menu = Menu.buildFromTemplate(buildTrayMenu(hooks));
    tray.setContextMenu(menu);
  };
  refresh();
  return {
    refresh,
    destroy: () => {
      if (!tray.isDestroyed()) tray.destroy();
    },
    menuLabels: () =>
      menu.items.filter((item) => item.type !== 'separator').map((item) => item.label),
    click: (label) =>
      (
        menu.items.find((item) => item.label === label) as unknown as
          { click: () => void } | undefined
      )?.click(),
  };
}

/**
 * Whether the desktop can show a tray icon. Windows and macOS always can. A Linux desktop needs a StatusNotifier (AppIndicator) host
 * on the session bus; without one the icon would silently not appear and a hidden window could not be found again, so the answer is
 * "no" unless the host is there (or the check cannot be made).
 */
export function trayHostAvailable(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== 'linux') return Promise.resolve(true);
  return new Promise((resolve) => {
    execFile(
      'dbus-send',
      [
        '--session',
        '--print-reply',
        '--dest=org.freedesktop.DBus',
        '/org/freedesktop/DBus',
        'org.freedesktop.DBus.NameHasOwner',
        'string:org.kde.StatusNotifierWatcher',
      ],
      { timeout: 1500 },
      (error, stdout) => resolve(!error && /boolean\s+true/.test(stdout)),
    );
  });
}
