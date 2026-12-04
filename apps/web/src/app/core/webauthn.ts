import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import type { MfaMethod } from '@os-planner/shared';

/** Does this browser (or the desktop shell's) know passkeys at all? */
export const passkeysSupported = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.PublicKeyCredential === 'function' &&
  !!navigator.credentials;

/** The person closed the browser's prompt (or it timed out): not an error to show. */
const cancelled = (e: unknown): boolean =>
  e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'AbortError');

/** Asks the browser to create a passkey. Null when the person cancelled. The library loads only when it is needed. */
export async function createPasskey(
  optionsJSON: PublicKeyCredentialCreationOptionsJSON,
): Promise<Record<string, unknown> | null> {
  const { startRegistration } = await import('@simplewebauthn/browser');
  try {
    return (await startRegistration({ optionsJSON })) as unknown as Record<string, unknown>;
  } catch (e) {
    if (cancelled(e) || (e as { name?: string }).name === 'NotAllowedError') return null;
    throw e;
  }
}

/** Asks the browser to answer a sign-in request with a passkey. Null when the person cancelled. */
export async function usePasskey(
  optionsJSON: PublicKeyCredentialRequestOptionsJSON,
): Promise<Record<string, unknown> | null> {
  const { startAuthentication } = await import('@simplewebauthn/browser');
  try {
    return (await startAuthentication({ optionsJSON })) as unknown as Record<string, unknown>;
  } catch (e) {
    if (cancelled(e) || (e as { name?: string }).name === 'NotAllowedError') return null;
    throw e;
  }
}

/** What the second step of a sign-in asks for: the challenge from the server and what the account can answer it with. */
export interface MfaChallenge {
  challenge: string;
  methods: MfaMethod[];
}
