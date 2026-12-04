import {
  Component,
  ElementRef,
  OnDestroy,
  afterNextRender,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { TranslocoPipe } from '@jsverse/transloco';
import type { LocalVideoTrack } from 'livekit-client';
import { VoiceBackground, reasonOf } from '../../data/voice-background';
import {
  BACKGROUND_CAPTURE,
  type BackgroundKind,
  type BackgroundPref,
} from '../../data/voice-background-ids';
import { VoicePrefs } from '../../data/voice-prefs';
import { BackgroundChoices } from './background-choices';

/**
 * Settings → Voice & video → Camera background: the choices and a live preview. The preview opens its own camera (started by the person,
 * not by opening the page) and closes when the block leaves the screen, the tab is hidden or the page is left.
 */
@Component({
  selector: 'app-background-block',
  imports: [MatButtonModule, MatIconModule, TranslocoPipe, BackgroundChoices],
  template: `
    <fieldset class="bb" data-background-block>
      <legend>{{ 'voice.background.title' | transloco }}</legend>
      <p class="muted small" data-background-privacy>
        {{ 'voice.background.privacy' | transloco }}
      </p>
      @if (bg.supported) {
        <div class="stage" [class.on]="live()" [attr.data-background]="active()">
          <video
            #video
            muted
            playsinline
            [hidden]="!live()"
            [attr.aria-label]="'voice.background.preview' | transloco"
            data-background-preview
          ></video>
          @if (!live()) {
            <mat-icon class="ph" aria-hidden="true">videocam_off</mat-icon>
          }
        </div>
        <div>
          <button
            mat-stroked-button
            type="button"
            (click)="live() || starting() ? stop() : start()"
            data-action="background-preview"
          >
            <mat-icon>{{ live() || starting() ? 'stop' : 'videocam' }}</mat-icon>{{
              (live() || starting() ? 'voice.background.previewStop' : 'voice.background.preview')
                | transloco
            }}
          </button>
        </div>
        @if (denied()) {
          <p class="warn" role="alert" data-background-denied>
            {{ 'voice.blocked.camera' | transloco }}
          </p>
        }
        @if (failure(); as why) {
          <p class="warn" role="alert" data-background-failed>
            {{ 'voice.background.failed' | transloco: { reason: why } }}
          </p>
        }
      }
      <app-background-choices [manage]="true" (changed)="onChoice($event)" />
    </fieldset>
  `,
  styles: `
    .bb {
      display: flex;
      flex-direction: column;
      gap: 10px;
      margin: 0;
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 10px;
      min-width: 0;
    }
    .bb legend {
      padding: 0 6px;
      font-size: 13px;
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
    .stage {
      position: relative;
      display: grid;
      place-items: center;
      aspect-ratio: 16 / 9;
      width: 100%;
      max-width: 360px;
      border-radius: 10px;
      overflow: hidden;
      background: var(--surface-3);
      color: var(--text-dim);
    }
    video {
      width: 100%;
      height: 100%;
      object-fit: cover;
      /* The self-view is mirrored, as in a mirror (what is sent is not). */
      transform: scaleX(-1);
    }
    .ph {
      font-size: 40px;
      width: 40px;
      height: 40px;
    }
  `,
})
export class BackgroundBlock implements OnDestroy {
  protected readonly bg = inject(VoiceBackground);
  private readonly prefs = inject(VoicePrefs);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly video = viewChild<ElementRef<HTMLVideoElement>>('video');

  protected readonly live = signal(false);
  protected readonly starting = signal(false);
  protected readonly denied = signal(false);
  protected readonly failure = signal<string | null>(null);
  /** What the preview really shows (a failed background leaves the plain camera). */
  protected readonly active = signal<BackgroundKind>('none');

  private track: LocalVideoTrack | null = null;
  private run = 0;
  private observer?: IntersectionObserver;
  private readonly onHidden = (): void => {
    if (document.hidden) this.stop();
  };

  constructor() {
    afterNextRender(() => {
      document.addEventListener('visibilitychange', this.onHidden);
      if (typeof IntersectionObserver !== 'undefined') {
        this.observer = new IntersectionObserver((entries) => {
          if (entries.some((e) => !e.isIntersecting)) this.stop();
        });
        this.observer.observe(this.host.nativeElement);
      }
    });
  }

  ngOnDestroy(): void {
    document.removeEventListener('visibilitychange', this.onHidden);
    this.observer?.disconnect();
    this.stop();
  }

  protected async start(): Promise<void> {
    this.stop();
    const run = ++this.run;
    this.starting.set(true);
    this.denied.set(false);
    this.failure.set(null);
    let track: LocalVideoTrack | null = null;
    try {
      const lk = await import('livekit-client');
      const id = this.prefs.data().cameraId;
      const wanted = this.prefs.data().background.kind !== 'none';
      track = await lk.createLocalVideoTrack({
        ...(id ? { deviceId: id } : {}),
        ...(wanted ? { resolution: { ...BACKGROUND_CAPTURE } } : {}),
      });
      if (run !== this.run) return void track.stop();
      this.track = track;
      await this.applyTo(track);
      if (run !== this.run) return;
      const el = this.video()?.nativeElement;
      if (el) track.attach(el);
      this.live.set(true);
    } catch (e) {
      track?.stop();
      if (this.track === track) this.track = null;
      if (run === this.run) {
        const name = (e as { name?: string } | null)?.name;
        if (
          name === 'NotAllowedError' ||
          name === 'SecurityError' ||
          name === 'PermissionDeniedError'
        )
          this.denied.set(true);
        else this.failure.set(reasonOf(e) || 'camera');
      }
    } finally {
      if (run === this.run) this.starting.set(false);
    }
  }

  protected stop(): void {
    this.run++;
    this.starting.set(false);
    const track = this.track;
    this.track = null;
    if (track) {
      const el = this.video()?.nativeElement;
      if (el) track.detach(el);
      track.stop();
    }
    this.live.set(false);
    this.active.set('none');
  }

  /** The person chose another background: the running preview follows. */
  protected onChoice(_pref: BackgroundPref): void {
    this.failure.set(null);
    if (this.track) void this.applyTo(this.track);
  }

  private async applyTo(track: LocalVideoTrack): Promise<void> {
    try {
      this.active.set(await this.bg.apply(track, this.prefs.data().background));
    } catch (e) {
      // The camera keeps running without a background.
      this.active.set('none');
      this.failure.set(reasonOf(e) || 'failed');
    }
  }
}
