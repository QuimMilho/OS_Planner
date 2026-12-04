import { Injectable, signal } from '@angular/core';

/** What the desktop shell knows about updates (same shape as the shell's own `UpdateState`). */
export type DesktopUpdateState =
  | { kind: 'unsupported' }
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'downloading'; percent: number }
  | { kind: 'ready'; version: string }
  | { kind: 'up-to-date' }
  | { kind: 'error'; message: string };

export type CloseAction = 'ask' | 'exit' | 'background';

/** Optional bridge the desktop shell exposes. The web app works fully without it (and an older shell lacks the newer members). */
export interface DesktopBridge {
  isDesktop: true;
  version: string;
  /** The version this install was updated from; set only on the first page load after an update. */
  updatedFrom: string | null;
  platform: string;
  /** Tells the shell that a restart would cost something (a call, an open dialog, unsaved work), so its update waits. Absent in older shells. */
  setBusy?(busy: boolean): void;
  /** Updates download quietly and install when the app quits or starts; `install()` restarts into a downloaded one now. Absent in older shells. */
  updates?: {
    state(): DesktopUpdateState;
    onState(callback: (state: DesktopUpdateState) => void): () => void;
    check(): Promise<DesktopUpdateState>;
    install(): Promise<void>;
  };
  /** What the close button does. Absent in older shells. */
  closeAction?: {
    get(): CloseAction;
    set(value: CloseAction): void;
  };
  /** False when the desktop has no notification area (some Linux desktops), so "keep running in the background" cannot work. */
  trayAvailable?: boolean;
  /** Opens the native "Save as" dialog and writes the file. Returns false if the user cancelled. */
  saveFile(data: ArrayBuffer, suggestedName: string): Promise<boolean>;
  onMenuCommand(callback: (command: string) => void): void;
}

declare global {
  interface Window {
    osPlannerDesktop?: DesktopBridge;
  }
  interface BeforeInstallPromptEvent extends Event {
    prompt(): Promise<void>;
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
  }
}

export type RunMode = 'browser' | 'pwa' | 'desktop';

/**
 * Where the app is running. This only ever selects an *implementation* (e.g. the native save
 * dialog instead of a browser download); it never turns a feature on or off.
 */
@Injectable({ providedIn: 'root' })
export class Platform {
  readonly desktop = typeof window !== 'undefined' ? (window.osPlannerDesktop ?? null) : null;
  readonly mode: RunMode = this.desktop
    ? 'desktop'
    : typeof matchMedia !== 'undefined' && (matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone)
      ? 'pwa'
      : 'browser';

  readonly os: 'windows' | 'linux' | 'mac' | 'android' | 'ios' | 'other' = detectOs();

  /** Saves a file the way the current environment prefers. */
  async saveBlob(blob: Blob, filename: string): Promise<void> {
    if (this.desktop) {
      await this.desktop.saveFile(await blob.arrayBuffer(), filename);
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

function detectOs(): Platform['os'] {
  if (typeof navigator === 'undefined') return 'other';
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return 'android';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'mac';
  if (/Linux|X11/i.test(ua)) return 'linux';
  return 'other';
}

/** Captures the browser's install prompt so the site can offer an "Install app" button. */
@Injectable({ providedIn: 'root' })
export class InstallPrompt {
  private deferred: BeforeInstallPromptEvent | null = null;
  readonly canInstall = signal(false);
  readonly installed = signal(false);

  constructor() {
    addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault(); // keep it for our own button
      this.deferred = e as BeforeInstallPromptEvent;
      this.canInstall.set(true);
    });
    addEventListener('appinstalled', () => {
      this.deferred = null;
      this.canInstall.set(false);
      this.installed.set(true);
    });
  }

  async install(): Promise<boolean> {
    if (!this.deferred) return false;
    await this.deferred.prompt();
    const { outcome } = await this.deferred.userChoice;
    this.deferred = null;
    this.canInstall.set(false);
    return outcome === 'accepted';
  }
}
