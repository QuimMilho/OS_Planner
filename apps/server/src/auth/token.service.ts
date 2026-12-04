import { Inject, Injectable } from '@nestjs/common';
import { jwtVerify, SignJWT } from 'jose';
import { ENV, type Env } from '../config/env.js';
import type { AuthUser } from '../common/auth.decorators.js';
import { ACCESS_TTL_SECONDS, MEDIA_TTL_SECONDS } from './auth.constants.js';

const ISSUER = 'os_planner';
const AUD_API = 'os_planner-api';
const AUD_MEDIA = 'os_planner-media';
const AUD_LINK = 'os_planner-link';
const AUD_PASSKEY = 'os_planner-passkey';

/** Signs and verifies the short-lived access token and the media token (HS256). */
@Injectable()
export class TokenService {
  private readonly accessKey: Uint8Array;
  private readonly mediaKey: Uint8Array;

  constructor(@Inject(ENV) env: Env) {
    this.accessKey = new TextEncoder().encode(env.JWT_ACCESS_SECRET);
    this.mediaKey = new TextEncoder().encode(env.JWT_MEDIA_SECRET);
  }

  signAccess(userId: string, sessionId: string, ttlSeconds = ACCESS_TTL_SECONDS, amr: readonly string[] = ['pwd']): Promise<string> {
    return new SignJWT({ sid: sessionId, amr })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuer(ISSUER)
      .setAudience(AUD_API)
      .setIssuedAt()
      .setExpirationTime(`${ttlSeconds}s`)
      .sign(this.accessKey);
  }

  async verifyAccess(token: string): Promise<AuthUser | null> {
    try {
      const { payload } = await jwtVerify(token, this.accessKey, {
        issuer: ISSUER,
        audience: AUD_API,
        algorithms: ['HS256'],
      });
      if (!payload.sub || typeof payload['sid'] !== 'string') return null;
      // a token without the claim (made before phase 22) was a password sign-in
      const amr = Array.isArray(payload['amr']) && payload['amr'].every((m) => typeof m === 'string') ? (payload['amr'] as string[]) : ['pwd'];
      return { id: payload.sub, sessionId: payload['sid'], amr, ...(typeof payload.exp === 'number' ? { expiresAt: payload.exp } : {}) };
    } catch {
      return null;
    }
  }

  /** Scoped token embedded in <img>/<video> URLs, which cannot send an Authorization header. */
  signMedia(userId: string): Promise<string> {
    return new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuer(ISSUER)
      .setAudience(AUD_MEDIA)
      .setIssuedAt()
      .setExpirationTime(`${MEDIA_TTL_SECONDS}s`)
      .sign(this.mediaKey);
  }

  /** Proof that a visitor passed a share link's checks (its password). Bound to that one link; never carries a person. */
  signLinkSession(linkId: string, ttlSeconds = 2 * 60 * 60): Promise<string> {
    return new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(linkId)
      .setIssuer(ISSUER)
      .setAudience(AUD_LINK)
      .setIssuedAt()
      .setExpirationTime(`${ttlSeconds}s`)
      .sign(this.mediaKey);
  }

  /** The link id the session was issued for, or null if invalid/expired. */
  async verifyLinkSession(token: string): Promise<string | null> {
    try {
      const { payload } = await jwtVerify(token, this.mediaKey, { issuer: ISSUER, audience: AUD_LINK, algorithms: ['HS256'] });
      return payload.sub ?? null;
    } catch {
      return null;
    }
  }

  /**
   * A WebAuthn challenge the server does not store: signed, short-lived, and bound to what it is for (`for`: signing in, or adding a passkey
   * to one account, `sub`). Anonymous requests therefore never write rows.
   */
  signPasskeyChallenge(challenge: string, purpose: 'login' | 'register', userId?: string, ttlSeconds = 300): Promise<string> {
    return new SignJWT({ chal: challenge, for: purpose })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(ISSUER)
      .setAudience(AUD_PASSKEY)
      .setIssuedAt()
      .setExpirationTime(`${ttlSeconds}s`)
      .setSubject(userId ?? 'anonymous')
      .sign(this.mediaKey);
  }

  /** The challenge inside a signed one, or null (wrong purpose, wrong person, expired, forged). */
  async verifyPasskeyChallenge(token: string, purpose: 'login' | 'register', userId?: string): Promise<string | null> {
    try {
      const { payload } = await jwtVerify(token, this.mediaKey, { issuer: ISSUER, audience: AUD_PASSKEY, algorithms: ['HS256'] });
      if (payload['for'] !== purpose || typeof payload['chal'] !== 'string') return null;
      if (payload.sub !== (userId ?? 'anonymous')) return null;
      return payload['chal'];
    } catch {
      return null;
    }
  }

  /** Returns the user id the media token was issued to, or null if invalid/expired. */
  async verifyMedia(token: string): Promise<string | null> {
    try {
      const { payload } = await jwtVerify(token, this.mediaKey, {
        issuer: ISSUER,
        audience: AUD_MEDIA,
        algorithms: ['HS256'],
      });
      return payload.sub ?? null;
    } catch {
      return null;
    }
  }
}
