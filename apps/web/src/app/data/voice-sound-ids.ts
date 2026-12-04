/** The sounds of a voice channel (phase 20). Only names and groups live here, so Settings and the preferences can use them without the audio code. */
export const SOUND_IDS = [
  'self_join',
  'self_leave',
  'other_join',
  'other_leave',
  'stream_start',
  'stream_stop',
  'self_stream_start',
  'self_stream_stop',
  'mute',
  'unmute',
  'deafen',
  'undeafen',
  'moderated',
  'disconnected',
  'reconnected',
] as const;
export type SoundId = (typeof SOUND_IDS)[number];

/** What Settings switches on and off: one checkbox and one preview per group. */
export const SOUND_GROUPS = {
  people: { ids: ['self_join', 'self_leave', 'other_join', 'other_leave'], preview: 'other_join' },
  stream: {
    ids: ['stream_start', 'stream_stop', 'self_stream_start', 'self_stream_stop'],
    preview: 'stream_start',
  },
  self: { ids: ['mute', 'unmute', 'deafen', 'undeafen'], preview: 'mute' },
  moderation: { ids: ['moderated'], preview: 'moderated' },
  connection: { ids: ['disconnected', 'reconnected'], preview: 'disconnected' },
} as const satisfies Record<string, { ids: readonly SoundId[]; preview: SoundId }>;
export type SoundGroup = keyof typeof SOUND_GROUPS;
export const SOUND_GROUP_NAMES = Object.keys(SOUND_GROUPS) as SoundGroup[];

/** What other people do. While you are deafened these stay silent; everything else is about you and still plays. */
const OTHERS = new Set<SoundId>(['other_join', 'other_leave', 'stream_start', 'stream_stop']);
export const isOtherPersonsSound = (id: SoundId): boolean => OTHERS.has(id);

export interface SoundPrefs {
  /** 0–100 (%). */
  volume: number;
  /** A missing event is on. */
  events: Partial<Record<SoundId, boolean>>;
}
export const DEFAULT_SOUNDS: SoundPrefs = { volume: 70, events: {} };

/** Whatever was stored (an older version, a hand-edited value) as a valid setting: everything on at the default volume where it says nothing. */
export function readSounds(saved: unknown): SoundPrefs {
  const s = (saved && typeof saved === 'object' ? saved : {}) as Partial<SoundPrefs>;
  const events: Partial<Record<SoundId, boolean>> = {};
  if (s.events && typeof s.events === 'object')
    for (const id of SOUND_IDS) if (typeof s.events[id] === 'boolean') events[id] = s.events[id];
  const v = typeof s.volume === 'number' && Number.isFinite(s.volume) ? s.volume : NaN;
  return {
    volume: Number.isNaN(v) ? DEFAULT_SOUNDS.volume : Math.min(100, Math.max(0, Math.round(v))),
    events,
  };
}

export const soundOn = (p: SoundPrefs, id: SoundId): boolean => p.events[id] !== false;

/** Decides whether a requested sound may be played: switched on, audible, not somebody else's while deafened, and not one of a burst. */
export class SoundGate {
  static readonly BURST_MS = 250;
  private readonly last = new Map<SoundId, number>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  allow(id: SoundId, p: SoundPrefs, deafened: boolean): boolean {
    if (p.volume <= 0 || !soundOn(p, id)) return false;
    if (deafened && isOtherPersonsSound(id)) return false;
    const t = this.now();
    const before = this.last.get(id);
    if (before !== undefined && t - before < SoundGate.BURST_MS) return false;
    this.last.set(id, t);
    return true;
  }
}
