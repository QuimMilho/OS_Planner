import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  idSchema,
  mfaPasswordSchema,
  passkeyRegisterSchema,
  passkeyRenameSchema,
  totpConfirmSchema,
  type MfaStatusDto,
  type RecoveryCodesDto,
  type TotpSetupDto,
} from '@os-planner/shared';
import type { z } from 'zod';
import { CurrentUser, type AuthUser } from '../../common/auth.decorators.js';
import { Authz } from '../../common/authz.js';
import { MfaService } from './mfa.service.js';

/** Ten wrong passwords a minute are plenty: every change below asks for the current password again. */
const strict = { default: { limit: 10, ttl: 60_000 } };
const Id = () => Param('id', { schema: idSchema });
type Password = z.infer<typeof mfaPasswordSchema>;

/**
 * Settings → Security: the person's own second factors. Every change needs the current password (a stolen session alone cannot weaken the
 * account), ends the person's other logins, tells them by email, and asks the other parts of the server to re-read what they may do.
 */
@Controller('me/mfa')
export class MfaController {
  constructor(private readonly mfa: MfaService) {}

  @Authz({ scope: 'self' })
  @Get()
  status(@CurrentUser() u: AuthUser): Promise<MfaStatusDto> {
    return this.mfa.status(u.id);
  }

  /** Starts adding an authenticator app: the secret to put into it. Nothing counts until \`totp/confirm\`. */
  @Throttle(strict)
  @HttpCode(200)
  @Authz({
    scope: 'self',
    note: 'needs the current password; 422 when the server has no MFA_ENCRYPTION_KEY',
  })
  @Post('totp/setup')
  totpSetup(
    @CurrentUser() u: AuthUser,
    @Body({ schema: mfaPasswordSchema }) body: Password,
  ): Promise<TotpSetupDto> {
    return this.mfa.totpSetup(u.id, body.currentPassword);
  }

  @Throttle(strict)
  @HttpCode(200)
  @Authz({
    scope: 'self',
    note: 'needs the current password and a code from the app; the first factor also returns the recovery codes, once',
  })
  @Post('totp/confirm')
  totpConfirm(
    @CurrentUser() u: AuthUser,
    @Body({ schema: totpConfirmSchema }) body: z.infer<typeof totpConfirmSchema>,
  ): Promise<RecoveryCodesDto> {
    return this.mfa.totpConfirm(u.id, body.currentPassword, body.code, { sessionId: u.sessionId });
  }

  @Throttle(strict)
  @HttpCode(204)
  @Authz({
    scope: 'self',
    note: "needs the current password; 409 mfa_owner_required when a team that requires two-step sign-in would lose its owner's last strong factor",
  })
  @Delete('totp')
  async totpRemove(
    @CurrentUser() u: AuthUser,
    @Body({ schema: mfaPasswordSchema }) body: Password,
  ): Promise<void> {
    await this.mfa.totpRemove(u.id, body.currentPassword, { sessionId: u.sessionId });
  }

  @Throttle(strict)
  @HttpCode(200)
  @Authz({ scope: 'self', note: 'needs the current password and a verified email address' })
  @Post('email')
  emailEnable(
    @CurrentUser() u: AuthUser,
    @Body({ schema: mfaPasswordSchema }) body: Password,
  ): Promise<RecoveryCodesDto> {
    return this.mfa.emailEnable(u.id, body.currentPassword, { sessionId: u.sessionId });
  }

  @Throttle(strict)
  @HttpCode(204)
  @Authz({ scope: 'self', note: 'needs the current password' })
  @Delete('email')
  async emailDisable(
    @CurrentUser() u: AuthUser,
    @Body({ schema: mfaPasswordSchema }) body: Password,
  ): Promise<void> {
    await this.mfa.emailDisable(u.id, body.currentPassword, { sessionId: u.sessionId });
  }

  /** What the browser needs to create a passkey (and a signed challenge to bring back with it). */
  @Throttle(strict)
  @HttpCode(200)
  @Authz({ scope: 'self', note: 'needs the current password; 409 passkey_limit at ten' })
  @Post('passkeys/options')
  passkeyOptions(
    @CurrentUser() u: AuthUser,
    @Body({ schema: mfaPasswordSchema }) body: Password,
  ): Promise<{ options: unknown; challenge: string }> {
    return this.mfa.passkeyRegistrationOptions(u.id, body.currentPassword);
  }

  @Throttle(strict)
  @HttpCode(200)
  @Authz({
    scope: 'self',
    note: 'needs the current password and the signed challenge of passkeys/options (made for this person)',
  })
  @Post('passkeys')
  passkeyRegister(
    @CurrentUser() u: AuthUser,
    @Body({ schema: passkeyRegisterSchema }) body: z.infer<typeof passkeyRegisterSchema>,
  ): Promise<RecoveryCodesDto> {
    return this.mfa.passkeyRegister(u.id, body.currentPassword, body, { sessionId: u.sessionId });
  }

  @Throttle(strict)
  @HttpCode(204)
  @Authz({ scope: 'own', note: "needs the current password; somebody else's passkey is a 404" })
  @Patch('passkeys/:id')
  async passkeyRename(
    @CurrentUser() u: AuthUser,
    @Id() id: string,
    @Body({ schema: passkeyRenameSchema }) body: z.infer<typeof passkeyRenameSchema>,
  ): Promise<void> {
    await this.mfa.passkeyRename(u.id, body.currentPassword, id, body.name);
  }

  @Throttle(strict)
  @HttpCode(204)
  @Authz({ scope: 'own', note: "needs the current password; somebody else's passkey is a 404" })
  @Delete('passkeys/:id')
  async passkeyRemove(
    @CurrentUser() u: AuthUser,
    @Id() id: string,
    @Body({ schema: mfaPasswordSchema }) body: Password,
  ): Promise<void> {
    await this.mfa.passkeyRemove(u.id, body.currentPassword, id, { sessionId: u.sessionId });
  }

  /** New recovery codes; the old ones stop working. */
  @Throttle(strict)
  @HttpCode(200)
  @Authz({ scope: 'self', note: 'needs the current password' })
  @Post('recovery/regenerate')
  recoveryRegenerate(
    @CurrentUser() u: AuthUser,
    @Body({ schema: mfaPasswordSchema }) body: Password,
  ): Promise<RecoveryCodesDto> {
    return this.mfa.regenerateRecovery(u.id, body.currentPassword, { sessionId: u.sessionId });
  }

  /** Turns two-step sign-in off altogether. */
  @Throttle(strict)
  @HttpCode(204)
  @Authz({
    scope: 'self',
    note: 'needs the current password; 409 mfa_owner_required for the owner of a team that requires it',
  })
  @Delete()
  async disable(
    @CurrentUser() u: AuthUser,
    @Body({ schema: mfaPasswordSchema }) body: Password,
  ): Promise<void> {
    await this.mfa.disable(u.id, body.currentPassword, { sessionId: u.sessionId });
  }
}
