import { SoundGate, type SoundId, type SoundPrefs } from './voice-sound-ids';

/** The window event every requested (and allowed) sound sends, played or not, so tests need no audio capture. */
export const SOUND_EVENT = 'os-planner:sound';

interface Voice {
  /** File in `public/sounds/` (without the extension). */
  file: string;
  /** Pitch: related sounds share a file at a different speed. */
  rate: number;
  /** This sound's own loudness (the master volume is multiplied with it). */
  level: number;
}

const FILES: Record<SoundId, Voice> = {
  self_join: { file: 'join', rate: 1, level: 1 },
  other_join: { file: 'join', rate: 1.25, level: 0.7 },
  self_leave: { file: 'leave', rate: 1, level: 1 },
  other_leave: { file: 'leave', rate: 1.25, level: 0.7 },
  stream_start: { file: 'stream-start', rate: 1, level: 0.8 },
  stream_stop: { file: 'stream-stop', rate: 1, level: 0.8 },
  self_stream_start: { file: 'stream-start', rate: 1.25, level: 0.8 },
  self_stream_stop: { file: 'stream-stop', rate: 1.25, level: 0.8 },
  mute: { file: 'mute', rate: 1, level: 0.9 },
  unmute: { file: 'unmute', rate: 1, level: 0.9 },
  deafen: { file: 'mute', rate: 0.8, level: 0.9 },
  undeafen: { file: 'unmute', rate: 0.8, level: 0.9 },
  moderated: { file: 'moderated', rate: 1, level: 1 },
  disconnected: { file: 'disconnected', rate: 1, level: 1 },
  reconnected: { file: 'reconnected', rate: 1, level: 1 },
};
const MAX_AT_ONCE = 2;
const SOUND_DIR = '/sounds/';

interface Settings {
  sounds: SoundPrefs;
  speakerId: string;
}

/**
 * The short sounds of a voice channel. Loaded with the first join (never in the first load of the website); plays on the speaker the person
 * chose, at the one volume they set, and keeps bursts (ten people joining at once) from turning into noise. What a person hears is only
 * ever a second signal: every event also shows on screen.
 */
export class VoiceSounds {
  private readonly gate = new SoundGate();
  private readonly buffers = new Map<string, Promise<AudioBuffer | null>>();
  private ctx: AudioContext | null = null;
  private sink: string | null = null;
  private target: AudioNode | null = null;
  private element: HTMLAudioElement | null = null;
  private playing = 0;

  constructor(
    private readonly settings: () => Settings,
    private readonly deafened: () => boolean,
  ) {}

  /** Called from the join click (a user gesture): wakes the audio system and fetches the files once, so they are also there offline. */
  unlock(): void {
    const ctx = this.context();
    if (ctx?.state === 'suspended') void ctx.resume().catch(() => undefined);
    for (const file of new Set(Object.values(FILES).map((v) => v.file))) void this.buffer(file);
  }

  /** A sound for something that happened. Does nothing if the person switched it off. */
  play(id: SoundId): void {
    const { sounds } = this.settings();
    if (!this.gate.allow(id, sounds, this.deafened())) return;
    this.request(id, false);
  }

  /** The ▶ button in Settings: plays even if the event is off, as long as the volume is up. */
  preview(id: SoundId): void {
    if (this.settings().sounds.volume <= 0) return;
    this.request(id, true);
  }

  close(): void {
    this.element?.pause();
    this.element = null;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
    this.target = null;
    this.sink = null;
  }

  private request(id: SoundId, preview: boolean): void {
    dispatchEvent(new CustomEvent(SOUND_EVENT, { detail: { id, preview } }));
    void this.sound(id).catch(() => undefined);
  }

  private context(): AudioContext | null {
    if (!this.ctx) {
      try {
        this.ctx = new AudioContext({ latencyHint: 'interactive' });
      } catch {
        return null;
      }
    }
    return this.ctx;
  }

  private buffer(file: string): Promise<AudioBuffer | null> {
    let found = this.buffers.get(file);
    if (!found) {
      found = this.load(file);
      this.buffers.set(file, found);
      // a file that did not come (offline, not there yet) is tried again next time
      void found.then((b) => b ?? this.buffers.delete(file));
    }
    return found;
  }

  private async load(file: string): Promise<AudioBuffer | null> {
    const ctx = this.context();
    if (!ctx) return null;
    try {
      const res = await fetch(`${SOUND_DIR}${file}.mp3`);
      if (!res.ok) return null;
      return await ctx.decodeAudioData(await res.arrayBuffer());
    } catch {
      return null;
    }
  }

  /** The place the sound goes to: the chosen speaker, else the default one. */
  private async output(ctx: AudioContext, speakerId: string): Promise<AudioNode> {
    if (this.target && this.sink === speakerId) return this.target;
    this.sink = speakerId;
    this.element?.pause();
    this.element = null;
    this.target = ctx.destination;
    const withSink = ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
    try {
      if (typeof withSink.setSinkId === 'function') {
        await withSink.setSinkId(speakerId);
      } else if (speakerId) {
        // the context cannot choose a speaker, but an audio element can: play the context's output through one
        const el = new Audio() as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
        if (typeof el.setSinkId === 'function') {
          const stream = ctx.createMediaStreamDestination();
          await el.setSinkId(speakerId);
          el.srcObject = stream.stream;
          await el.play();
          this.element = el;
          this.target = stream;
        }
      }
    } catch {
      // the speaker went away: back to the default one, and try again at the next sound
      this.target = ctx.destination;
      this.sink = null;
      if (typeof withSink.setSinkId === 'function')
        await withSink.setSinkId('').catch(() => undefined);
    }
    return this.target;
  }

  private async sound(id: SoundId): Promise<void> {
    const ctx = this.context();
    if (!ctx || this.playing >= MAX_AT_ONCE) return;
    const voice = FILES[id];
    const buffer = await this.buffer(voice.file);
    if (!buffer) return;
    // before the first click the browser keeps the context asleep: do not queue sounds for later
    if (ctx.state === 'suspended')
      await Promise.race([
        ctx.resume().catch(() => undefined),
        new Promise((r) => setTimeout(r, 150)),
      ]);
    if (ctx.state !== 'running' || this.playing >= MAX_AT_ONCE) return;
    const { sounds, speakerId } = this.settings();
    const out = await this.output(ctx, speakerId);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = voice.rate;
    const gain = ctx.createGain();
    gain.gain.value = (sounds.volume / 100) * voice.level;
    source.connect(gain).connect(out);
    this.playing++;
    source.onended = () => {
      this.playing--;
      source.disconnect();
      gain.disconnect();
    };
    source.start();
  }
}
