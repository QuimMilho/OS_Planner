import { randomInt } from 'node:crypto';

/** No 0/O, 1/l/i: the codes are read off a screen or a printout. */
const CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
export const RECOVERY_CODE_COUNT = 10;

/** One code, `xxxx-xxxx`. */
export function newRecoveryCode(): string {
  const part = (): string =>
    Array.from({ length: 4 }, () => CHARS[randomInt(CHARS.length)]).join('');
  return `${part()}-${part()}`;
}

/** What a person typed, as the stored form (lowercase, one dash); null when it cannot be a recovery code. */
export function normalizeRecoveryCode(text: string): string | null {
  const clean = text.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (clean.length !== 8) return null;
  return `${clean.slice(0, 4)}-${clean.slice(4)}`;
}
