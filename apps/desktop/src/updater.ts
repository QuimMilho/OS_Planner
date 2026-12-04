import { app, net, powerMonitor } from 'electron';
import { autoUpdater } from 'electron-updater';
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getLaunchInstall, getServerUrl, normaliseServerUrl, saveResume, setLaunchInstall } from './config';
import { shouldInstallWhileHidden } from './updater-policy';
import { INITIAL_UPDATE_STATE, reduceUpdateState, sameUpdateState, type UpdateEvent, type UpdateState } from './updater-state';

/**
 * Installed builds update themselves from the server's /downloads feed, at calm moments:
 *  - the update downloads quietly in the background;
 *  - it is installed when the app quits (electron-updater's `autoInstallOnAppQuit`), or at the next launch, behind a small
 *    "Updating…" window, if a downloaded update was never installed;
 *  - while the app runs, the website shows a green Update button that restarts it on demand;
 *  - the only restart nobody asked for is an app that has sat hidden in the tray for a while with nothing in progress.
 * The website itself is never "installed": the window always loads the current one.
 */

const CHECK_EVERY_MS = 4 * 60 * 60_000;
const HIDDEN_POLL_MS = 60_000;
/** How long the launch waits for the feed before it opens the window anyway. */
export const LAUNCH_CHECK_CAP_MS = 3000;
/** A downloaded update that was already tried at launch is not tried again for this long (an installer that fails must not loop). */
const LAUNCH_RETRY_MS = 6 * 60 * 60_000;
const MAX_LOG_BYTES = 256 * 1024;

export interface UpdaterHooks {
  /** The main window's address (empty when there is none), saved so the app comes back on the same page. */
  currentUrl: () => string;
  minimized: () => boolean;
  /** When the window went to the tray; null while it is on screen. */
  hiddenSince: () => number | null;
  /** True while the website says there is a call, an open dialog or unsaved work. */
  webBusy: () => boolean;
  /** The app is about to quit for an update: windows must close without asking. */
  beforeInstall: () => void;
  /** A small "Updating…" window shown while the app installs at launch. */
  showSplash: () => void;
  /** The installer could not be started: the app carries on (close the splash, windows ask before closing again). */
  installFailed: () => void;
}

export interface Updater {
  state(): UpdateState;
  onState(listener: (state: UpdateState) => void): () => void;
  /** Looks for an update now (does nothing while one is already downloaded) and answers with the state after the check. */
  check(): Promise<UpdateState>;
  /** Restarts into the downloaded update. False (and nothing happens) unless an update is `ready`. */
  install(): boolean;
  /** Before the window opens: a short, capped check. True when an update that was already downloaded is being installed, so the app must not open. */
  launchCheck(capMs?: number): Promise<boolean>;
  /** Starts the periodic checks (every 4 hours and on resume) and the hidden-in-the-tray rule. */
  start(): void;
  /** For tests only: sets the state without going through electron-updater. */
  forceState(state: UpdateState): void;
}

/** A tiny log next to the settings (userData/logs/updater.log); it is cut to its newer half once it passes 256 KB. */
function createLog() {
  const dir = () => join(app.getPath('userData'), 'logs');
  const file = () => join(dir(), 'updater.log');
  const write = (level: string, args: unknown[]) => {
    try {
      mkdirSync(dir(), { recursive: true });
      try {
        if (statSync(file()).size > MAX_LOG_BYTES) writeFileSync(file(), readFileSync(file(), 'utf8').slice(-MAX_LOG_BYTES / 2));
      } catch {
        /* no log yet */
      }
      const text = args.map((a) => (a instanceof Error ? a.stack ?? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
      appendFileSync(file(), `${new Date().toISOString()} ${level} ${text}\n`);
    } catch {
      /* a log that cannot be written must never break the app */
    }
  };
  return {
    info: (...args: unknown[]) => write('info', args),
    warn: (...args: unknown[]) => write('warn', args),
    error: (...args: unknown[]) => write('error', args),
    debug: (...args: unknown[]) => write('debug', args),
  };
}

/** Whether this kind of install can replace itself: not the portable .exe, and on Linux only the AppImage (deb/rpm would need root). */
export function canSelfUpdate(): boolean {
  if (!app.isPackaged) return false;
  if (process.env['PORTABLE_EXECUTABLE_FILE']) return false;
  if (process.platform === 'linux' && !process.env['APPIMAGE']) return false;
  return true;
}

export function createUpdater(hooks: UpdaterHooks, options: { installer?: () => void } = {}): Updater {
  const supported = canSelfUpdate();
  const log = createLog();
  const listeners = new Set<(state: UpdateState) => void>();
  let state: UpdateState = supported ? INITIAL_UPDATE_STATE : { kind: 'unsupported' };
  let installing = false;
  let inFlight: Promise<UpdateState> | null = null;
  const installer = options.installer ?? (() => autoUpdater.quitAndInstall(true, true));

  const set = (next: UpdateState) => {
    if (sameUpdateState(state, next)) return;
    state = next;
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch (e) {
        log.warn('an update listener failed:', e instanceof Error ? e.message : String(e));
      }
    }
  };
  const dispatch = (event: UpdateEvent) => set(reduceUpdateState(state, event));

  if (supported) {
    autoUpdater.logger = log;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true; // the main path: "install on close"
    autoUpdater.allowPrerelease = false;
    autoUpdater.on('checking-for-update', () => dispatch({ type: 'checking-for-update' }));
    autoUpdater.on('update-available', (info) => dispatch({ type: 'update-available', version: info.version }));
    autoUpdater.on('download-progress', (progress) => dispatch({ type: 'download-progress', percent: progress.percent }));
    autoUpdater.on('update-not-available', () => dispatch({ type: 'update-not-available' }));
    autoUpdater.on('update-downloaded', (info) => {
      log.info('update downloaded:', info.version);
      dispatch({ type: 'update-downloaded', version: info.version });
    });
    autoUpdater.on('error', (e) => {
      log.error('updater error:', e);
      dispatch({ type: 'error', message: e instanceof Error ? e.message : String(e) });
    });
  }

  const check = (): Promise<UpdateState> => {
    if (state.kind === 'unsupported' || state.kind === 'ready') return Promise.resolve(state);
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        // The feed is looked up every time: the person may have changed the server since the last check.
        autoUpdater.setFeedURL({ provider: 'generic', url: await updateFeedUrl() });
        await autoUpdater.checkForUpdates();
      } catch (e) {
        log.warn('update check failed:', e instanceof Error ? e.message : String(e)); // offline or no feed: harmless
        dispatch({ type: 'error', message: e instanceof Error ? e.message : String(e) });
      } finally {
        inFlight = null;
      }
      return state;
    })();
    return inFlight;
  };

  const install = (): boolean => {
    if (state.kind !== 'ready' || installing) return false;
    installing = true;
    hooks.beforeInstall();
    const url = hooks.currentUrl();
    if (/^https?:/i.test(url)) saveResume({ url, minimized: hooks.minimized(), hidden: hooks.hiddenSince() !== null });
    log.info('installing the downloaded update now');
    try {
      installer();
      return true;
    } catch (e) {
      installing = false;
      log.error('could not install the update:', e);
      hooks.installFailed();
      return false;
    }
  };

  const launchCheck = async (capMs = LAUNCH_CHECK_CAP_MS): Promise<boolean> => {
    if (state.kind === 'unsupported') return false;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([check(), new Promise<void>((resolve) => (timer = setTimeout(resolve, capMs)))]);
    } finally {
      clearTimeout(timer);
    }
    // A check that finished in time and found an update that is already on disk (a restart a crash or a shutdown skipped).
    if (state.kind !== 'ready') return false;
    const tried = getLaunchInstall();
    if (tried && tried.version === state.version && Date.now() - tried.at < LAUNCH_RETRY_MS) {
      log.warn('the update', state.version, 'was already tried at launch; opening the app instead');
      return false;
    }
    setLaunchInstall({ version: state.version, at: Date.now() });
    hooks.showSplash();
    return install();
  };

  const tryInstallHidden = () => {
    const since = hooks.hiddenSince();
    const ok = shouldInstallWhileHidden({
      ready: state.kind === 'ready',
      hidden: since !== null,
      hiddenForMs: since === null ? 0 : Date.now() - since,
      webBusy: hooks.webBusy(),
    });
    if (ok) install();
  };

  return {
    state: () => state,
    onState: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check,
    install,
    launchCheck,
    start: () => {
      setInterval(tryInstallHidden, HIDDEN_POLL_MS).unref(); // does nothing until an update is ready and the app sits in the tray
      if (!supported) return;
      void check();
      setInterval(() => void check(), CHECK_EVERY_MS).unref();
      powerMonitor.on('resume', () => void check());
    },
    forceState: set,
  };
}

/**
 * The website may call an API on another origin (its config.json says where), and that API is what serves /downloads.
 * Without a config.json, or when it names no API, the website itself serves them.
 */
export async function updateFeedUrl(): Promise<string> {
  const site = getServerUrl();
  try {
    const res = await net.fetch(`${site}/config.json`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const { apiUrl } = (await res.json()) as { apiUrl?: unknown };
      const api = typeof apiUrl === 'string' ? normaliseServerUrl(apiUrl) : null;
      if (api) return `${api}/downloads/`;
    }
  } catch {
    /* offline or no config.json: use the website */
  }
  return `${site}/downloads/`;
}
