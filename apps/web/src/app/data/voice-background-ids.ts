/** What the camera shows behind the person. Pure data and rules (no Angular, no browser objects other than in the two helpers marked), so they can be tested alone. */

export type BackgroundKind = 'none' | 'blur' | 'image';
export type BlurLevel = 'light' | 'strong';

export interface BackgroundPref {
  kind: BackgroundKind;
  blur: BlurLevel;
  /** A preset id, or `own:<id>` for a picture the person added. */
  image: string;
}

export const DEFAULT_BACKGROUND: BackgroundPref = { kind: 'none', blur: 'light', image: '' };

/** The pictures that come with the app (project-made, in `public/backgrounds/`; see its CREDITS.md). */
export const BACKGROUND_PRESETS = [
  { id: 'office', file: 'office.jpg' },
  { id: 'shelves', file: 'shelves.jpg' },
  { id: 'loft', file: 'loft.jpg' },
  { id: 'dusk', file: 'dusk.jpg' },
  { id: 'mint', file: 'mint.jpg' },
  { id: 'wall', file: 'wall.jpg' },
] as const;
export type BackgroundPresetId = (typeof BACKGROUND_PRESETS)[number]['id'];

export const BACKGROUND_LIMITS = {
  /** Pictures the person may keep. */
  maxOwn: 6,
  /** Longest side after downscaling, in pixels. */
  maxSide: 1280,
  /** Size after downscaling. */
  maxBytes: 5 * 1024 * 1024,
  /** A source file larger than this is refused without being read (a decoded photo of this size already costs a lot of memory). */
  maxSourceBytes: 40 * 1024 * 1024,
} as const;

/** Blur radius handed to the processor (its own default is 10). */
export const BLUR_RADIUS: Record<BlurLevel, number> = { light: 6, strong: 18 };

/** The camera is captured at most this large while a background is on (segmenting every frame costs CPU/GPU). */
export const BACKGROUND_CAPTURE = { width: 1280, height: 720, frameRate: 30 } as const;

export const OWN_PREFIX = 'own:';
export const ownRef = (id: string): string => `${OWN_PREFIX}${id}`;
export const ownId = (ref: string): string | null =>
  ref.startsWith(OWN_PREFIX) ? ref.slice(OWN_PREFIX.length) : null;
export const presetFile = (id: string): string | null =>
  BACKGROUND_PRESETS.find((p) => p.id === id)?.file ?? null;

/** Stored preferences are untrusted (another version, hand edits): anything unknown becomes "no background". */
export function readBackground(raw: unknown): BackgroundPref {
  if (!raw || typeof raw !== 'object') return DEFAULT_BACKGROUND;
  const r = raw as Partial<Record<keyof BackgroundPref, unknown>>;
  const kind: BackgroundKind = r.kind === 'blur' || r.kind === 'image' ? r.kind : 'none';
  const blur: BlurLevel = r.blur === 'strong' ? 'strong' : 'light';
  const image = typeof r.image === 'string' && r.image.length <= 80 ? r.image : '';
  // A picture choice without a picture is no choice.
  if (kind === 'image' && !image) return { kind: 'none', blur, image };
  return { kind, blur, image };
}

/** Whether `pref` is the lit choice of the given menu entry. */
export function isChosen(
  pref: BackgroundPref,
  entry: { kind: 'none' } | { kind: 'blur'; blur: BlurLevel } | { kind: 'image'; image: string },
): boolean {
  if (pref.kind !== entry.kind) return false;
  if (entry.kind === 'blur') return pref.blur === entry.blur;
  if (entry.kind === 'image') return pref.image === entry.image;
  return true;
}

/** The size a picture is scaled to: its longest side at most `max`, the proportions kept, never enlarged. */
export function fitWithin(
  width: number,
  height: number,
  max: number,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= max) return { width, height };
  const k = max / longest;
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

export type ImageRefusal = 'type' | 'tooBig';

/** Looked at before the file is read: only pictures, and not absurdly large ones. */
export function checkSource(file: { type: string; size: number }): ImageRefusal | null {
  if (!/^image\/[a-z0-9.+-]+$/i.test(file.type) || file.type === 'image/svg+xml') return 'type';
  if (file.size > BACKGROUND_LIMITS.maxSourceBytes) return 'tooBig';
  return null;
}

/** The slow-computer hint applies to the two choices that cost the most. */
export function slowHintFor(pref: Pick<BackgroundPref, 'kind' | 'blur'>, cores: number): boolean {
  return cores <= 2 && (pref.kind === 'image' || (pref.kind === 'blur' && pref.blur === 'strong'));
}

/**
 * Whether this browser can run the segmentation at all (a quick look before anything is loaded; the library repeats the check when it
 * starts). Needs OffscreenCanvas, VideoFrame, createImageBitmap, WebGL 2 and a way to read the camera frames.
 */
export function backgroundsSupported(): boolean {
  try {
    if (
      typeof OffscreenCanvas === 'undefined' ||
      typeof VideoFrame === 'undefined' ||
      typeof createImageBitmap === 'undefined'
    )
      return false;
    if (typeof Worker === 'undefined') return false;
    const frames =
      'MediaStreamTrackProcessor' in globalThis ||
      (typeof HTMLCanvasElement !== 'undefined' && 'captureStream' in HTMLCanvasElement.prototype);
    return frames && !!document.createElement('canvas').getContext('webgl2');
  } catch {
    return false;
  }
}
