import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ENV, type Env } from '../../config/env.js';

/** A key's name, stored next to what it encrypted, so a key can be replaced without losing anything. */
const keyIdOf = (secret: string): string =>
  createHash('sha256').update(`id:${secret}`).digest('hex').slice(0, 8);
const keyOf = (secret: string): Buffer => createHash('sha256').update(`key:${secret}`).digest();

export interface Sealed {
  /** iv.tag.ciphertext, base64url. */
  enc: string;
  keyId: string;
}

/**
 * AES-256-GCM for the secrets of authenticator apps (`MFA_ENCRYPTION_KEY`; the previous key, `MFA_ENCRYPTION_KEY_OLD`, still opens
 * what it sealed). The key id is stored with the ciphertext. Nothing else is encrypted: recovery and email codes are hashes.
 */
@Injectable()
export class MfaCrypto {
  private readonly current: { id: string; key: Buffer } | null;
  private readonly keys = new Map<string, Buffer>();

  constructor(@Inject(ENV) env: Env) {
    this.current = env.MFA_ENCRYPTION_KEY
      ? { id: keyIdOf(env.MFA_ENCRYPTION_KEY), key: keyOf(env.MFA_ENCRYPTION_KEY) }
      : null;
    for (const secret of [env.MFA_ENCRYPTION_KEY, env.MFA_ENCRYPTION_KEY_OLD])
      if (secret) this.keys.set(keyIdOf(secret), keyOf(secret));
  }

  get available(): boolean {
    return this.current !== null;
  }

  /** The key that seals new secrets (null: there is none). */
  get currentKeyId(): string | null {
    return this.current?.id ?? null;
  }

  seal(plain: Uint8Array): Sealed {
    if (!this.current) throw new Error('MFA_ENCRYPTION_KEY is not set');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.current.key, iv);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      enc: [iv, tag, body].map((b) => b.toString('base64url')).join('.'),
      keyId: this.current.id,
    };
  }

  /** Null when the key is not known any more or the data was changed. */
  open(sealed: Sealed): Buffer | null {
    const key = this.keys.get(sealed.keyId);
    if (!key) return null;
    try {
      const [iv, tag, body] = sealed.enc.split('.').map((p) => Buffer.from(p, 'base64url'));
      if (!iv || !tag || !body) return null;
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]);
    } catch {
      return null;
    }
  }

  /** Sealed with a key that is not the current one: rewrite it on the next use. */
  isStale(keyId: string | null): boolean {
    return this.current !== null && keyId !== this.current.id;
  }
}
