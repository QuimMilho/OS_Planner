import { Component, computed, input, model, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslocoPipe } from '@jsverse/transloco';
import { contrastRatio, LABEL_COLORS, textColorOn } from '@os-planner/shared/boards';

/** The surface of a card in the light and the dark themes: a colour too close to one of them is hard to see on it. */
export const CARD_SURFACE = { light: '#ffffff', dark: '#1c1b1f' } as const;
/** Below this the colour is hard to tell from the card behind it (WCAG asks 3:1 for a graphic object). */
export const MIN_CONTRAST = 3;

/** On which cards a colour has less than 3:1 against the card itself. Only a warning: any colour can be saved. */
export function lowContrastCards(hex: string): ('light' | 'dark')[] {
  if (normalizeHex(hex) === null) return [];
  return (['light', 'dark'] as const).filter((k) => contrastRatio(hex, CARD_SURFACE[k]) < MIN_CONTRAST);
}

/** Normalises `#ABC123` to `#abc123`; null for anything that is not exactly `#rrggbb`. */
export function normalizeHex(text: string): string | null {
  const t = text.trim();
  return /^#[0-9a-fA-F]{6}$/.test(t) ? t.toLowerCase() : null;
}

/**
 * A colour: the preset swatches, a custom colour (the browser's picker) and the hex text. `[(value)]` is `#rrggbb`, or null when
 * `allowNone` is on and the person chose no colour. Text that is not a colour keeps the old value and says so.
 */
@Component({
  selector: 'app-color-field',
  imports: [FormsModule, TranslocoPipe],
  template: `
    <div class="field" role="radiogroup" [attr.aria-label]="label() || ('color.preset' | transloco)" data-color-field>
      @if (allowNone()) {
        <button type="button" class="swatch none" role="radio" [attr.aria-checked]="value() === null" [class.on]="value() === null" (click)="value.set(null)" [attr.aria-label]="'color.none' | transloco" data-color-none>∅</button>
      }
      @for (c of colors; track c) {
        <button type="button" class="swatch" role="radio" [attr.aria-checked]="value() === c" [class.on]="value() === c" [style.background]="c" (click)="value.set(c)" [attr.aria-label]="c"></button>
      }
      <label class="swatch custom" [class.on]="isCustom()" [style.background]="isCustom() ? value() : null" [attr.title]="'color.custom' | transloco">
        <input type="color" [value]="value() ?? '#3b82f6'" (input)="value.set($any($event.target).value)" [attr.aria-label]="'color.custom' | transloco" data-color-custom />
      </label>
      <input
        type="text"
        class="hex"
        maxlength="7"
        spellcheck="false"
        [class.bad]="bad()"
        [ngModel]="text()"
        (ngModelChange)="typed($event)"
        (blur)="settle()"
        [attr.aria-label]="'color.hex' | transloco"
        [attr.aria-invalid]="bad()"
        placeholder="#rrggbb"
        data-color-hex
      />
    </div>
    @if (bad()) {
      <p class="err" role="alert">{{ 'color.hexInvalid' | transloco }}</p>
    }
    @if (preview() && value(); as c) {
      <p class="prev" data-color-preview><span class="chip" [style.background]="c" [style.color]="textOn(c)">{{ preview() }}</span></p>
    }
    @if (warn(); as w) {
      <p class="warn" role="status" data-color-warning>
        @if (w[0] === 'light') {
          {{ 'color.lowContrast.light' | transloco }}
        } @else {
          {{ 'color.lowContrast.dark' | transloco }}
        }
      </p>
    }
  `,
  styles: `
    :host { display: block; }
    .field { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .swatch { width: 24px; height: 24px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; padding: 0; display: inline-grid; place-items: center; position: relative; overflow: hidden; color: var(--text-dim); font: inherit; font-size: 13px; background: var(--surface-3); }
    .swatch.on { border-color: var(--text); }
    .swatch:focus-visible, .swatch:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
    .swatch.custom { background: conic-gradient(#ef4444, #eab308, #22c55e, #3b82f6, #a855f7, #ef4444); }
    .swatch.custom input { position: absolute; inset: 0; opacity: 0; width: 100%; height: 100%; cursor: pointer; }
    .hex { width: 84px; font: inherit; font-size: 13px; color: var(--text); background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 4px 6px; }
    .hex.bad { border-color: var(--mat-sys-error); }
    .err { margin: 4px 0 0; font-size: 12px; color: var(--mat-sys-error); }
    .warn { margin: 4px 0 0; font-size: 12px; color: var(--text-dim); }
    .prev { margin: 6px 0 0; }
    .chip { display: inline-block; padding: 0 8px; border-radius: 10px; font-size: 11px; line-height: 18px; }
  `,
})
export class ColorField {
  readonly value = model<string | null>('#3b82f6');
  readonly allowNone = input(false);
  readonly label = input('');
  /** The name to show on a live chip of the colour (labels do; a column does not). */
  readonly preview = input('');

  protected readonly colors = LABEL_COLORS;
  private readonly draft = signal<string | null>(null);
  protected readonly text = computed(() => this.draft() ?? this.value() ?? '');
  protected readonly bad = computed(() => this.draft() !== null && this.draft() !== '' && normalizeHex(this.draft()!) === null);
  protected readonly warn = computed(() => {
    const v = this.value();
    // the presets are known to work (the chip has its own readable text); only a colour the person chose is checked
    const w = v && !(this.colors as readonly string[]).includes(v) ? lowContrastCards(v) : [];
    return w.length ? w : null;
  });
  protected textOn(c: string): string {
    return textColorOn(c);
  }
  protected readonly isCustom = computed(() => !!this.value() && !(this.colors as readonly string[]).includes(this.value()!));

  protected typed(text: string): void {
    this.draft.set(text);
    const hex = normalizeHex(text);
    if (hex) {
      this.value.set(hex);
      this.draft.set(null);
    }
  }

  /** Leaving the field with text that is not a colour puts the old value back (the error was shown while typing). */
  protected settle(): void {
    if (this.draft() !== null && !this.bad()) this.draft.set(null);
  }
}
