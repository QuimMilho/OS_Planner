import { describe, expect, it } from 'vitest';
import { lowContrastCards, normalizeHex } from './color-field';

describe('lowContrastCards', () => {
  it('warns about a very light colour on a light card and a very dark one on a dark card', () => {
    expect(lowContrastCards('#fafafa')).toEqual(['light']);
    expect(lowContrastCards('#16151a')).toEqual(['dark']);
  });
  it('is quiet about a colour with 3:1 or more on both cards, and says which card a middle colour is lost on', () => {
    expect(lowContrastCards('#3b82f6')).toEqual([]);
    expect(lowContrastCards('#ef4444')).toEqual([]);
    expect(lowContrastCards('#22c55e')).toEqual(['light']);
    expect(lowContrastCards('#64748b')).toEqual([]);
  });
  it('says nothing about text that is not a colour', () => {
    expect(lowContrastCards('red')).toEqual([]);
  });
});

describe('normalizeHex', () => {
  it('accepts #rrggbb in any case and returns it in lower case', () => {
    expect(normalizeHex('#3B82F6')).toBe('#3b82f6');
    expect(normalizeHex('  #ABCDEF ')).toBe('#abcdef');
  });
  it('refuses everything else', () => {
    for (const bad of ['', '3b82f6', '#fff', '#12345', '#1234567', '#ggg000', 'red', 'rgb(1,2,3)']) expect(normalizeHex(bad)).toBeNull();
  });
});
