import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** RFC 6238 time-based one-time passwords (HMAC-SHA1, 6 digits, 30 second steps): what authenticator apps compute. Server side only. */
export const TOTP = { digits: 6, period: 30, secretBytes: 20, window: 1 } as const;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32 without padding (the form authenticator apps take). */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decodes base32 (case, spaces and padding ignored); null when a character is not in the alphabet. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) return null;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const newTotpSecret = (): Buffer => randomBytes(TOTP.secretBytes);

/** The code for one time step (RFC 4226 dynamic truncation). */
export function hotp(
  secret: Uint8Array,
  counter: number | bigint,
  digits: number = TOTP.digits,
): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', secret).update(buf).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const bin =
    ((mac[offset]! & 0x7f) << 24) |
    (mac[offset + 1]! << 16) |
    (mac[offset + 2]! << 8) |
    mac[offset + 3]!;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export const totpStep = (nowMs: number, period: number = TOTP.period): number =>
  Math.floor(nowMs / 1000 / period);

/** The code an authenticator app shows at `nowMs`. */
export const totpAt = (
  secret: Uint8Array,
  nowMs: number,
  digits: number = TOTP.digits,
  period: number = TOTP.period,
): string => hotp(secret, totpStep(nowMs, period), digits);

/**
 * Checks a code against the step of `nowMs` and the ones either side of it (clocks drift). Returns the step that matched, or null.
 * A step at or before `lastStep` is refused, so a code can be used once.
 */
export function verifyTotp(
  secret: Uint8Array,
  code: string,
  nowMs: number,
  lastStep: number | null = null,
): number | null {
  const clean = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  const now = totpStep(nowMs);
  let found: number | null = null;
  // every candidate is compared (no early exit on the first match), so timing says nothing about which step it was
  for (let step = now - TOTP.window; step <= now + TOTP.window; step++) {
    const want = Buffer.from(hotp(secret, step));
    const got = Buffer.from(clean);
    if (
      want.length === got.length &&
      timingSafeEqual(want, got) &&
      (lastStep === null || step > lastStep) &&
      (found === null || step > found)
    )
      found = step;
  }
  return found;
}

/** The address an authenticator app imports (usually as a QR code). */
export function otpauthUri(secret: Uint8Array, account: string, issuer: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  return `otpauth://totp/${label}?secret=${base32Encode(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP.digits}&period=${TOTP.period}`;
}
