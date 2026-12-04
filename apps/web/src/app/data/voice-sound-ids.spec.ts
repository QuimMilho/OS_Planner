import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SOUNDS,
  SOUND_GROUPS,
  SOUND_IDS,
  SoundGate,
  isOtherPersonsSound,
  readSounds,
  type SoundPrefs,
} from './voice-sound-ids';

const ON: SoundPrefs = { volume: 70, events: {} };

describe('readSounds', () => {
  it('turns an old stored value without sounds into everything on at the default volume', () => {
    expect(readSounds(undefined)).toEqual(DEFAULT_SOUNDS);
    expect(readSounds(null)).toEqual(DEFAULT_SOUNDS);
    expect(readSounds('loud')).toEqual(DEFAULT_SOUNDS);
    expect(readSounds({}).volume).toBe(70);
  });

  it('keeps valid saved values and drops invalid ones', () => {
    const p = readSounds({ volume: 30.4, events: { mute: false, nope: false, unmute: 'no' } });
    expect(p).toEqual({ volume: 30, events: { mute: false } });
    expect(readSounds({ volume: 900 }).volume).toBe(100);
    expect(readSounds({ volume: -5 }).volume).toBe(0);
    expect(readSounds({ volume: 'x' }).volume).toBe(70);
  });
});

describe('groups', () => {
  it('cover every sound exactly once', () => {
    const all = Object.values(SOUND_GROUPS).flatMap((g) => [...g.ids]);
    expect([...all].sort()).toEqual([...SOUND_IDS].sort());
  });
});

describe('SoundGate', () => {
  it('lets one sound of a kind through in a burst of five within 100 ms', () => {
    let t = 1000;
    const gate = new SoundGate(() => t);
    let allowed = 0;
    for (let i = 0; i < 5; i++) {
      if (gate.allow('other_join', ON, false)) allowed++;
      t += 20;
    }
    expect(allowed).toBe(1);
    t += 300;
    expect(gate.allow('other_join', ON, false)).toBe(true);
  });

  it('keeps kinds apart', () => {
    const gate = new SoundGate(() => 5);
    expect(gate.allow('other_join', ON, false)).toBe(true);
    expect(gate.allow('other_leave', ON, false)).toBe(true);
  });

  it('refuses a switched-off event, and everything at volume 0', () => {
    const gate = new SoundGate(() => 0);
    expect(gate.allow('mute', { volume: 70, events: { mute: false } }, false)).toBe(false);
    expect(gate.allow('unmute', { volume: 70, events: { mute: false } }, false)).toBe(true);
    expect(gate.allow('mute', { volume: 0, events: {} }, false)).toBe(false);
  });

  it('a refused sound does not start the burst window of the next one', () => {
    let t = 0;
    const gate = new SoundGate(() => t);
    expect(gate.allow('other_join', { volume: 70, events: { other_join: false } }, false)).toBe(
      false,
    );
    t = 10;
    expect(gate.allow('other_join', ON, false)).toBe(true);
  });

  it('while deafened only the sounds about other people stay silent', () => {
    let t = 0;
    const gate = new SoundGate(() => (t += 1000));
    for (const id of SOUND_IDS) expect(gate.allow(id, ON, true), id).toBe(!isOtherPersonsSound(id));
    expect(gate.allow('undeafen', ON, true)).toBe(true);
  });
});
