// The constants of two-step sign-in, without zod (the first-load code of the web app imports them through `@os-planner/shared/lite`).

/** The second-step methods a sign-in can offer. */
export const MFA_METHODS = ['totp', 'email', 'passkey', 'recovery'] as const;
export type MfaMethod = (typeof MFA_METHODS)[number];
/** What a session records of how it was started (`amr`): the password and/or the second step. */
export const AMR_VALUES = ['pwd', 'totp', 'email', 'passkey', 'recovery'] as const;
export type Amr = (typeof AMR_VALUES)[number];
/** Methods that count as a strong second factor: an email code does not (a password reset reaches the same mailbox). */
export const STRONG_AMR: readonly Amr[] = ['totp', 'passkey'];
export const hasStrongAmr = (amr: readonly string[] | null | undefined): boolean =>
  !!amr?.some((m) => (STRONG_AMR as readonly string[]).includes(m));

export const MFA_LIMITS = {
  maxPasskeys: 10,
  challengeMinutes: 5,
  emailCodeMinutes: 10,
  emailResendSeconds: 60,
  attemptsPerChallenge: 5,
  lockoutAfterFailures: 10,
  lockoutMinutes: 15,
  factorNameMax: 60,
} as const;
