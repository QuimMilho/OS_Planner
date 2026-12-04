import { Injectable, inject, signal } from '@angular/core';
import type { LocalVideoTrack } from 'livekit-client';
import type {
  BackgroundProcessorWrapper,
  SwitchBackgroundProcessorOptions,
} from '@livekit/track-processors';
import { Db } from './db';
import {
  BACKGROUND_LIMITS,
  BLUR_RADIUS,
  backgroundsSupported,
  checkSource,
  fitWithin,
  ownId,
  ownRef,
  presetFile,
  type BackgroundKind,
  type BackgroundPref,
  type ImageRefusal,
} from './voice-background-ids';
import { VoicePrefs } from './voice-prefs';

type Lib = typeof import('@livekit/track-processors');

/** Where the model and the WebAssembly runtime are served from: this website, never a CDN (see scripts/copy-mediapipe-assets.mjs). */
const assetPaths = (): { tasksVisionFileSet: string; modelAssetPath: string } => ({
  tasksVisionFileSet: new URL('mediapipe/wasm', document.baseURI).href,
  modelAssetPath: new URL('mediapipe/selfie_segmenter.tflite', document.baseURI).href,
});

export interface OwnBackground {
  id: string;
  name: string;
  /** An object URL for the thumbnail (revoked when the picture is removed). */
  url: string;
}

export type AddResult = 'ok' | 'limit' | ImageRefusal | 'failed';

/** A short, safe reason to show next to "the background could not start". */
export function reasonOf(e: unknown): string {
  const text = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
  return text.replace(/\s+/g, ' ').trim().slice(0, 140);
}

/**
 * Camera backgrounds: the person's own pictures (kept in this device's database only) and the processor that blurs or replaces the
 * background. Everything runs in the browser; the segmentation library is fetched only the first time a background is used.
 */
@Injectable({ providedIn: 'root' })
export class VoiceBackground {
  private readonly db = inject(Db);
  private readonly prefs = inject(VoicePrefs);

  /** False when this browser cannot run the segmentation: the options are then hidden and an explanation is shown. */
  readonly supported = backgroundsSupported();
  readonly own = signal<OwnBackground[]>([]);

  private lib: Promise<Lib> | null = null;
  private urls = new Map<string, string>();
  private chain: Promise<unknown> = Promise.resolve();

  readonly choice = this.prefs.data;

  select(pref: BackgroundPref): void {
    this.prefs.set('background', pref);
  }

  // --- the person's own pictures ---

  /** Reads the list of pictures (thumbnails) from this device's database. */
  async loadOwn(): Promise<void> {
    if (!this.db.current()) return;
    const rows = await this.db.db.voiceBackgrounds.orderBy('createdAt').toArray();
    const keep = new Set(rows.map((r) => r.id));
    for (const [id, url] of this.urls) {
      if (!keep.has(id)) {
        URL.revokeObjectURL(url);
        this.urls.delete(id);
      }
    }
    this.own.set(
      rows.map((r) => {
        let url = this.urls.get(r.id);
        if (!url) this.urls.set(r.id, (url = URL.createObjectURL(r.blob)));
        return { id: r.id, name: r.name, url };
      }),
    );
  }

  /** Adds a picture: only images, scaled down and re-encoded here, never uploaded. */
  async add(file: File): Promise<AddResult> {
    const refused = checkSource(file);
    if (refused) return refused;
    if (!this.db.current()) return 'failed';
    if ((await this.db.db.voiceBackgrounds.count()) >= BACKGROUND_LIMITS.maxOwn) return 'limit';
    let blob: Blob;
    try {
      blob = await downscale(file);
    } catch {
      // Not a picture the browser can read (a renamed file, a damaged one).
      return 'type';
    }
    if (blob.size > BACKGROUND_LIMITS.maxBytes) return 'tooBig';
    // Checked again after the (slow) scaling: two additions at once must not pass the limit together.
    const added = await this.db.db.transaction('rw', this.db.db.voiceBackgrounds, async () => {
      if ((await this.db.db.voiceBackgrounds.count()) >= BACKGROUND_LIMITS.maxOwn) return false;
      await this.db.db.voiceBackgrounds.add({
        id: crypto.randomUUID(),
        name: file.name.replace(/\.[^.]*$/, '').slice(0, 60) || 'image',
        blob,
        createdAt: Date.now(),
      });
      return true;
    });
    if (!added) return 'limit';
    await this.loadOwn();
    return 'ok';
  }

  /** Removes a picture; when it was the one in use the camera goes back to no background. */
  async remove(id: string): Promise<void> {
    if (this.db.current()) await this.db.db.voiceBackgrounds.delete(id);
    const pref = this.prefs.data().background;
    if (pref.kind === 'image' && pref.image === ownRef(id))
      this.select({ ...pref, kind: 'none', image: '' });
    await this.loadOwn();
  }

  /** The address the processor loads a picture from, or null when it is gone (another account's picture, removed). */
  async imageUrl(ref: string): Promise<string | null> {
    const own = ownId(ref);
    if (own) {
      if (!this.urls.has(own)) await this.loadOwn();
      return this.urls.get(own) ?? null;
    }
    const file = presetFile(ref);
    return file ? new URL(`backgrounds/${file}`, document.baseURI).href : null;
  }

  // --- the processor ---

  private load(): Promise<Lib> {
    return (this.lib ??= import('@livekit/track-processors').catch((e) => {
      this.lib = null;
      throw e;
    }));
  }

  /** What to ask the processor for. Null: the picture is gone. */
  private async options(pref: BackgroundPref): Promise<SwitchBackgroundProcessorOptions | null> {
    if (pref.kind === 'blur')
      return { mode: 'background-blur', blurRadius: BLUR_RADIUS[pref.blur] };
    if (pref.kind === 'image') {
      const imagePath = await this.imageUrl(pref.image);
      return imagePath ? { mode: 'virtual-background', imagePath } : null;
    }
    return { mode: 'disabled' };
  }

  /** A new processor for the choice (loads the library on first use). Null when there is nothing to apply. Throws when it cannot run here. */
  async create(pref: BackgroundPref): Promise<BackgroundProcessorWrapper | null> {
    if (pref.kind === 'none') return null;
    if (!this.supported) throw new Error('unsupported');
    const lib = await this.load();
    if (!lib.supportsBackgroundProcessors()) throw new Error('unsupported');
    const options = await this.options(pref);
    if (!options || options.mode === 'disabled') return null;
    return lib.BackgroundProcessor({ ...options, assetPaths: assetPaths() });
  }

  /**
   * Makes `track` show `pref`, without republishing it and without a gap: a processor already on the track is switched, a plain track gets
   * one, and "none" removes it (which releases the model). Calls are queued so quick clicks never overlap. Returns what is now in effect;
   * when the processor cannot run it is taken off again (the camera goes on without a background) and the error is thrown.
   */
  apply(track: LocalVideoTrack, pref: BackgroundPref): Promise<BackgroundKind> {
    const run = async (): Promise<BackgroundKind> => {
      const current = track.getProcessor() as BackgroundProcessorWrapper | undefined;
      try {
        if (pref.kind === 'none') {
          if (current) await track.stopProcessor();
          return 'none';
        }
        if (current && 'switchTo' in current) {
          const options = await this.options(pref);
          if (!options) throw new Error('missing');
          await current.switchTo(options);
          return pref.kind;
        }
        const processor = await this.create(pref);
        if (!processor) return 'none';
        try {
          await track.setProcessor(processor);
        } catch (e) {
          await processor.destroy().catch(() => undefined);
          throw e;
        }
        return pref.kind;
      } catch (e) {
        await track.stopProcessor().catch(() => undefined);
        throw e;
      }
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

/** Scales a picture down on a canvas (longest side at most 1280) and encodes it as WebP, or JPEG where WebP is not available. */
async function downscale(file: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  try {
    const { width, height } = fitWithin(bitmap.width, bitmap.height, BACKGROUND_LIMITS.maxSide);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no canvas');
    ctx.drawImage(bitmap, 0, 0, width, height);
    for (const type of ['image/webp', 'image/jpeg']) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.85));
      if (blob && blob.type === type) return blob;
    }
    throw new Error('cannot encode');
  } finally {
    bitmap.close();
  }
}
