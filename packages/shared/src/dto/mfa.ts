import { z } from 'zod';
import { MFA_LIMITS, type MfaMethod } from './mfa-consts';

export * from './mfa-consts';

/** The answer of `POST /api/auth/login` (status 401) when the password was right and a second step is needed. */
export interface MfaRequiredResponse {
  code: 'mfa_required';
  /** Opaque; sent back with the answer. Valid for a few minutes. */
  challenge: string;
  methods: MfaMethod[];
  statusCode: 401;
}

const challengeSchema = z.string().min(20).max(600); // an opaque token, or the signed JWT of a passkey challenge
/** A WebAuthn credential as the browser's JSON form (validated by the library; here only bounded). */
const credentialSchema = z
  .record(z.string(), z.unknown())
  .refine((v) => JSON.stringify(v).length <= 20_000, 'too large');

export const mfaVerifySchema = z.discriminatedUnion('method', [
  z.object({
    challenge: challengeSchema,
    method: z.enum(['totp', 'email', 'recovery']),
    code: z.string().trim().min(1).max(64),
  }),
  z.object({
    challenge: challengeSchema,
    method: z.literal('passkey'),
    credential: credentialSchema,
  }),
]);
export type MfaVerifyInput = z.infer<typeof mfaVerifySchema>;
export const mfaChallengeOnlySchema = z.object({ challenge: challengeSchema });
export const passkeyLoginSchema = z.object({
  challenge: challengeSchema,
  credential: credentialSchema,
});

// ---------------------------------------------------------------- settings (Settings → Security)

const password = z.string().min(1).max(128);
export const mfaPasswordSchema = z.object({ currentPassword: password });
export const totpConfirmSchema = z.object({
  currentPassword: password,
  code: z.string().trim().min(1).max(16),
});
export const passkeyRegisterSchema = z.object({
  currentPassword: password,
  /** The signed challenge that came with the options. */
  challenge: challengeSchema,
  name: z.string().trim().min(1).max(MFA_LIMITS.factorNameMax),
  credential: credentialSchema,
});
export const passkeyRenameSchema = z.object({
  currentPassword: password,
  name: z.string().trim().min(1).max(MFA_LIMITS.factorNameMax),
});

export interface PasskeyDto {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface MfaStatusDto {
  /** Any second factor is on. */
  enabled: boolean;
  /** An authenticator app or a passkey is on (what the policies ask for). */
  strong: boolean;
  totp: boolean;
  email: boolean;
  passkeys: PasskeyDto[];
  recoveryCodesLeft: number;
  /** What this server can do (`GET /api/features` says the same). */
  available: { totp: boolean; passkey: boolean };
  /** The instance setting. */
  required: 'off' | 'admins' | 'all';
}

export interface TotpSetupDto {
  /** Base32, for typing it into an app by hand. */
  secret: string;
  /** otpauth:// address: drawn as a QR code by the browser. */
  uri: string;
}

/** Recovery codes are shown once, in this answer. */
export interface RecoveryCodesDto {
  codes: string[];
}
