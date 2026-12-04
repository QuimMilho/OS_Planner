import { describe, expect, it } from 'vitest';
import {
  BACKGROUND_LIMITS,
  BACKGROUND_PRESETS,
  DEFAULT_BACKGROUND,
  checkSource,
  fitWithin,
  isChosen,
  ownId,
  ownRef,
  presetFile,
  readBackground,
  slowHintFor,
} from './voice-background-ids';

describe('stored background choice', () => {
  it('defaults to none and ignores garbage', () => {
    expect(readBackground(undefined)).toEqual(DEFAULT_BACKGROUND);
    expect(readBackground('blur')).toEqual(DEFAULT_BACKGROUND);
    expect(readBackground({ kind: 'sparkles', blur: 'x', image: 5 })).toEqual(DEFAULT_BACKGROUND);
  });

  it('keeps a valid choice', () => {
    expect(readBackground({ kind: 'blur', blur: 'strong', image: '' })).toEqual({
      kind: 'blur',
      blur: 'strong',
      image: '',
    });
    expect(readBackground({ kind: 'image', blur: 'light', image: 'office' })).toEqual({
      kind: 'image',
      blur: 'light',
      image: 'office',
    });
  });

  it('turns a picture choice without a picture into none', () => {
    expect(readBackground({ kind: 'image', blur: 'light', image: '' }).kind).toBe('none');
  });
});

describe('pictures', () => {
  it('knows its own references and the presets', () => {
    expect(ownId(ownRef('abc'))).toBe('abc');
    expect(ownId('office')).toBeNull();
    for (const p of BACKGROUND_PRESETS) expect(presetFile(p.id)).toBe(p.file);
    expect(presetFile('nope')).toBeNull();
  });

  it('scales the longest side down to the limit and never up', () => {
    expect(fitWithin(4000, 3000, 1280)).toEqual({ width: 1280, height: 960 });
    expect(fitWithin(3000, 4000, 1280)).toEqual({ width: 960, height: 1280 });
    expect(fitWithin(800, 600, 1280)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(10000, 1, 1280)).toEqual({ width: 1280, height: 1 });
  });

  it('accepts pictures and refuses everything else before reading it', () => {
    expect(checkSource({ type: 'image/png', size: 1000 })).toBeNull();
    expect(checkSource({ type: 'image/jpeg', size: BACKGROUND_LIMITS.maxSourceBytes })).toBeNull();
    expect(checkSource({ type: 'application/pdf', size: 10 })).toBe('type');
    expect(checkSource({ type: '', size: 10 })).toBe('type');
    expect(checkSource({ type: 'image/svg+xml', size: 10 })).toBe('type');
    expect(checkSource({ type: 'image/png', size: BACKGROUND_LIMITS.maxSourceBytes + 1 })).toBe(
      'tooBig',
    );
  });
});

describe('menu state', () => {
  it('lights exactly the chosen entry', () => {
    const pref = { kind: 'blur', blur: 'strong', image: 'office' } as const;
    expect(isChosen(pref, { kind: 'blur', blur: 'strong' })).toBe(true);
    expect(isChosen(pref, { kind: 'blur', blur: 'light' })).toBe(false);
    expect(isChosen(pref, { kind: 'image', image: 'office' })).toBe(false);
    expect(isChosen(pref, { kind: 'none' })).toBe(false);
    expect(isChosen(DEFAULT_BACKGROUND, { kind: 'none' })).toBe(true);
  });

  it('warns about slow computers only for the heavy choices', () => {
    expect(slowHintFor({ kind: 'blur', blur: 'strong' }, 2)).toBe(true);
    expect(slowHintFor({ kind: 'image', blur: 'light' }, 1)).toBe(true);
    expect(slowHintFor({ kind: 'blur', blur: 'light' }, 2)).toBe(false);
    expect(slowHintFor({ kind: 'none', blur: 'strong' }, 2)).toBe(false);
    expect(slowHintFor({ kind: 'blur', blur: 'strong' }, 8)).toBe(false);
  });
});
