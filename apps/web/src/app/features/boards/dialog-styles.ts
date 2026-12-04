/** Rows, swatches and the like shared by the board dialogs and the labels manager. */
export const DIALOG_STYLES = `
  .row { display: flex; align-items: center; gap: 8px; margin: 6px 0; flex-wrap: wrap; }
  .row input[type='text'], .row input[type='number'], .row select, textarea, .field { font: inherit; color: inherit; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 6px 8px; }
  .row input.grow, .grow { flex: 1; min-width: 120px; }
  .row input[type='number'] { width: 70px; }
  .swatches { display: flex; gap: 6px; flex-wrap: wrap; }
  .swatch { width: 24px; height: 24px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; padding: 0; }
  .swatch.on { border-color: var(--text); }
  h3 { margin: 18px 0 6px; font-size: 14px; }
  .muted { color: var(--text-dim); font-size: 13px; }
  .chip { display: inline-block; padding: 2px 10px; border-radius: 12px; font-size: 13px; }
  .err { color: var(--mat-sys-error); }
  textarea { width: 100%; box-sizing: border-box; min-height: 56px; }
  button.icon { background: none; border: 0; color: var(--text-dim); cursor: pointer; padding: 4px; border-radius: 6px; display: grid; place-items: center; }
  button.icon:hover { background: var(--surface-3); }
`;
