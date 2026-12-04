import { randomInt } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { Cron } from '@nestjs/schedule';
import argon2 from 'argon2';
import {
  MFA_LIMITS,
  hasStrongAmr,
  type Amr,
  type Locale,
  type MfaMethod,
  type MfaStatusDto,
  type MfaVerifyInput,
  type PasskeyDto,
  type RecoveryCodesDto,
  type TotpSetupDto,
} from '@os-planner/shared';
import {
  RECOVERY_CODE_COUNT,
  base32Encode,
  newRecoveryCode,
  newTotpSecret,
  normalizeRecoveryCode,
  otpauthUri,
  verifyTotp,
} from '@os-planner/shared/mfa';
import { newId, randomToken, safeEqualHex, sha256Hex } from '../../common/crypto.js';
import { ENV, totpEnabled, webauthnOrigins, webauthnRpId, type Env } from '../../config/env.js';
import { EventBus } from '../../events/event-bus.js';
import type { User } from '../../generated/prisma/client.js';
import { MailService } from '../../mail/mail.service.js';
import type { SecurityEvent } from '../../mail/templates.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { TokenService } from '../token.service.js';
import { MfaCrypto } from './mfa-crypto.js';

const RP_NAME = 'OS_Planner';
const MINUTE = 60_000;

/** Something that must not tell an outsider more than "no": unknown, expired, used, out of tries, wrong answer. */
const invalid = (): UnauthorizedException => new UnauthorizedException('mfa_invalid');

export interface Verified {
  user: User;
  amr: Amr[];
}

/** What to do for the person who has just changed their own factors. */
export interface ChangeContext {
  /** The login that made the change (kept); every other one is ended. */
  sessionId: string;
}

/**
 * Two-step sign-in: the factors of an account (authenticator app, email code, passkeys, recovery codes), the challenge a password sign-in
 * leaves behind, and every check of an answer. Nothing here issues a session: it returns who answered and how (`amr`), and the AuthService
 * issues the session. A wrong challenge, an expired one and a wrong answer look exactly alike from outside.
 */
@Injectable()
export class MfaService {
  private readonly log = new Logger(MfaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: MfaCrypto,
    private readonly tokens: TokenService,
    private readonly mail: MailService,
    private readonly bus: EventBus,
    @Inject(ENV) private readonly env: Env,
  ) {}

  // ---------------------------------------------------------------- what the server can do, and policy

  get totpAvailable(): boolean {
    return totpEnabled(this.env) && this.crypto.available;
  }

  /** May this session use the administrator's area? With `MFA_REQUIRED` admins/all it needs a strong factor in how it signed in. */
  adminSessionOk(amr: readonly string[] | undefined): boolean {
    return this.env.MFA_REQUIRED === 'off' || hasStrongAmr(amr);
  }

  /** With `MFA_REQUIRED=all`: has the person enrolled any factor? (Anywhere else: always true.) */
  async enrollmentOk(userId: string): Promise<boolean> {
    if (this.env.MFA_REQUIRED !== 'all') return true;
    const row = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { mfaEnabledAt: true },
    });
    return row?.mfaEnabledAt != null;
  }

  /** The 403 every door answers (apart from the account's own pages) while `MFA_REQUIRED=all` and the person has no second factor. */
  async assertEnrolled(userId: string): Promise<void> {
    if (!(await this.enrollmentOk(userId))) throw new ForbiddenException('mfa_enrollment_required');
  }

  // ---------------------------------------------------------------- reading

  async status(userId: string): Promise<MfaStatusDto> {
    const [factors, codes, user] = await Promise.all([
      this.prisma.mfaFactor.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } }),
      this.prisma.recoveryCode.count({ where: { userId, usedAt: null } }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { mfaEnabledAt: true, mfaStrongAt: true },
      }),
    ]);
    return {
      enabled: user?.mfaEnabledAt != null,
      strong: user?.mfaStrongAt != null,
      totp: factors.some((f) => f.kind === 'totp' && f.confirmed),
      email: factors.some((f) => f.kind === 'email'),
      passkeys: factors.filter((f) => f.kind === 'passkey').map(toPasskeyDto),
      recoveryCodesLeft: codes,
      available: { totp: this.totpAvailable, passkey: true },
      required: this.env.MFA_REQUIRED,
    };
  }

  private async methodsOf(userId: string): Promise<MfaMethod[]> {
    const factors = await this.prisma.mfaFactor.findMany({
      where: { userId },
      select: { kind: true, confirmed: true },
    });
    const methods: MfaMethod[] = [];
    if (factors.some((f) => f.kind === 'passkey')) methods.push('passkey');
    if (factors.some((f) => f.kind === 'totp' && f.confirmed)) methods.push('totp');
    if (factors.some((f) => f.kind === 'email')) methods.push('email');
    if (
      methods.length &&
      (await this.prisma.recoveryCode.count({ where: { userId, usedAt: null } })) > 0
    )
      methods.push('recovery');
    return methods;
  }

  // ---------------------------------------------------------------- the challenge after a right password

  /**
   * Called with a user whose password was right. Null: no second step. Otherwise throws the 401 `mfa_required` with a challenge (and what
   * the account can answer it with), or `mfa_locked` while the second step is locked.
   */
  async challengeFor(user: User): Promise<void> {
    if (user.mfaEnabledAt === null) return;
    if (user.mfaLockedUntil && user.mfaLockedUntil > new Date())
      throw new UnauthorizedException('mfa_locked');
    const methods = await this.methodsOf(user.id);
    if (methods.length === 0) return; // factors that cannot be used (a lost key): do not lock the person out of their own password
    const challenge = randomToken();
    await this.prisma.mfaChallenge.create({
      data: {
        id: newId(),
        userId: user.id,
        tokenHash: sha256Hex(challenge),
        expiresAt: new Date(Date.now() + MFA_LIMITS.challengeMinutes * MINUTE),
      },
    });
    throw new UnauthorizedException({
      statusCode: 401,
      message: 'mfa_required',
      code: 'mfa_required',
      challenge,
      methods,
    });
  }

  private async loadChallenge(raw: string) {
    const ch = await this.prisma.mfaChallenge.findUnique({ where: { tokenHash: sha256Hex(raw) } });
    if (
      !ch ||
      ch.usedAt ||
      ch.expiresAt <= new Date() ||
      ch.attempts >= MFA_LIMITS.attemptsPerChallenge
    )
      return null;
    return ch;
  }

  private async recordFailure(challengeId: string, userId: string): Promise<void> {
    await this.prisma.mfaChallenge.update({
      where: { id: challengeId },
      data: { attempts: { increment: 1 } },
    });
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { mfaFailures: { increment: 1 } },
    });
    if (user.mfaFailures >= MFA_LIMITS.lockoutAfterFailures) {
      await this.prisma.user.update({
        where: { id: userId },
        data: {
          mfaFailures: 0,
          mfaLockedUntil: new Date(Date.now() + MFA_LIMITS.lockoutMinutes * MINUTE),
        },
      });
      // every open challenge ends: the person starts again after the lock
      await this.prisma.mfaChallenge.updateMany({
        where: { userId, usedAt: null },
        data: { usedAt: new Date() },
      });
      this.log.warn(`Second step locked for user ${userId} after repeated wrong answers`);
      void this.mail.sendSecurityNotice(
        user.email,
        user.displayName,
        user.locale as Locale,
        'locked',
      );
    }
  }

  /** Checks one answer to a challenge. Throws `mfa_invalid` (or `mfa_locked`) and returns who answered and how. */
  async verify(rawChallenge: string, input: MfaVerifyInput): Promise<Verified> {
    const ch = await this.loadChallenge(rawChallenge);
    if (!ch) throw invalid();
    const user = await this.prisma.user.findUnique({ where: { id: ch.userId } });
    if (!user) throw invalid();
    if (user.mfaLockedUntil && user.mfaLockedUntil > new Date())
      throw new UnauthorizedException('mfa_locked');

    let ok = false;
    try {
      if (input.method === 'passkey')
        ok = await this.checkPasskey(user.id, ch.webauthnChallenge, input.credential);
      else if (input.method === 'totp') ok = await this.checkTotp(user.id, input.code);
      else if (input.method === 'recovery') ok = await this.checkRecovery(user, input.code);
      else ok = this.checkEmail(ch, input.code);
    } catch (e) {
      this.log.debug(`second step check failed: ${e instanceof Error ? e.message : e}`);
      ok = false;
    }
    if (!ok) {
      await this.recordFailure(ch.id, user.id);
      throw invalid();
    }
    const claimed = await this.prisma.mfaChallenge.updateMany({
      where: { id: ch.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (claimed.count === 0) throw invalid();
    await this.prisma.user.update({
      where: { id: user.id },
      data: { mfaFailures: 0, mfaLockedUntil: null },
    });
    return { user, amr: ['pwd', input.method] };
  }

  private async checkTotp(userId: string, code: string): Promise<boolean> {
    const factor = await this.prisma.mfaFactor.findFirst({
      where: { userId, kind: 'totp', confirmed: true },
    });
    if (!factor?.secretEnc || !factor.keyId) return false;
    const secret = this.crypto.open({ enc: factor.secretEnc, keyId: factor.keyId });
    if (!secret) return false;
    const step = verifyTotp(
      secret,
      code,
      Date.now(),
      factor.lastStep === null ? null : Number(factor.lastStep),
    );
    if (step === null) return false;
    // the step is claimed atomically: two requests with the same code cannot both pass
    const claimed = await this.prisma.mfaFactor.updateMany({
      where: { id: factor.id, OR: [{ lastStep: null }, { lastStep: { lt: BigInt(step) } }] },
      data: { lastStep: BigInt(step), lastUsedAt: new Date() },
    });
    if (claimed.count !== 1) return false;
    if (this.crypto.isStale(factor.keyId)) {
      const sealed = this.crypto.seal(secret);
      await this.prisma.mfaFactor.update({
        where: { id: factor.id },
        data: { secretEnc: sealed.enc, keyId: sealed.keyId },
      });
    }
    return true;
  }

  private async checkRecovery(user: User, code: string): Promise<boolean> {
    const normal = normalizeRecoveryCode(code);
    if (!normal) return false;
    const used = await this.prisma.recoveryCode.updateMany({
      where: { userId: user.id, codeHash: sha256Hex(normal), usedAt: null },
      data: { usedAt: new Date() },
    });
    if (used.count !== 1) return false;
    void this.mail.sendSecurityNotice(
      user.email,
      user.displayName,
      user.locale as Locale,
      'recovery_used',
    );
    return true;
  }

  private checkEmail(
    ch: { emailCodeHash: string | null; emailSentAt: Date | null },
    code: string,
  ): boolean {
    if (!ch.emailCodeHash || !ch.emailSentAt) return false;
    if (Date.now() - ch.emailSentAt.getTime() > MFA_LIMITS.emailCodeMinutes * MINUTE) return false;
    return safeEqualHex(sha256Hex(code.replace(/\s/g, '')), ch.emailCodeHash);
  }

  private async checkPasskey(
    userId: string,
    expectedChallenge: string | null,
    credential: Record<string, unknown>,
  ): Promise<boolean> {
    if (!expectedChallenge) return false;
    const id = typeof credential['id'] === 'string' ? credential['id'] : '';
    const factor = await this.prisma.mfaFactor.findFirst({
      where: { userId, kind: 'passkey', credentialId: id },
    });
    if (!factor?.publicKey || factor.counter === null) return false;
    return this.assertPasskey(factor, expectedChallenge, credential);
  }

  /** Verifies a WebAuthn assertion against a stored passkey and moves its counter. */
  private async assertPasskey(
    factor: {
      id: string;
      credentialId: string | null;
      publicKey: string | null;
      counter: bigint | null;
      transports: unknown;
    },
    expectedChallenge: string,
    credential: Record<string, unknown>,
  ): Promise<boolean> {
    const verified = await verifyAuthenticationResponse({
      response: credential as never,
      expectedChallenge,
      expectedOrigin: webauthnOrigins(this.env),
      expectedRPID: webauthnRpId(this.env),
      requireUserVerification: true,
      credential: {
        id: factor.credentialId!,
        publicKey: Buffer.from(factor.publicKey!, 'base64url'),
        counter: Number(factor.counter ?? 0n),
        ...(Array.isArray(factor.transports) ? { transports: factor.transports as never } : {}),
      },
    });
    if (!verified.verified) return false;
    await this.prisma.mfaFactor.update({
      where: { id: factor.id },
      data: { counter: BigInt(verified.authenticationInfo.newCounter), lastUsedAt: new Date() },
    });
    return true;
  }

  // ---------------------------------------------------------------- email code and passkey options for a challenge

  /** Sends the sign-in code by email (at most one a minute). The same answer whatever the reason it was not sent. */
  async sendEmailCode(rawChallenge: string): Promise<void> {
    const ch = await this.loadChallenge(rawChallenge);
    if (!ch) throw invalid();
    const [user, factor] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: ch.userId } }),
      this.prisma.mfaFactor.findFirst({ where: { userId: ch.userId, kind: 'email' } }),
    ]);
    if (!user || !factor || !user.emailVerifiedAt) throw invalid();
    if (
      ch.emailSentAt &&
      Date.now() - ch.emailSentAt.getTime() < MFA_LIMITS.emailResendSeconds * 1000
    ) {
      throw new HttpException('mfa_cooldown', 429);
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.prisma.mfaChallenge.update({
      where: { id: ch.id },
      data: { emailCodeHash: sha256Hex(code), emailSentAt: new Date() },
    });
    await this.mail.sendMfaCode(
      user.email,
      user.displayName,
      user.locale as Locale,
      code,
      MFA_LIMITS.emailCodeMinutes,
    );
  }

  /** The WebAuthn request for the account of a challenge (its own passkeys only). */
  async passkeyOptionsFor(rawChallenge: string): Promise<unknown> {
    const ch = await this.loadChallenge(rawChallenge);
    if (!ch) throw invalid();
    const keys = await this.prisma.mfaFactor.findMany({
      where: { userId: ch.userId, kind: 'passkey' },
    });
    if (keys.length === 0) throw invalid();
    const options = await generateAuthenticationOptions({
      rpID: webauthnRpId(this.env),
      userVerification: 'required',
      allowCredentials: keys.map((k) => ({
        id: k.credentialId!,
        ...(Array.isArray(k.transports) ? { transports: k.transports as never } : {}),
      })),
    });
    await this.prisma.mfaChallenge.update({
      where: { id: ch.id },
      data: { webauthnChallenge: options.challenge },
    });
    return options;
  }

  // ---------------------------------------------------------------- passwordless passkey sign-in

  async passkeyLoginOptions(): Promise<{ options: unknown; challenge: string }> {
    const options = await generateAuthenticationOptions({
      rpID: webauthnRpId(this.env),
      userVerification: 'required',
    });
    return {
      options,
      challenge: await this.tokens.signPasskeyChallenge(options.challenge, 'login'),
    };
  }

  /** The person a passkey belongs to, when the signed challenge and the assertion hold. Anything else: `mfa_invalid`. */
  async passkeyLogin(challenge: string, credential: Record<string, unknown>): Promise<User> {
    const expected = await this.tokens.verifyPasskeyChallenge(challenge, 'login');
    const id = typeof credential['id'] === 'string' ? credential['id'] : '';
    if (!expected || !id) throw invalid();
    const factor = await this.prisma.mfaFactor.findFirst({
      where: { kind: 'passkey', credentialId: id },
      include: { user: true },
    });
    if (!factor?.publicKey || factor.counter === null) throw invalid();
    // a signed challenge works once: its hash is recorded (unique) before the answer is checked, so a second try, in parallel or later, finds it taken
    try {
      await this.prisma.mfaChallenge.create({
        data: {
          id: newId(),
          userId: factor.userId,
          tokenHash: sha256Hex(challenge),
          expiresAt: new Date(Date.now() + MFA_LIMITS.challengeMinutes * MINUTE),
          usedAt: new Date(),
        },
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw invalid();
      throw e;
    }
    let ok = false;
    try {
      ok = await this.assertPasskey(factor, expected, credential);
    } catch (e) {
      this.log.debug(`passkey sign-in failed: ${e instanceof Error ? e.message : e}`);
    }
    if (!ok) throw invalid();
    return factor.user;
  }

  // ---------------------------------------------------------------- changing one's own factors (Settings → Security)

  async assertPassword(userId: string, password: string): Promise<User> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException();
    if (!(await argon2.verify(user.passwordHash, password).catch(() => false)))
      throw new UnauthorizedException('invalid_credentials');
    return user;
  }

  /** Starts adding an authenticator app: a secret to show (and draw as a QR code); it counts once a first code is confirmed. */
  async totpSetup(userId: string, password: string): Promise<TotpSetupDto> {
    const user = await this.assertPassword(userId, password);
    if (!this.totpAvailable) throw new UnprocessableEntityException('totp_unavailable');
    if (await this.prisma.mfaFactor.findFirst({ where: { userId, kind: 'totp', confirmed: true } }))
      throw new ConflictException('totp_exists');
    await this.prisma.mfaFactor.deleteMany({ where: { userId, kind: 'totp', confirmed: false } });
    const secret = newTotpSecret();
    const sealed = this.crypto.seal(secret);
    await this.prisma.mfaFactor.create({
      data: {
        id: newId(),
        userId,
        kind: 'totp',
        name: 'Authenticator app',
        secretEnc: sealed.enc,
        keyId: sealed.keyId,
        confirmed: false,
      },
    });
    return { secret: base32Encode(secret), uri: otpauthUri(secret, user.email, RP_NAME) };
  }

  /** The first code from the app turns it on. Returns the recovery codes when this is the first factor of the account. */
  async totpConfirm(
    userId: string,
    password: string,
    code: string,
    ctx: ChangeContext,
  ): Promise<RecoveryCodesDto> {
    const user = await this.assertPassword(userId, password);
    const factor = await this.prisma.mfaFactor.findFirst({
      where: { userId, kind: 'totp', confirmed: false },
    });
    if (!factor?.secretEnc || !factor.keyId) throw new NotFoundException();
    const secret = this.crypto.open({ enc: factor.secretEnc, keyId: factor.keyId });
    const step = secret ? verifyTotp(secret, code, Date.now()) : null;
    if (step === null) throw new UnauthorizedException('mfa_invalid');
    const first = user.mfaEnabledAt === null;
    await this.prisma.mfaFactor.update({
      where: { id: factor.id },
      data: { confirmed: true, lastStep: BigInt(step), lastUsedAt: new Date() },
    });
    const codes = first ? await this.newRecoveryCodes(userId) : [];
    await this.changed(user, 'factor_added', ctx, 'totp');
    return { codes };
  }

  async totpRemove(userId: string, password: string, ctx: ChangeContext): Promise<void> {
    const user = await this.assertPassword(userId, password);
    const factors = await this.prisma.mfaFactor.findMany({ where: { userId } });
    const mine = factors.find((f) => f.kind === 'totp');
    if (!mine) throw new NotFoundException();
    await this.assertOwnerStaysStrong(
      userId,
      factors.some(
        (f) =>
          f.id !== mine.id &&
          (f.kind === 'passkey' || (f.kind === 'totp' && f.confirmed && f.id !== mine.id)),
      ),
    );
    await this.prisma.mfaFactor.delete({ where: { id: mine.id } });
    await this.afterRemoval(user, ctx);
  }

  async emailEnable(
    userId: string,
    password: string,
    ctx: ChangeContext,
  ): Promise<RecoveryCodesDto> {
    const user = await this.assertPassword(userId, password);
    if (!user.emailVerifiedAt) throw new ConflictException('email_not_verified');
    if (await this.prisma.mfaFactor.findFirst({ where: { userId, kind: 'email' } }))
      throw new ConflictException('email_exists');
    const first = user.mfaEnabledAt === null;
    await this.prisma.mfaFactor.create({
      data: { id: newId(), userId, kind: 'email', name: 'Email code' },
    });
    const codes = first ? await this.newRecoveryCodes(userId) : [];
    await this.changed(user, 'factor_added', ctx);
    return { codes };
  }

  async emailDisable(userId: string, password: string, ctx: ChangeContext): Promise<void> {
    const user = await this.assertPassword(userId, password);
    const removed = await this.prisma.mfaFactor.deleteMany({ where: { userId, kind: 'email' } });
    if (removed.count === 0) throw new NotFoundException();
    await this.afterRemoval(user, ctx);
  }

  /** The browser's request for a new passkey (the person must hold the factor to prove it: user verification is required). */
  async passkeyRegistrationOptions(
    userId: string,
    password: string,
  ): Promise<{ options: unknown; challenge: string }> {
    const user = await this.assertPassword(userId, password);
    const keys = await this.prisma.mfaFactor.findMany({ where: { userId, kind: 'passkey' } });
    if (keys.length >= MFA_LIMITS.maxPasskeys) throw new ConflictException('passkey_limit');
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: webauthnRpId(this.env),
      userName: user.email,
      userDisplayName: user.displayName,
      userID: Buffer.from(user.id),
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: keys.map((k) => ({
        id: k.credentialId!,
        ...(Array.isArray(k.transports) ? { transports: k.transports as never } : {}),
      })),
    });
    return {
      options,
      challenge: await this.tokens.signPasskeyChallenge(options.challenge, 'register', userId),
    };
  }

  async passkeyRegister(
    userId: string,
    password: string,
    input: { challenge: string; name: string; credential: Record<string, unknown> },
    ctx: ChangeContext,
  ): Promise<RecoveryCodesDto> {
    const user = await this.assertPassword(userId, password);
    const expected = await this.tokens.verifyPasskeyChallenge(input.challenge, 'register', userId);
    if (!expected) throw new BadRequestException('passkey_invalid');
    if (
      (await this.prisma.mfaFactor.count({ where: { userId, kind: 'passkey' } })) >=
      MFA_LIMITS.maxPasskeys
    )
      throw new ConflictException('passkey_limit');
    let info;
    try {
      const verified = await verifyRegistrationResponse({
        response: input.credential as never,
        expectedChallenge: expected,
        expectedOrigin: webauthnOrigins(this.env),
        expectedRPID: webauthnRpId(this.env),
        requireUserVerification: true,
      });
      if (!verified.verified || !verified.registrationInfo) throw new Error('not verified');
      info = verified.registrationInfo;
    } catch (e) {
      this.log.debug(`passkey registration failed: ${e instanceof Error ? e.message : e}`);
      throw new BadRequestException('passkey_invalid');
    }
    const first = user.mfaEnabledAt === null;
    try {
      await this.prisma.mfaFactor.create({
        data: {
          id: newId(),
          userId,
          kind: 'passkey',
          name: input.name,
          credentialId: info.credential.id,
          publicKey: Buffer.from(info.credential.publicKey).toString('base64url'),
          counter: BigInt(info.credential.counter),
          ...(info.credential.transports
            ? { transports: info.credential.transports as never }
            : {}),
        },
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw new ConflictException('passkey_exists'); // a credential id is unique across accounts
      throw e;
    }
    const codes = first ? await this.newRecoveryCodes(userId) : [];
    await this.changed(user, 'factor_added', ctx, 'passkey');
    return { codes };
  }

  async passkeyRename(userId: string, password: string, id: string, name: string): Promise<void> {
    await this.assertPassword(userId, password);
    const done = await this.prisma.mfaFactor.updateMany({
      where: { id, userId, kind: 'passkey' },
      data: { name },
    });
    if (done.count === 0) throw new NotFoundException();
  }

  async passkeyRemove(
    userId: string,
    password: string,
    id: string,
    ctx: ChangeContext,
  ): Promise<void> {
    const user = await this.assertPassword(userId, password);
    const factors = await this.prisma.mfaFactor.findMany({ where: { userId } });
    const mine = factors.find((f) => f.id === id && f.kind === 'passkey');
    if (!mine) throw new NotFoundException();
    await this.assertOwnerStaysStrong(
      userId,
      factors.some(
        (f) => f.id !== id && (f.kind === 'passkey' || (f.kind === 'totp' && f.confirmed)),
      ),
    );
    await this.prisma.mfaFactor.delete({ where: { id } });
    await this.afterRemoval(user, ctx);
  }

  async regenerateRecovery(
    userId: string,
    password: string,
    ctx: ChangeContext,
  ): Promise<RecoveryCodesDto> {
    const user = await this.assertPassword(userId, password);
    if (user.mfaEnabledAt === null) throw new ConflictException('mfa_not_enabled');
    const codes = await this.newRecoveryCodes(userId);
    await this.changed(user, 'recovery_regenerated', ctx);
    return { codes };
  }

  /** Turns two-step sign-in off altogether. */
  async disable(userId: string, password: string, ctx: ChangeContext): Promise<void> {
    const user = await this.assertPassword(userId, password);
    await this.assertOwnerStaysStrong(userId, false);
    await this.wipe(userId);
    await this.afterRemoval(user, ctx);
  }

  /** An administrator removes every factor of a person who lost them: all their sessions end and they are told. */
  async adminReset(targetId: string, actorId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: targetId } });
    if (!user) throw new NotFoundException();
    await this.wipe(targetId);
    await this.prisma.refreshToken.updateMany({
      where: { userId: targetId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await this.bus.publish('session.revoked', { userId: targetId, reason: 'mfa_changed' });
    await this.bus.publish('permissions.changed', { userIds: [targetId] });
    this.log.warn(`Two-step sign-in of user ${targetId} was reset by administrator ${actorId}`);
    void this.mail.sendSecurityNotice(
      user.email,
      user.displayName,
      user.locale as Locale,
      'reset_by_admin',
    );
  }

  // ---------------------------------------------------------------- helpers

  private async wipe(userId: string): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.mfaFactor.deleteMany({ where: { userId } }),
      this.prisma.recoveryCode.deleteMany({ where: { userId } }),
      this.prisma.mfaChallenge.deleteMany({ where: { userId } }),
      this.prisma.user.update({
        where: { id: userId },
        data: { mfaEnabledAt: null, mfaStrongAt: null, mfaFailures: 0, mfaLockedUntil: null },
      }),
    ]);
  }

  private async newRecoveryCodes(userId: string): Promise<string[]> {
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
    await this.prisma.$transaction([
      this.prisma.recoveryCode.deleteMany({ where: { userId } }),
      this.prisma.recoveryCode.createMany({
        data: codes.map((c) => ({ id: newId(), userId, codeHash: sha256Hex(c) })),
      }),
    ]);
    return codes;
  }

  /** A team that requires two-step sign-in is owned by someone who must keep a strong factor (an owner cannot be masked). */
  private async assertOwnerStaysStrong(userId: string, strongAfter: boolean): Promise<void> {
    if (strongAfter) return;
    const owned = await this.prisma.team.count({
      where: { ownerId: userId, mfaRequired: true, deletedAt: null },
    });
    if (owned > 0) throw new ConflictException('mfa_owner_required');
  }

  /** The denormalised flags the permission engine reads. */
  private async recompute(userId: string): Promise<void> {
    const factors = await this.prisma.mfaFactor.findMany({
      where: { userId },
      select: { kind: true, confirmed: true },
    });
    const usable = factors.filter((f) => f.kind !== 'totp' || f.confirmed);
    const strong = usable.some((f) => f.kind === 'passkey' || f.kind === 'totp');
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { mfaEnabledAt: true, mfaStrongAt: true },
    });
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        mfaEnabledAt: usable.length === 0 ? null : (user?.mfaEnabledAt ?? new Date()),
        mfaStrongAt: strong ? (user?.mfaStrongAt ?? new Date()) : null,
      },
    });
  }

  private async afterRemoval(user: User, ctx: ChangeContext): Promise<void> {
    const remaining = await this.prisma.mfaFactor.count({ where: { userId: user.id } });
    if (remaining === 0) await this.prisma.recoveryCode.deleteMany({ where: { userId: user.id } });
    await this.changed(user, 'factor_removed', ctx);
  }

  /**
   * After any change of the factors: refresh the flags, end the person's other logins (the one that made the change stays, and learns
   * what it just proved), tell sockets, collaboration and voice to re-read what the person may do, and send the security email.
   */
  private async changed(
    user: User,
    event: SecurityEvent,
    ctx: ChangeContext,
    proved?: 'totp' | 'passkey',
  ): Promise<void> {
    await this.recompute(user.id);
    if (proved) await this.upgradeSession(ctx.sessionId, proved);
    await this.prisma.refreshToken.updateMany({
      where: { userId: user.id, revokedAt: null, familyId: { not: ctx.sessionId } },
      data: { revokedAt: new Date() },
    });
    await this.bus.publish('session.revoked', {
      userId: user.id,
      exceptSessionId: ctx.sessionId,
      reason: 'mfa_changed',
    });
    await this.bus.publish('permissions.changed', { userIds: [user.id] });
    void this.mail.sendSecurityNotice(user.email, user.displayName, user.locale as Locale, event);
  }

  /** The login that has just proved a factor counts as having used it (so the administrator area opens without signing in again). */
  private async upgradeSession(familyId: string, method: Amr): Promise<void> {
    const rows = await this.prisma.refreshToken.findMany({
      where: { familyId, revokedAt: null },
      select: { id: true, amr: true },
    });
    for (const row of rows) {
      const current = Array.isArray(row.amr) ? (row.amr as string[]) : ['pwd'];
      if (!current.includes(method))
        await this.prisma.refreshToken.update({
          where: { id: row.id },
          data: { amr: [...current, method] },
        });
    }
  }

  // ---------------------------------------------------------------- housekeeping (nightly)

  @Cron('20 3 * * *')
  async nightly(): Promise<void> {
    try {
      await this.prune();
    } catch (e) {
      this.log.error(`two-step cleanup failed: ${e instanceof Error ? e.stack : e}`);
    }
  }

  async prune(): Promise<void> {
    const now = new Date();
    await this.prisma.mfaChallenge.deleteMany({
      where: { OR: [{ expiresAt: { lt: now } }, { usedAt: { not: null } }] },
    });
    await this.prisma.recoveryCode.deleteMany({
      where: { usedAt: { lt: new Date(Date.now() - 30 * 86_400_000) } },
    });
  }
}

function toPasskeyDto(f: {
  id: string;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}): PasskeyDto {
  return {
    id: f.id,
    name: f.name,
    createdAt: f.createdAt.toISOString(),
    lastUsedAt: f.lastUsedAt?.toISOString() ?? null,
  };
}
