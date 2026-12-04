/**
 * What the shell knows about updates, as a plain value the website can show. A pure state machine driven by the
 * events electron-updater emits, so the order of events can be tested without Electron.
 *
 *   unsupported   this install cannot replace itself (portable .exe, deb/rpm, development): it never leaves this state
 *   idle          nothing checked yet
 *   checking      asking the feed
 *   downloading   a newer version is coming down, in the background
 *   ready         downloaded: installed when the app quits, at the next launch, or when the person presses Update
 *   up-to-date    the last check found nothing newer
 *   error         the last check or download failed (offline, no feed, a bad file)
 */
export type UpdateState =
  | { kind: 'unsupported' }
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'downloading'; percent: number }
  | { kind: 'ready'; version: string }
  | { kind: 'up-to-date' }
  | { kind: 'error'; message: string };

export type UpdateEvent =
  | { type: 'checking-for-update' }
  | { type: 'update-available'; version?: string }
  | { type: 'download-progress'; percent: number }
  | { type: 'update-not-available' }
  | { type: 'update-downloaded'; version: string }
  | { type: 'error'; message: string };

export const INITIAL_UPDATE_STATE: UpdateState = { kind: 'idle' };

const clampPercent = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.min(100, Math.floor(value))) : 0;

/**
 * The next state. An update that is already downloaded stays `ready` through later checks, progress and errors (only a
 * newer download replaces it): a failed check must never take the Update button away.
 */
export function reduceUpdateState(state: UpdateState, event: UpdateEvent): UpdateState {
  if (state.kind === 'unsupported') return state;
  if (event.type === 'update-downloaded') return { kind: 'ready', version: event.version };
  if (state.kind === 'ready') return state;
  switch (event.type) {
    case 'checking-for-update':
      return { kind: 'checking' };
    case 'update-available':
      return { kind: 'downloading', percent: 0 };
    case 'download-progress':
      return { kind: 'downloading', percent: clampPercent(event.percent) };
    case 'update-not-available':
      return { kind: 'up-to-date' };
    case 'error':
      return { kind: 'error', message: event.message.slice(0, 300) };
  }
}

/** True when two states would look the same to the person (so listeners are not told twice). */
export const sameUpdateState = (a: UpdateState, b: UpdateState): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** What an untrusted caller may have sent, narrowed to a state (used by the test hook and by anything that reads one back). */
export function asUpdateState(value: unknown): UpdateState | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  switch (v['kind']) {
    case 'unsupported':
    case 'idle':
    case 'checking':
    case 'up-to-date':
      return { kind: v['kind'] };
    case 'downloading':
      return { kind: 'downloading', percent: clampPercent(Number(v['percent'])) };
    case 'ready':
      return typeof v['version'] === 'string' && v['version']
        ? { kind: 'ready', version: v['version'].slice(0, 40) }
        : null;
    case 'error':
      return { kind: 'error', message: String(v['message'] ?? '').slice(0, 300) };
    default:
      return null;
  }
}
