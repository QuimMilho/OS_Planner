/** What the shell knows when it decides whether a downloaded update may restart the app on its own. */
export interface HiddenInstallContext {
  /** An update is downloaded and waiting. */
  ready: boolean;
  /** The window is hidden in the tray (not minimised, not on screen). */
  hidden: boolean;
  /** How long the window has been hidden, in milliseconds. */
  hiddenForMs: number;
  /** The website reported unsaved work, a call or an open dialog. */
  webBusy: boolean;
}

export const HIDDEN_INSTALL_AFTER_MS = 5 * 60_000;

/**
 * The only time the app restarts without being asked: it lives in the tray, nobody has looked at it for a while, and the
 * website says nothing is in progress. A visible window never restarts by itself (the person presses Update, or the update is
 * installed when the app is closed or started), and a busy page always wins.
 */
export function shouldInstallWhileHidden(ctx: HiddenInstallContext): boolean {
  if (!ctx.ready || !ctx.hidden || ctx.webBusy) return false;
  return ctx.hiddenForMs >= HIDDEN_INSTALL_AFTER_MS;
}
