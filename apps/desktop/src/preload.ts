import { contextBridge, ipcRenderer } from 'electron';
import type { UpdateState } from './updater-state';

/**
 * What the web app can see of the desktop shell. It is optional: the website works fully without it
 * and only uses it to pick a better implementation (e.g. the native "Save as" dialog).
 */
// A packaged app has no npm_package_version: the main process knows the real one (and whether this start follows an update).
const info = ipcRenderer.sendSync('desktop:info') as { version: string; updatedFrom: string | null; trayAvailable: boolean };

type CloseAction = 'ask' | 'exit' | 'background';

// The update state is pushed by the shell; the page reads the latest and listens for changes.
let updateState = ipcRenderer.sendSync('update:get') as UpdateState;
const updateListeners = new Set<(state: UpdateState) => void>();
ipcRenderer.on('update:state', (_event, state: UpdateState) => {
  updateState = state;
  for (const listener of [...updateListeners]) listener(state);
});
let closeAction = ipcRenderer.sendSync('close:get') as CloseAction;

const bridge = {
  isDesktop: true as const,
  version: info.version,
  /** The version this install was updated from, set only on the first page load after an update. */
  updatedFrom: info.updatedFrom,
  platform: process.platform,
  /** False when the desktop has no notification area (some Linux desktops): "keep running in the background" then exits. */
  trayAvailable: info.trayAvailable,
  /** The page tells the shell when a restart would cost something (a call, an open dialog, unsaved work), so an update waits. */
  setBusy: (busy: boolean): void => ipcRenderer.send('app:busy', !!busy),
  /** Opens the native "Save as" dialog and writes the file. Resolves false if the person cancelled. */
  saveFile: (data: ArrayBuffer, suggestedName: string): Promise<boolean> => ipcRenderer.invoke('save-file', data, suggestedName),
  /** Native menu items (New page, Search, Check for updates) are forwarded to the web app. */
  onMenuCommand: (callback: (command: string) => void): void => {
    ipcRenderer.on('menu-command', (_event, command: string) => callback(String(command)));
  },
  /** Updates download quietly and install when the app quits or starts; `install()` restarts into a downloaded one now. */
  updates: {
    state: (): UpdateState => updateState,
    onState: (callback: (state: UpdateState) => void): (() => void) => {
      updateListeners.add(callback);
      return () => updateListeners.delete(callback);
    },
    check: (): Promise<UpdateState> => ipcRenderer.invoke('update:check'),
    install: (): Promise<void> => ipcRenderer.invoke('update:install'),
  },
  /** What the close button does: ask the first time, exit, or keep running in the background (notification area). */
  closeAction: {
    get: (): CloseAction => closeAction,
    set: (value: CloseAction): void => {
      if (value !== 'ask' && value !== 'exit' && value !== 'background') return;
      closeAction = value;
      ipcRenderer.send('close:set', value);
    },
  },
};

contextBridge.exposeInMainWorld('osPlannerDesktop', bridge);

// The bundled settings/offline pages (file://) may read and change the server address; web pages may not.
if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('osPlannerConfig', {
    get: (): Promise<string> => ipcRenderer.invoke('config:get'),
    set: (value: string): Promise<{ ok: boolean; url?: string }> => ipcRenderer.invoke('config:set', value),
    validate: (value: string): Promise<boolean> => ipcRenderer.invoke('config:validate', value),
    openSettings: (): Promise<void> => ipcRenderer.invoke('config:open'),
  });
}
