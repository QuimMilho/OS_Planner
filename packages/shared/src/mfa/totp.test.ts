import { describe, expect, it } from 'vitest';
import { RECOVERY_CODE_COUNT, newRecoveryCode, normalizeRecoveryCode } from './recovery';
import {
  base32Decode,
  base32Encode,
  hotp,
  newTotpSecret,
  otpauthUri,
  totpAt,
  verifyTotp,
} from './totp';

// RFC 4226 appendix D: the secret "12345678901234567890", counters 0..9.
const RFC4226 = [
  '755224',
  '287082',
  '359152',
  '969429',
  '338314',
  '254676',
  '287922',
  '162583',
  '399871',
  '520489',
];
// RFC 6238 appendix B (SHA-1, 8 digits): time -> code.
const RFC6238: Array<[number, string]> = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
];
const SECRET = Buffer.from('12345678901234567890');

describe('TOTP', () => {
  it('matches the RFC 4226 HOTP vectors', () => {
    RFC4226.forEach((code, counter) => expect(hotp(SECRET, counter)).toBe(code));
  });

  it('matches the RFC 6238 test vectors (8 digits)', () => {
    for (const [seconds, code] of RFC6238) expect(totpAt(SECRET, seconds * 1000, 8)).toBe(code);
  });

  it('accepts the previous and the next step, not the ones beyond', () => {
    const now = 1_700_000_000_000;
    const at = (offsetSteps: number) => totpAt(SECRET, now + offsetSteps * 30_000);
    expect(verifyTotp(SECRET, at(0), now)).toBe(Math.floor(now / 30_000));
    expect(verifyTotp(SECRET, at(-1), now)).not.toBeNull();
    expect(verifyTotp(SECRET, at(1), now)).not.toBeNull();
    expect(verifyTotp(SECRET, at(-2), now)).toBeNull();
    expect(verifyTotp(SECRET, at(2), now)).toBeNull();
  });

  it('works once: a step that was used (or an older one) is refused', () => {
    const now = 1_700_000_000_000;
    const step = verifyTotp(SECRET, totpAt(SECRET, now), now)!;
    expect(verifyTotp(SECRET, totpAt(SECRET, now), now, step)).toBeNull();
    expect(verifyTotp(SECRET, totpAt(SECRET, now - 30_000), now, step)).toBeNull();
    // the next step is still fine
    expect(verifyTotp(SECRET, totpAt(SECRET, now + 30_000), now, step)).not.toBeNull();
  });

  it('refuses anything that is not six digits, and ignores spaces', () => {
    const now = 1_700_000_000_000;
    const code = totpAt(SECRET, now);
    expect(verifyTotp(SECRET, `${code.slice(0, 3)} ${code.slice(3)}`, now)).not.toBeNull();
    for (const bad of ['', '12345', '1234567', 'abcdef', '12345a'])
      expect(verifyTotp(SECRET, bad, now)).toBeNull();
  });

  it('base32 round-trips and builds the address an app imports', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('MZXW6YTBOI')?.toString()).toBe('foobar');
    expect(base32Decode('mzxw 6ytb-oi==')?.toString()).toBe('foobar');
    expect(base32Decode('not base32!')).toBeNull();
    const secret = newTotpSecret();
    expect(secret.length).toBe(20);
    expect(base32Decode(base32Encode(secret))?.equals(secret)).toBe(true);
    const uri = otpauthUri(secret, 'a@b.c', 'OS_Planner');
    expect(uri).toContain('otpauth://totp/OS_Planner:a%40b.c?secret=');
    expect(uri).toContain('digits=6&period=30');
  });
});

describe('recovery codes', () => {
  it('are xxxx-xxxx without look-alike characters and differ', () => {
    const codes = new Set(Array.from({ length: RECOVERY_CODE_COUNT * 20 }, newRecoveryCode));
    expect(codes.size).toBeGreaterThan(RECOVERY_CODE_COUNT * 19);
    for (const c of codes) expect(c).toMatch(/^[a-hj-km-np-z2-9]{4}-[a-hj-km-np-z2-9]{4}$/);
  });
  it('are read back whatever the spacing and case', () => {
    expect(normalizeRecoveryCode('ABCD EFGH')).toBe('abcd-efgh');
    expect(normalizeRecoveryCode('abcdefgh')).toBe('abcd-efgh');
    expect(normalizeRecoveryCode(' abcd-efgh ')).toBe('abcd-efgh');
    expect(normalizeRecoveryCode('abc')).toBeNull();
    expect(normalizeRecoveryCode('abcdefghi')).toBeNull();
  });
});
