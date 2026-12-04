# Phase 22: Multi-factor authentication

## Goal
Let people protect their account with a second step at sign-in: an **authenticator app** (TOTP: Google Authenticator, Microsoft Authenticator, 1Password…), a **code sent by email**, or a **passkey / security key** (WebAuthn), with **recovery codes** as a safety net. Passkeys can also be used to sign in **without a password**. An instance can require MFA for administrators or for everybody, and a team can require it for the people who hold powerful permissions.

**Depends on:** 17 (`@Authz` on every route, secret checks, hardening). Touches phases 2 (admin), 4 (permission engine) and 16 (voice enforcement, through the permission engine).

## In scope / Out of scope
- In: TOTP with recovery codes; email codes; passkeys as second factor and for passwordless sign-in; login flow with a challenge; settings → Security; instance policy `MFA_REQUIRED`; team policy `Team.mfaRequired`; admin reset; lockout and notification emails; desktop behaviour; tests.
- Out: SMS codes (needs a paid provider, weakest factor); push-approval ("is this you?") prompts; "remember this device for 30 days" (a later option); hardware-token attestation policies; account recovery without a recovery code or an administrator; MFA for share links or the public reader.

## Decisions (answered by the project owner)
- Methods: **TOTP, email code, passkeys**.
- Passkeys work as a **second factor and for passwordless sign-in** (a passkey with user verification counts as two factors).
- Policy: each person opts in; an instance setting can require it for **administrators or everyone**; a **team** can require it for members who hold elevated permissions.

## Design

### Factors
- **TOTP.** Own implementation of RFC 6238 (HMAC-SHA1, 6 digits, 30 s step, accepts the previous and next step), tested with the RFC vectors. A used step is remembered (`MfaFactor.lastStep`) so a code works once. The secret (20 random bytes, base32) is encrypted with **AES-256-GCM** using `MFA_ENCRYPTION_KEY`; the key id is stored with the ciphertext so the key can be rotated. Without the key TOTP is **off** (`GET /api/features` says `mfa.totp: false`; the website hides it). The `otpauth://` QR code is drawn in the browser with `qrcode-generator` (already a web dependency, used by `features/calendar/calendar-sync.ts`); the secret is also shown as text for manual entry.
- **Email code.** 6 digits, valid 10 minutes, stored hashed (`sha256`), resend cooldown 60 s, at most 5 tries. Needs a verified email. A new mail template layout without a button (`mail/templates.ts`: `render()` always adds a button and fallback link today); en + pt copy.
- **Passkeys.** `@simplewebauthn/server` and `@simplewebauthn/browser`. Relying-party id `WEBAUTHN_RP_ID` (default: the host of `APP_URL`), expected origins `WEBAUTHN_ORIGINS` (default: `APP_URL`). Registration asks for a discoverable credential and `userVerification: 'required'`; the signature counter is checked and stored. Several passkeys per account, each with a name ("Laptop", "YubiKey").
- **Recovery codes.** 10 single-use codes (`xxxx-xxxx`), stored as `sha256`, shown **once** when MFA is first enabled and on "Regenerate" (which voids the old set). Using one sends a security email and shows how many remain.
- **Strong vs weak.** TOTP and passkeys are **strong**. The **email code is weak**: a password reset reaches the same mailbox, so an email code alone never satisfies the administrator or team policies (it can satisfy "enabled" for `MFA_REQUIRED=all` and the personal opt-in).

### Data model (one migration, `mfa`, with its own migration test)
```
MfaFactor     { id, userId, kind: totp|email|passkey, name, secretEnc?, keyId?, lastStep?,
                credentialId?, publicKey?, counter?, transports JSON?, createdAt, lastUsedAt? }
RecoveryCode  { id, userId, codeHash, usedAt? }
MfaChallenge  { id, userId, tokenHash, expiresAt (5 min), attempts INT, emailCodeHash?, emailSentAt?,
                webauthnChallenge?, usedAt? }
User          adds mfaEnabledAt?, mfaStrongAt?, mfaFailures INT, mfaLockedUntil?
RefreshToken  adds amr JSON?                     // methods used to sign in; null = ["pwd"]
Team          adds mfaRequired BOOL default false
```
- `User.mfaEnabledAt` / `mfaStrongAt` are denormalised so the permission engine can read them in batches (viewer lists, voice enforcement) without joining factors.
- Passkey sign-in without a password uses a **stateless signed challenge** (a short-lived JWT carrying the WebAuthn challenge), so anonymous requests never write rows.
- Expired challenges and used recovery codes are pruned by the nightly job that already prunes tokens.

### Sign-in
1. `POST /api/auth/login { email, password }`. Password checked as today (argon2id, dummy hash for unknown emails, `auth.service.ts` ~103-110). If the account has **no** factor: unchanged (session issued).
2. If it has factors: **`401 { code: 'mfa_required', challenge, methods: ['totp'|'email'|'passkey'|'recovery'] }`**, no cookie, no tokens. (A 401 rather than a 200 so a cached older client shows an error instead of a half-built session.)
3. The client completes with one of:
   - `POST /api/auth/mfa/verify { challenge, method: 'totp'|'recovery'|'email', code }`;
   - `POST /api/auth/mfa/email { challenge }` (sends the code; rate limited), then `verify` with `method: 'email'`;
   - `POST /api/auth/mfa/passkey/options { challenge }` then `POST /api/auth/mfa/verify { challenge, method: 'passkey', credential }`.
   Success calls `issueSession` with the `amr` list (`['pwd','totp']`, `['pwd','passkey']`, `['pwd','recovery']`…).
4. **Passwordless**: `POST /api/auth/passkey/options` (no body; returns options + a signed challenge) and `POST /api/auth/passkey/login { challenge, credential }` (discoverable credential; `userVerification: required`) → session with `amr: ['passkey']`, counted as MFA.
5. **Unknown or wrong challenge looks identical to a missing one** (same status and body, no counter change), like the invite and share tokens.
6. **Guessing is limited three ways:** 5 tries per challenge, the existing per-address throttle on `/auth/login` (10 per minute), and a **per-account failure counter** (`mfaFailures`, `mfaLockedUntil`: after 10 failures in a row the second step is locked for 15 minutes and the owner gets an email). Without the third, `/auth/login` could mint new challenges forever.

### Sessions carry `amr`
- `AuthUser` (`auth/auth.decorators.ts:3`) and `signAccess` / `verifyAccess` (`auth/token.service.ts` ~23-42) get an `amr` claim; a token without it means `['pwd']`.
- `issueSession` stores `amr` on the `RefreshToken` row; **`refresh` copies `row.amr` into the child row** (`auth.service.ts` ~175-185), or the first refresh would downgrade the session.
- The media token does not carry it. The realtime handshake, collab auth and media token read the access token directly (`realtime.gateway.ts` ~98 and ~246, `collab.service.ts` ~140, `media.controller.ts` ~106): they apply the same policy checks as the global guard (below).

### Policy
- **`MFA_REQUIRED=off|admins|all`** (default `off`).
  - `admins`: the Administration area, the admin routes **and** `/api/metrics` need a session whose `amr` contains a strong factor. `AdminGuard` and `MetricsGuard` (`ops/metrics.ts` ~49 repeats the admin check) use **one shared helper**. An administrator without MFA gets `403 mfa_required_admin` and the website sends them to Settings → Security.
  - `all`: until a person has enrolled any factor, only `/api/auth/*`, `/api/me` and `/api/me/mfa/*` (and logout) answer; everything else is `403 mfa_enrollment_required`, and the website opens the enrollment screen. The sockets and collab connections refuse the same way. `/api/auth/media-token` is **not** exempt.
- **`Team.mfaRequired`** (a switch in Team settings): a member **without a strong factor** has the **elevated permission bits masked** in the permission engine: `ADMINISTRATOR, MANAGE_TEAM, MANAGE_ROLES, MANAGE_MEMBERS, MANAGE_PROJECTS, MANAGE_CHANNELS, MANAGE_MESSAGES, MUTE_MEMBERS, MOVE_MEMBERS, MANAGE_BOARDS, MANAGE_LABELS, MANAGE_NOTEBOOKS, MANAGE_MEETINGS, VIEW_AUDIT_LOG`. Everything else they hold stays (they can still read and talk).
  - **Where:** `computePermissions` in `packages/shared/src/permissions/compute.ts` (~136) gets a new `PermissionInput` field (e.g. `mfaStrong: boolean`, `mfaRequired: boolean`) and applies the mask **before** the owner and ADMINISTRATOR shortcuts (~140, ~144), otherwise an ADMINISTRATOR-role holder keeps everything. A masked ADMINISTRATOR keeps only the ordinary bits of their other roles; it should also lose `CREATE_INVITES`, `SHARE_NOTEBOOKS` and `DELETE_PAGES`, which the ADMINISTRATOR shortcut would otherwise grant. `buildInput` (`permission.service.ts` ~124) fills the fields, which covers channel/board/space viewers and voice (`voice.service.ts` `party()` ~330 and the enforce sweep ~594). `permissions/explain.ts` (its test compares it with `computePermissions` on 5000 random inputs) and `roles/preview.service.ts` ("view as") are updated too.
  - **User, not session:** the mask depends on whether the **account** has a strong factor, not on how this session signed in (viewer lists and voice enforcement have no session). Enrolling or removing a factor revokes the other sessions and publishes `permissions.changed`, so sockets, collab, voice and the web react at once.
  - **The owner cannot be masked** (owner checks live outside the bits: `voice.service.ts` `isOwner` ~334, `teams.service`, `membership.service`, `calendar/event-access.ts`). So: a team that requires MFA refuses removing its **owner's last strong factor** (`409 mfa_owner_required`), refuses an ownership transfer to someone without one, and only an owner with a strong factor can switch the setting on.
  - The web reads permissions from the server (`TeamMeDto`, `/api/board-permissions`, `/api/notebook-permissions`), so no client-side computation changes; `TeamMeDto.mfaRestricted` drives a banner: "This team requires two-step sign-in for moderators. Set it up in Settings → Security."

### Account management (`/api/me/mfa/*`, all need the **current password**, except GET)
`GET` (factors, counts, recovery codes left); `POST totp/setup` → `{ secret, uri }`; `POST totp/confirm { code }`; `POST email/enable` and `DELETE email`; `POST passkeys/options`, `POST passkeys { credential, name }`, `PATCH/DELETE passkeys/:id`; `POST recovery/regenerate`; `DELETE` (turn MFA off; refused for a team owner as above). Every change: revokes the **other** sessions (new reason `mfa_changed`), publishes `permissions.changed`, and sends a security email to the account. Admin: `POST /api/admin/users/:id/mfa/reset` removes every factor and revokes **all** that user's sessions, audited, and emails the person.

### Settings (`env.ts`; run `npm run docs:config`; also `.env.example` and the compose `server` environment)
- `MFA_ENCRYPTION_KEY` — ≥ 32 chars, decodes to 32 bytes, must differ from the JWT secrets, in `placeholderCandidates` (`env.ts` ~266) so production refuses a placeholder; an optional `MFA_ENCRYPTION_KEY_OLD` lets a rotation decrypt old rows (each row stores its key id).
- `MFA_REQUIRED` — `off | admins | all`.
- `WEBAUTHN_RP_ID` — default the host of `APP_URL`; must be that host or a parent domain of it.
- `WEBAUTHN_ORIGINS` — default `APP_URL`; parsed with `originList`; https only (localhost allowed).
- Each setting goes **inside the `envSchema = z.object({…}).superRefine(…)`** with a `/** … */` comment, a literal `.default(…)` and `z.enum([...])` where it is a choice, because `scripts/env-doc.mjs` reads exactly that; then `npm run docs:config`, or the test on `docs/configuration.md` fails.
- `GET /api/features` gains `mfa: { totp, passkey }`. The login page fetches it itself (`data/features.ts` only fetches after sign-in).

### Web
- **Login** (`features/auth/auth-pages.ts`, `Login` ~27-70): on `mfa_required` a second screen with the methods the account has (authenticator code, email code with "Send code", passkey button, "Use a recovery code"); the primary choice is a passkey when one exists. A **"Sign in with a passkey"** button on the first screen (hidden when the browser has no WebAuthn). `AuthStore.login()` (`core/auth-store.ts` ~173) handles the challenge; `toProblem()` maps the new codes to i18n keys.
- Offline resume (`resumeOffline`, `auth-store.ts` ~132) trusts the cached user as before; MFA is a sign-in step, not a per-request check offline.
- **Settings → Security** (new card between Password and Sessions in `features/settings/settings-page.ts` ~147-169): factor list, "Set up authenticator app" (QR + secret + confirm), "Email codes", "Add a passkey", "Recovery codes" (show once, copy, download), "Turn off". Asks for the password before each change.
- **Team settings**: switch "Require two-step sign-in for moderators" and the explanation banner for restricted members.
- **Administration → users**: a "Reset two-step" action (`features/admin/admin-page.ts` ~84-113; `AdminUserDto` in `shared/src/dto/quota.ts` ~86-95 gets `mfa: boolean`).
- Enrollment screen for `MFA_REQUIRED=all`.

### Desktop (Electron)
- The shell loads the hosted website (partition `persist:os_planner`, `sandbox: true`, `will-navigate` stays on the server's origin): WebAuthn is **not** blocked by any of it, and `permissions.ts mayUse` does not need a change (WebAuthn is not a permission request).
- Platform authenticators: **Windows Hello** works; on **macOS and Linux** Electron has no platform passkey support, so expect security keys (and TOTP/email). Detect with `PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()` and keep TOTP visible when it is false. Check on each OS before documenting it.
- A custom server address that is a bare IP or plain `http://` breaks passkeys (RP id and secure context): the settings page says so when it detects it.

## API summary (every route has `@Authz`; see "authz tests")
`POST /api/auth/login` (changed), `POST /api/auth/mfa/email`, `POST /api/auth/mfa/passkey/options`, `POST /api/auth/mfa/verify`, `POST /api/auth/passkey/options`, `POST /api/auth/passkey/login`; `GET/DELETE /api/me/mfa`, `POST /api/me/mfa/totp/setup|confirm`, `POST|DELETE /api/me/mfa/email`, `POST /api/me/mfa/passkeys/options`, `POST /api/me/mfa/passkeys`, `PATCH|DELETE /api/me/mfa/passkeys/:id`, `POST /api/me/mfa/recovery/regenerate`; `POST /api/admin/users/:id/mfa/reset`; `PATCH /api/teams/:id` accepts `mfaRequired` (owner with a strong factor).

## Security & permissions
- Secrets: TOTP secrets encrypted at rest, recovery and email codes only as hashes, the WebAuthn public key is not secret. `scrub.ts` (~21) gains `code`, `challenge` and `credential` so they never reach the logs.
- Responses never reveal which factor exists for an email that does not log in correctly: the 401 `mfa_required` is only sent **after** a correct password.
- Timing and equality: `safeEqualHex` (`common/crypto.ts`) for hashes; a fixed dummy path for unknown challenges.
- Passkey: origin, RP id, challenge, counter and user verification are all checked by the library with our expected values; credential ids are unique across accounts.
- The email code is a weak factor and cannot satisfy the administrator or team policies.
- Lockout and per-challenge limits as above; security emails on enroll, remove, recovery-code use and lockout.
- Document in the security review (`phases/security-review.md`) and in the README (Security section): what MFA protects, what it does not (a stolen session), and the recovery path (recovery code, or an administrator reset).

## Authz tests (`apps/server/test/authz.test.ts`)
- The ten personas stay **without** MFA and the instance at `MFA_REQUIRED=off`, so their `POST /api/auth/login` sign-ins (~567-572, ~971) keep working; MFA scenarios use their own users.
- `/api/auth/mfa/*` and `/api/auth/passkey/login`: `scope: 'secret'`, an `own:` case, and added to the wrong-secret probes (~1721), which require an identical answer twice: an unknown challenge must not change any counter.
- `/api/me/mfa/*`: `scope: 'self'`, with a wrong `currentPassword` and `alsoOk: [401]` like `POST /api/me/password` (~987); `DELETE …/passkeys/:id`: `own`, with a row inserted through Prisma; bodies are strict zod objects (`{ challenge, credential }`).
- The admin reset: `scope: 'admin'`.

## Quota impact
None. Row counts are small and limited: at most 10 passkeys and 1 TOTP per account.

## i18n keys
`auth.mfa.*` (second step, methods, send code, wrong code, locked, recovery, passkey, sign in with passkey), `settings.security.*`, `team.mfa.*` (switch, banner), `admin.mfaReset`, `errors.mfa_required|mfa_invalid|mfa_locked|mfa_enrollment_required|mfa_required_admin|mfa_owner_required|passkey_unsupported`; mail copy (code email, "a factor was added/removed", "a recovery code was used", "sign-in locked") in `mail/templates.ts` en + pt.

## Implementation steps
1. Shared: TOTP (RFC vectors), recovery-code format, elevated-bits list, `PermissionInput` fields and the mask in `computePermissions`/`explain.ts`.
2. Env settings and `docs/configuration.md`; `MFA_ENCRYPTION_KEY` helper (AES-GCM, key ids); migration `mfa`.
3. Server auth: challenge model, login change, verify/email/passkey endpoints, `amr` in tokens and refresh, lockout, security mail.
4. `/me/mfa/*`, session revocation, `permissions.changed`; admin reset.
5. Policy: `MFA_REQUIRED` checks (guard, sockets, collab, media, metrics), team switch, owner rules, `PermissionService.buildInput`, voice enforcement.
6. Web: login second step, passkey buttons, Settings → Security, team switch and banner, admin reset, enrollment screen.
7. Desktop checks on each OS; README, security review, `.env.example`, compose; `phases/todo.md`.

## Acceptance criteria
1. [shared] TOTP matches the RFC 6238 test vectors, ±1 step window, one use per step; the elevated-bits mask runs before the owner/ADMINISTRATOR shortcuts (an ADMINISTRATOR-role holder without MFA loses every elevated bit and `CREATE_INVITES`/`SHARE_NOTEBOOKS`/`DELETE_PAGES`); `explain` still agrees with `computePermissions` on the 5000 random inputs including the new fields.
2. [server] Each factor end to end: setup, confirm, sign in; wrong code, expired code, 6th attempt, replayed TOTP step; a recovery code works once and sends an email; email code needs a verified email and respects the cooldown.
3. [server] Passkey: register, sign in as second factor, sign in passwordless; wrong origin or RP id, wrong challenge, replayed or lower counter refused.
4. [server] The 401 `mfa_required` is sent only after a correct password; wrong challenge = missing challenge (same answer, no counter change); lockout after repeated failures, with the email, and it ends.
5. [server] `amr` is in the access token, stored on the refresh row and **kept through a refresh**; a token without `amr` is `['pwd']`.
6. [server] `MFA_REQUIRED=admins`: an administrator without a strong factor (or with only an email code) gets 403 on admin routes and `/api/metrics`; `all`: other routes, sockets, collab and the media token refuse until enrolled; `off`: nothing changes.
7. [server] Team policy: a member without a strong factor loses the elevated bits on REST, in sockets and rooms, in voice enforcement and in "view as"; enrolling restores them at once (`permissions.changed`); allowed, denied and 404 cases for the switch; the owner's last strong factor cannot be removed; transfer to someone without MFA refused; only an owner with a strong factor can switch it on.
8. [server] Changing or removing a factor revokes the other sessions; an administrator reset revokes all of that user's sessions, is audited and emailed.
9. [server] Settings: a placeholder or short `MFA_ENCRYPTION_KEY` is refused in production, equal to a JWT secret is refused, `WEBAUTHN_RP_ID` not matching `APP_URL` is refused, `docs/configuration.md` is current; key rotation decrypts old rows.
10. [server] `authz.test.ts` covers every new route (see above); the migration `mfa` is applied to a database with phase 21 data (`only('mfa')`).
11. [web e2e] Enroll TOTP (the test computes the code), sign out, sign in with it; sign in with a recovery code; email code through `FakeMail`; a passkey with Chrome's virtual authenticator (`WebAuthn.addVirtualAuthenticator` over CDP): register, second factor, passwordless; `MFA_REQUIRED=all` forces the enrollment screen; the team banner appears for a restricted member and disappears after enrolling.
12. [desktop] In the Electron shell on Windows: Windows Hello registers and signs in; TOTP works; on macOS/Linux the page offers security keys and TOTP only (manual; record the result in the phase's Result).
13. [manual] A real authenticator app and a real hardware key; the security emails read well in `pt-PT`.
14. [i18n] `node scripts/i18n-check.mjs` passes.

## Definition of done
See [overview §4.3](overview.md#43-definition-of-done-all-phases).

## Result (2026-12-03)

Built, shared: `mfa/totp.ts` (own RFC 4226/6238, base32, ±1 window, one use per step, `otpauth://` address) and `mfa/recovery.ts` (`xxxx-xxxx` codes), entry `@os-planner/shared/mfa`; `dto/mfa-consts.ts` (also in `/lite`: methods, `amr` values, limits, `hasStrongAmr`) and `dto/mfa.ts` (schemas and DTOs); the elevated-bit list and `mfaRestricted()` in `permissions/compute.ts`, the `mfa` reason in `explain.ts` (mask applied before the ADMINISTRATOR shortcut and before the GATED loop, owner never masked).
Server: `auth/mfa/mfa-crypto.ts` (AES-256-GCM, key id stored, `MFA_ENCRYPTION_KEY_OLD` opens older rows and rewrites them on use), `mfa.service.ts` (challenges, the five answers, lockout, email code, passkey ceremonies with `@simplewebauthn/server`, factor changes, admin reset, nightly prune), `mfa.controller.ts` (`/api/me/mfa/*`), the `/api/auth/mfa/*` and `/api/auth/passkey/*` routes in `auth.controller.ts`, `amr` in `TokenService`/refresh rows, `AdminGuard`/`MetricsGuard` (`mfa_required_admin`), the enrollment check in `AuthGuard`, the realtime gateway, collab and media, `PermissionService.buildInput(…, mfaStrong)` (and `strongOf`) on every path including viewer lists and "view as", `Team.mfaRequired` with the owner rules, `TeamMeDto.mfaRestricted`, `GET /api/features` (`mfa`), scrub rules, migration `20261203120000_mfa`, mail (code layout without a button, six security notices) en + pt.
Web: login second step and "Sign in with a passkey" (`auth-pages.ts`, `core/webauthn.ts`, `AuthStore`), Settings → Security (`settings/security-card.ts`: QR with `qrcode-generator`, recovery codes shown once with copy and download, password asked per change), the team switch in team settings → Access and the banner (`team/mfa-banner.ts`), Administration → *Reset two-step*, the `/enroll` screen (reached from the HTTP interceptor on `403 mfa_enrollment_required`), en + pt texts.

Decisions and deviations:
- `signAccess(userId, sessionId, ttl, amr)`: `amr` is the fourth argument so existing callers keep working; a token or refresh row without the claim is `['pwd']`.
- A passkey sign-in with no password carries `amr: ['passkey']` (both factors in one, strong) and respects the second-step lockout. Its challenge is a signed 5-minute JWT; the hash is recorded (unique) before the answer is checked, so it works once.
- Changing a factor upgrades the live refresh rows of the login that made the change (`totp`/`passkey` added), and the web asks for a new access token afterwards, so the Administration area opens without signing in again.
- `MFA_REQUIRED=all` answers only `/api/auth/*` (not `media-token`), `/api/me` and `/api/me/mfa/*`; the website's interceptor takes the person to `/enroll`. `GET /api/features` also says which level is set.
- The team's two-step switch is the owner's alone and lives with the other access settings; the team page and the settings page show the banner.
- An administrator reset can leave the owner of a team that requires two-step sign-in without a strong factor (it is a recovery action); the owner is never restricted, and the team keeps working.
- The web interceptor no longer refreshes the token and retries on a 401 that is `invalid_credentials`, `mfa_invalid` or `mfa_locked` (a new token cannot change those answers, and a retry would count a second wrong try).
- Passkeys need `https` or `localhost`; `WEBAUTHN_RP_ID`/`WEBAUTHN_ORIGINS` only for several names. A chosen host cannot change without invalidating the passkeys.
- Test env: `test/env.ts` sets its own `MFA_ENCRYPTION_KEY` and clears the other MFA settings, so tests never depend on the real `.env`.

Checked: shared 430 (RFC vectors, mask, 5000-scenario agreement incl. the new fields), server 759 (`mfa.test.ts` 21: every factor, replay, lockout, unknown/used/made-up challenge alike, `amr` through refresh, policies `admins`/`all` incl. sockets, team mask and owner rules, key rotation, env validation; `authz.test.ts` with every new route; migration `only('mfa')`; scrub), apart from the two Redis tests that need `docker compose --profile scale up -d redis`; web e2e `mfa.e2e.mjs` 5/5 (TOTP set up, sign-in, wrong and replayed code, recovery code once; email code through Mailpit; a Chrome virtual authenticator for registering, second step and passwordless; the team banner appearing and going without a reload; `MFA_REQUIRED=all` enrollment screen), `i18n-check` ok, initial bundle 239.6 kB (+2.3 kB; the WebAuthn library is lazy).
Open: acceptance 12 (Electron on Windows, macOS, Linux: Windows Hello, security keys; not run) and 13 (a real authenticator app, a real hardware key, the `pt-PT` mails read by a person).
