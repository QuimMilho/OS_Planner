import { Component, computed, inject, input, output, signal } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { TranslocoPipe } from '@jsverse/transloco';
import { VoiceBackground } from '../../data/voice-background';
import {
  BACKGROUND_LIMITS,
  BACKGROUND_PRESETS,
  isChosen,
  ownRef,
  slowHintFor,
  type BackgroundPref,
  type BlurLevel,
} from '../../data/voice-background-ids';
import { VoiceService } from '../../data/voice-service';

/**
 * The choices for the camera background: none, blur (light or strong), the pictures that come with the app and the person's own. Used by
 * Settings (with adding and removing pictures) and by the call bar's menu (choosing only). Choosing applies at once to a running camera.
 */
@Component({
  selector: 'app-background-choices',
  imports: [MatIconModule, TranslocoPipe],
  template: `
    <div class="bc" data-background-choices>
      @if (!bg.supported) {
        <p class="muted" role="status" data-background-unsupported>
          {{ 'voice.background.unsupported' | transloco }}
        </p>
      } @else {
        <div class="row" role="group" [attr.aria-label]="'voice.background.title' | transloco">
          <button
            type="button"
            class="chip"
            [attr.aria-pressed]="chosen({ kind: 'none' })"
            (click)="pick({ kind: 'none', blur: pref().blur, image: '' })"
            data-background-choice="none"
          >
            <mat-icon>block</mat-icon>{{ 'voice.background.none' | transloco }}
          </button>
          @for (level of levels; track level) {
            <button
              type="button"
              class="chip"
              [attr.aria-pressed]="chosen({ kind: 'blur', blur: level })"
              (click)="pick({ kind: 'blur', blur: level, image: pref().image })"
              [attr.data-background-choice]="'blur-' + level"
            >
              <mat-icon>blur_on</mat-icon
              >{{
                (level === 'light' ? 'voice.background.blurLight' : 'voice.background.blurStrong')
                  | transloco
              }}
            </button>
          }
        </div>

        <div class="label">{{ 'voice.background.presets' | transloco }}</div>
        <div class="grid" role="group" [attr.aria-label]="'voice.background.presets' | transloco">
          @for (p of presets; track p.id) {
            <button
              type="button"
              class="thumb"
              [attr.aria-pressed]="chosen({ kind: 'image', image: p.id })"
              [attr.aria-label]="'voice.background.preset.' + p.id | transloco"
              [attr.title]="'voice.background.preset.' + p.id | transloco"
              (click)="pick({ kind: 'image', blur: pref().blur, image: p.id })"
              [attr.data-background-choice]="'preset-' + p.id"
            >
              <img [src]="'backgrounds/' + p.file" alt="" width="96" height="54" loading="lazy" />
            </button>
          }
        </div>

        @if (manage() || bg.own().length) {
          <div class="label">{{ 'voice.background.own' | transloco }}</div>
          <div class="grid" role="group" [attr.aria-label]="'voice.background.own' | transloco">
            @for (o of bg.own(); track o.id) {
              <span class="own">
                <button
                  type="button"
                  class="thumb"
                  [attr.aria-pressed]="chosen({ kind: 'image', image: ref(o.id) })"
                  [attr.aria-label]="o.name"
                  [attr.title]="o.name"
                  (click)="pick({ kind: 'image', blur: pref().blur, image: ref(o.id) })"
                  [attr.data-background-choice]="'own-' + o.id"
                >
                  <img [src]="o.url" alt="" width="96" height="54" />
                </button>
                @if (manage()) {
                  <button
                    type="button"
                    class="x"
                    (click)="remove(o.id)"
                    [attr.aria-label]="('voice.background.remove' | transloco) + ': ' + o.name"
                    data-background-remove
                  >
                    <mat-icon>close</mat-icon>
                  </button>
                }
              </span>
            }
            @if (manage()) {
              <label class="add" [class.disabled]="full()">
                <mat-icon>add_photo_alternate</mat-icon>
                <span>{{ 'voice.background.add' | transloco }}</span>
                <input
                  type="file"
                  accept="image/*"
                  (change)="add($event)"
                  [disabled]="busy()"
                  data-background-add
                />
              </label>
            }
          </div>
          @if (manage()) {
            <p class="muted small">
              {{ 'voice.background.ownHint' | transloco: { max: limits.maxOwn } }}
            </p>
          }
        }

        @if (message(); as m) {
          <p class="warn" role="alert" data-background-message>
            {{ m | transloco: { max: limits.maxOwn } }}
          </p>
        }
        @if (slow()) {
          <p class="muted small" data-background-slow>
            {{ 'voice.background.slowHint' | transloco }}
          </p>
        }
      }
    </div>
  `,
  styles: `
    .bc {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .row,
    .grid {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .label {
      font-size: 12.5px;
      color: var(--text-dim);
    }
    .small {
      margin: 0;
      font-size: 12.5px;
    }
    .warn {
      margin: 0;
      color: var(--mat-sys-error);
      font-size: 13px;
    }
    .chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border: 1px solid var(--border);
      border-radius: 999px;
      background: var(--surface);
      color: var(--text);
      font: inherit;
      font-size: 13px;
      cursor: pointer;
    }
    .chip mat-icon {
      font-size: 18px;
      width: 18px;
      height: 18px;
    }
    .thumb {
      display: block;
      padding: 0;
      border: 2px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
      background: var(--surface-3);
      cursor: pointer;
      line-height: 0;
    }
    .thumb img {
      display: block;
      width: 96px;
      height: 54px;
      object-fit: cover;
    }
    .chip[aria-pressed='true'],
    .thumb[aria-pressed='true'] {
      border-color: var(--accent);
      box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 35%, transparent);
    }
    .chip[aria-pressed='true'] {
      background: color-mix(in srgb, var(--accent) 14%, var(--surface));
    }
    .chip:focus-visible,
    .thumb:focus-visible,
    .x:focus-visible,
    .add:focus-within {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .own {
      position: relative;
      display: inline-block;
    }
    .x {
      position: absolute;
      top: -6px;
      right: -6px;
      display: grid;
      place-items: center;
      width: 20px;
      height: 20px;
      padding: 0;
      border: 1px solid var(--border);
      border-radius: 50%;
      background: var(--surface);
      color: var(--text);
      cursor: pointer;
    }
    .x mat-icon {
      font-size: 14px;
      width: 14px;
      height: 14px;
    }
    .add {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border: 1px dashed var(--border);
      border-radius: 8px;
      font-size: 13px;
      color: var(--text);
      cursor: pointer;
    }
    .add.disabled {
      opacity: 0.55;
    }
    .add input {
      position: absolute;
      inset: 0;
      opacity: 0;
      cursor: pointer;
      width: 100%;
    }
  `,
})
export class BackgroundChoices {
  protected readonly bg = inject(VoiceBackground);
  private readonly voice = inject(VoiceService);

  /** Show adding and removing pictures (Settings). */
  readonly manage = input(false);
  /** The choice changed (so the preview next to it can follow). */
  readonly changed = output<BackgroundPref>();

  protected readonly pref = computed(() => this.bg.choice().background);
  protected readonly presets = BACKGROUND_PRESETS;
  protected readonly levels: BlurLevel[] = ['light', 'strong'];
  protected readonly limits = BACKGROUND_LIMITS;
  protected readonly busy = signal(false);
  protected readonly message = signal<string | null>(null);
  protected readonly full = computed(() => this.bg.own().length >= BACKGROUND_LIMITS.maxOwn);
  protected readonly slow = computed(() =>
    slowHintFor(this.pref(), navigator.hardwareConcurrency || 4),
  );

  constructor() {
    void this.bg.loadOwn();
  }

  protected ref = ownRef;

  protected chosen(entry: Parameters<typeof isChosen>[1]): boolean {
    return isChosen(this.pref(), entry);
  }

  protected pick(next: BackgroundPref): void {
    this.message.set(null);
    this.bg.select(next);
    this.changed.emit(next);
    void this.voice.applyBackground();
  }

  protected async add(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.message.set(null);
    this.busy.set(true);
    try {
      const result = await this.bg.add(file);
      if (result !== 'ok')
        this.message.set(
          result === 'limit'
            ? 'voice.background.limit'
            : result === 'tooBig'
              ? 'voice.background.tooBig'
              : result === 'type'
                ? 'voice.background.notImage'
                : 'voice.background.addFailed',
        );
    } finally {
      this.busy.set(false);
    }
  }

  protected async remove(id: string): Promise<void> {
    const wasUsed = this.pref().kind === 'image' && this.pref().image === ownRef(id);
    await this.bg.remove(id);
    if (wasUsed) {
      this.changed.emit(this.pref());
      void this.voice.applyBackground();
    }
  }
}
