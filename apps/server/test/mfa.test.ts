import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MFA_LIMITS, Permission, permissionsToString } from '@os-planner/shared';
import { base32Decode, totpAt } from '@os-planner/shared/mfa';
import { MfaCrypto } from '../src/auth/mfa/mfa-crypto.js';
import { parseEnv } from '../src/config/env.js';
import { createTestApp, GOOD_PASSWORD, type TestApp } from './app.js';
import { signup, uuid, type Account } from './helpers.js';
import { closeSockets, connect, listen, refused } from './sockets.js';
import { VirtualAuthenticator } from './virtual-authenticator.js';

const ADMIN_EMAIL = `mfa-admin${Date.now()}@example.com`;
const WRONG = { currentPassword: 'wrong password here' };
const pw = { currentPassword: GOOD_PASSWORD };

/** The claims of an access token (it is signed, not secret). */
const claims = (token: string): { amr?: string[]; sid: string } =>
  JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());

let t: TestApp;
const saved = { admin: process.env.ADMIN_EMAILS, required: process.env.MFA_REQUIRED };

async function boot(required: 'off' | 'admins' | 'all'): Promise<TestApp> {
  process.env.ADMIN_EMAILS = ADMIN_EMAIL;
  process.env.MFA_REQUIRED = required;
  return createTestApp();
}

beforeAll(async () => {
  t = await boot('off');
});
afterAll(async () => {
  await t.close();
  if (saved.admin === undefined) delete process.env.ADMIN_EMAILS;
  else process.env.ADMIN_EMAILS = saved.admin;
  process.env.MFA_REQUIRED = saved.required ?? 'off';
});

const login = (app: TestApp, who: Account, password = GOOD_PASSWORD) =>
  app.http.post('/api/auth/login').send({ email: who.email, password });
const mfa = (app: TestApp, who: Account) => ({
  get: () => app.http.get('/api/me/mfa').set(who.auth),
  post: (path: string, body: unknown = pw) =>
    app.http
      .post(`/api/me/mfa/${path}`)
      .set(who.auth)
      .send(body as object),
  del: (path: string, body: unknown = pw) =>
    app.http
      .delete(`/api/me/mfa${path ? `/${path}` : ''}`)
      .set(who.auth)
      .send(body as object),
});

/** The administrator of the instance (its address is listed in ADMIN_EMAILS): a fresh account each time, as the address is unique. */
async function adminOf(app: TestApp): Promise<Account> {
  await app.prisma.user.deleteMany({ where: { email: ADMIN_EMAIL } });
  return signup(app, true, ADMIN_EMAIL);
}

/** Adds an authenticator app to the account; returns its secret and the recovery codes. */
async function enrollTotp(
  app: TestApp,
  who: Account,
): Promise<{ secret: Buffer; codes: string[] }> {
  const setup = await mfa(app, who).post('totp/setup');
  expect(setup.status).toBe(200);
  const secret = base32Decode(setup.body.secret)!;
  const done = await mfa(app, who).post('totp/confirm', {
    ...pw,
    code: totpAt(secret, Date.now()),
  });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return { secret, codes: done.body.codes };
}

/** Lets the same account use a code again within the minute (a code works once per 30 s step). */
const forgetStep = (app: TestApp, userId: string) =>
  app.prisma.mfaFactor.updateMany({ where: { userId, kind: 'totp' }, data: { lastStep: null } });

async function challengeOf(
  app: TestApp,
  who: Account,
): Promise<{ challenge: string; methods: string[] }> {
  const res = await login(app, who);
  expect(res.status).toBe(401);
  expect(res.body.code).toBe('mfa_required');
  return res.body;
}

describe('an authenticator app', () => {
  it('turns on only after a first code, and the password is asked for every change', async () => {
    const a = await signup(t);
    expect((await mfa(t, a).post('totp/setup', WRONG)).status).toBe(401);
    expect((await mfa(t, a).get()).body).toMatchObject({
      enabled: false,
      strong: false,
      totp: false,
      recoveryCodesLeft: 0,
    });

    const setup = await mfa(t, a).post('totp/setup');
    expect(setup.body.uri).toMatch(/^otpauth:\/\/totp\//);
    // started, not on: signing in still needs nothing more
    expect((await login(t, a)).status).toBe(200);
    const secret = base32Decode(setup.body.secret)!;
    expect((await mfa(t, a).post('totp/confirm', { ...pw, code: '000000' })).status).toBe(401);
    expect(
      (await mfa(t, a).post('totp/confirm', { ...WRONG, code: totpAt(secret, Date.now()) })).status,
    ).toBe(401);

    const done = await mfa(t, a).post('totp/confirm', { ...pw, code: totpAt(secret, Date.now()) });
    expect(done.status).toBe(200);
    expect(done.body.codes).toHaveLength(10);
    for (const c of done.body.codes) expect(c).toMatch(/^[a-z0-9]{4}-[a-z0-9]{4}$/);
    expect((await mfa(t, a).get()).body).toMatchObject({
      enabled: true,
      strong: true,
      totp: true,
      recoveryCodesLeft: 10,
    });
    expect(t.mail.last('security', a.email)?.token).toBe('factor_added');

    // the secret is stored encrypted, with the id of the key that sealed it
    const row = await t.prisma.mfaFactor.findFirstOrThrow({
      where: { userId: a.id, kind: 'totp' },
    });
    expect(row.secretEnc).not.toContain(setup.body.secret);
    expect(row.keyId).toMatch(/^[0-9a-f]{8}$/);
    // and the recovery codes only as hashes
    const stored = await t.prisma.recoveryCode.findMany({ where: { userId: a.id } });
    expect(stored.map((r) => r.codeHash)).not.toContain(done.body.codes[0]);
    expect(stored[0]!.codeHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('signing in asks for the code after a right password only, and a code works once', async () => {
    const a = await signup(t);
    const { secret } = await enrollTotp(t, a);
    await forgetStep(t, a.id);

    // a wrong password never hints that a second step exists
    const wrong = await login(t, a, 'not the password');
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBeUndefined();
    expect(wrong.body.challenge).toBeUndefined();
    const unknown = await t.http
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: 'not the password' });
    expect({ ...wrong.body }).toEqual({ ...unknown.body });

    const { challenge, methods } = await challengeOf(t, a);
    expect(methods).toEqual(['totp', 'recovery']);
    const code = totpAt(secret, Date.now());
    expect(
      (
        await t.http
          .post('/api/auth/mfa/verify')
          .send({ challenge, method: 'totp', code: '000000' })
      ).status,
    ).toBe(401);
    const ok = await t.http.post('/api/auth/mfa/verify').send({ challenge, method: 'totp', code });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.user.mfaStrong).toBe(true);
    expect(claims(ok.body.accessToken).amr).toEqual(['pwd', 'totp']);
    // the challenge is used up
    expect(
      (await t.http.post('/api/auth/mfa/verify').send({ challenge, method: 'totp', code })).status,
    ).toBe(401);
    // the same code cannot be played again on a fresh challenge
    const second = await challengeOf(t, a);
    const replay = await t.http
      .post('/api/auth/mfa/verify')
      .send({ challenge: second.challenge, method: 'totp', code });
    expect(replay.status).toBe(401);
    expect(replay.body.message).toBe('mfa_invalid');
  });

  it('an unknown, a used and a made-up challenge answer exactly alike', async () => {
    const a = await signup(t);
    const { secret } = await enrollTotp(t, a);
    await forgetStep(t, a.id);
    const { challenge } = await challengeOf(t, a);
    await t.http
      .post('/api/auth/mfa/verify')
      .send({ challenge, method: 'totp', code: totpAt(secret, Date.now()) });
    const answers = [];
    for (const c of [
      challenge,
      'z'.repeat(43),
      uuid().replace(/-/g, '') + uuid().replace(/-/g, ''),
    ]) {
      const r = await t.http
        .post('/api/auth/mfa/verify')
        .send({ challenge: c, method: 'totp', code: '123456' });
      answers.push({ status: r.status, body: r.body });
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[1]).toEqual(answers[2]);
    expect(answers[0]!.status).toBe(401);
  });

  it('keeps how the person signed in through every refresh', async () => {
    const a = await signup(t);
    const { secret } = await enrollTotp(t, a);
    await forgetStep(t, a.id);
    const agent = t.agent();
    const first = await agent
      .post('/api/auth/login')
      .send({ email: a.email, password: GOOD_PASSWORD });
    await forgetStep(t, a.id);
    const ok = await agent
      .post('/api/auth/mfa/verify')
      .send({ challenge: first.body.challenge, method: 'totp', code: totpAt(secret, Date.now()) });
    expect(ok.status).toBe(200);
    for (let i = 0; i < 2; i++) {
      const refreshed = await agent.post('/api/auth/refresh').set('X-Requested-With', 'os_planner');
      expect(refreshed.status).toBe(200);
      expect(claims(refreshed.body.accessToken).amr).toEqual(['pwd', 'totp']);
    }
  });

  it('five wrong answers end a challenge, and ten wrong ones lock the second step for a while', async () => {
    const a = await signup(t);
    const { secret } = await enrollTotp(t, a);
    await forgetStep(t, a.id);
    const first = await challengeOf(t, a);
    for (let i = 0; i < MFA_LIMITS.attemptsPerChallenge; i++)
      expect(
        (
          await t.http
            .post('/api/auth/mfa/verify')
            .send({ challenge: first.challenge, method: 'totp', code: '111111' })
        ).status,
      ).toBe(401);
    // out of tries: even the right code is refused now
    const right = await t.http
      .post('/api/auth/mfa/verify')
      .send({ challenge: first.challenge, method: 'totp', code: totpAt(secret, Date.now()) });
    expect(right.status).toBe(401);

    const second = await challengeOf(t, a);
    for (let i = 0; i < MFA_LIMITS.attemptsPerChallenge; i++)
      await t.http
        .post('/api/auth/mfa/verify')
        .send({ challenge: second.challenge, method: 'totp', code: '111111' });
    const user = await t.prisma.user.findUniqueOrThrow({ where: { id: a.id } });
    expect(user.mfaLockedUntil).not.toBeNull();
    expect(t.mail.last('security', a.email)?.token).toBe('locked');
    // locked: not even a right password gets a new challenge
    const locked = await login(t, a);
    expect(locked.status).toBe(401);
    expect(locked.body.message).toBe('mfa_locked');
    // later it works again
    await t.prisma.user.update({
      where: { id: a.id },
      data: { mfaLockedUntil: new Date(Date.now() - 1000) },
    });
    const again = await challengeOf(t, a);
    await forgetStep(t, a.id);
    expect(
      (
        await t.http
          .post('/api/auth/mfa/verify')
          .send({ challenge: again.challenge, method: 'totp', code: totpAt(secret, Date.now()) })
      ).status,
    ).toBe(200);
  });

  it('ending the other sessions on every change, and only with the password', async () => {
    const a = await signup(t);
    const other = await login(t, a);
    expect(other.status).toBe(200);
    const sid = claims(a.token).sid;
    await enrollTotp(t, a);
    const live = await t.prisma.refreshToken.findMany({ where: { userId: a.id, revokedAt: null } });
    expect(live.map((r) => r.familyId)).toEqual([sid]); // the login that made the change stays; the other ended
    // removing it asks for the password too
    expect((await mfa(t, a).del('totp', WRONG)).status).toBe(401);
    expect((await mfa(t, a).get()).body.totp).toBe(true);
    expect((await mfa(t, a).del('totp')).status).toBe(204);
    expect((await mfa(t, a).get()).body).toMatchObject({
      enabled: false,
      strong: false,
      recoveryCodesLeft: 0,
    });
    expect(t.mail.last('security', a.email)?.token).toBe('factor_removed');
    expect((await login(t, a)).status).toBe(200);
  });
});

describe('recovery codes', () => {
  it('each works once, and a new set voids the old one', async () => {
    const a = await signup(t);
    const { codes } = await enrollTotp(t, a);
    const first = await challengeOf(t, a);
    const used = await t.http
      .post('/api/auth/mfa/verify')
      .send({ challenge: first.challenge, method: 'recovery', code: codes[0]!.toUpperCase() });
    expect(used.status, JSON.stringify(used.body)).toBe(200);
    expect(claims(used.body.accessToken).amr).toEqual(['pwd', 'recovery']);
    expect(used.body.user.mfaStrong).toBe(true);
    expect(t.mail.last('security', a.email)?.token).toBe('recovery_used');
    expect((await mfa(t, a).get()).body.recoveryCodesLeft).toBe(9);

    const second = await challengeOf(t, a);
    expect(
      (
        await t.http
          .post('/api/auth/mfa/verify')
          .send({ challenge: second.challenge, method: 'recovery', code: codes[0] })
      ).status,
    ).toBe(401);

    const fresh = await mfa(t, a).post('recovery/regenerate');
    expect(fresh.body.codes).toHaveLength(10);
    const third = await challengeOf(t, a);
    expect(
      (
        await t.http
          .post('/api/auth/mfa/verify')
          .send({ challenge: third.challenge, method: 'recovery', code: codes[1] })
      ).status,
    ).toBe(401);
    const good = await challengeOf(t, a);
    expect(
      (
        await t.http
          .post('/api/auth/mfa/verify')
          .send({ challenge: good.challenge, method: 'recovery', code: fresh.body.codes[0] })
      ).status,
    ).toBe(200);
  });
});

describe('the code by email', () => {
  it('needs a verified address, is sent on request, expires, and can be asked again after a minute', async () => {
    const unverified = await signup(t, false);
    expect((await mfa(t, unverified).post('email')).status).toBe(409);

    const a = await signup(t);
    const on = await mfa(t, a).post('email');
    expect(on.status).toBe(200);
    expect(on.body.codes).toHaveLength(10);
    expect((await mfa(t, a).get()).body).toMatchObject({
      enabled: true,
      strong: false,
      email: true,
    });

    const { challenge, methods } = await challengeOf(t, a);
    expect(methods).toEqual(['email', 'recovery']);
    // nothing was sent until it is asked for
    expect(t.mail.sent.filter((m) => m.kind === 'mfa_code' && m.to === a.email)).toHaveLength(0);
    expect((await t.http.post('/api/auth/mfa/email').send({ challenge })).status).toBe(204);
    const mail = t.mail.last('mfa_code', a.email)!;
    expect(mail.token).toMatch(/^\d{6}$/);
    const row = await t.prisma.mfaChallenge.findFirstOrThrow({
      where: { userId: a.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(row.emailCodeHash).toMatch(/^[0-9a-f]{64}$/); // only the hash is kept
    expect(row.emailCodeHash).not.toContain(mail.token);
    // asking again at once is refused
    const again = await t.http.post('/api/auth/mfa/email').send({ challenge });
    expect(again.status).toBe(429);

    expect(
      (
        await t.http
          .post('/api/auth/mfa/verify')
          .send({ challenge, method: 'email', code: mail.token === '000000' ? '000001' : '000000' })
      ).status,
    ).toBe(401);
    const ok = await t.http
      .post('/api/auth/mfa/verify')
      .send({ challenge, method: 'email', code: ` ${mail.token} ` });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(claims(ok.body.accessToken).amr).toEqual(['pwd', 'email']);
    expect(ok.body.user).toMatchObject({ mfaEnabled: true, mfaStrong: false });

    // an old code (older than ten minutes) is refused
    const late = await challengeOf(t, a);
    await t.http.post('/api/auth/mfa/email').send({ challenge: late.challenge });
    const lateMail = t.mail.last('mfa_code', a.email)!;
    await t.prisma.mfaChallenge.updateMany({
      where: { userId: a.id, usedAt: null },
      data: { emailSentAt: new Date(Date.now() - 11 * 60_000) },
    });
    expect(
      (
        await t.http
          .post('/api/auth/mfa/verify')
          .send({ challenge: late.challenge, method: 'email', code: lateMail.token })
      ).status,
    ).toBe(401);
    // after the cooldown a new one can be sent
    expect(
      (await t.http.post('/api/auth/mfa/email').send({ challenge: late.challenge })).status,
    ).toBe(204);
  });

  it('is not offered to somebody who has not turned it on', async () => {
    const a = await signup(t);
    await enrollTotp(t, a);
    const { challenge } = await challengeOf(t, a);
    const res = await t.http.post('/api/auth/mfa/email').send({ challenge });
    expect(res.status).toBe(401);
    expect(t.mail.sent.filter((m) => m.kind === 'mfa_code' && m.to === a.email)).toHaveLength(0);
  });
});

describe('passkeys', () => {
  async function addPasskey(who: Account, key: VirtualAuthenticator, name = 'Laptop') {
    const options = await mfa(t, who).post('passkeys/options');
    expect(options.status, JSON.stringify(options.body)).toBe(200);
    expect(options.body.options.authenticatorSelection).toMatchObject({
      residentKey: 'required',
      userVerification: 'required',
    });
    return mfa(t, who).post('passkeys', {
      ...pw,
      challenge: options.body.challenge,
      name,
      credential: key.register(options.body.options),
    });
  }

  it('registers, is listed, and signs in as the second step', async () => {
    const a = await signup(t);
    const key = new VirtualAuthenticator();
    expect((await mfa(t, a).post('passkeys/options', WRONG)).status).toBe(401);
    const added = await addPasskey(a, key);
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body.codes).toHaveLength(10);
    const status = (await mfa(t, a).get()).body;
    expect(status).toMatchObject({ enabled: true, strong: true, totp: false });
    expect(status.passkeys).toHaveLength(1);
    expect(status.passkeys[0]).toMatchObject({ name: 'Laptop', lastUsedAt: null });

    const { challenge, methods } = await challengeOf(t, a);
    expect(methods).toEqual(['passkey', 'recovery']);
    const options = await t.http.post('/api/auth/mfa/passkey/options').send({ challenge });
    expect(options.status).toBe(200);
    expect(options.body.userVerification).toBe('required');
    expect(options.body.allowCredentials.map((c: { id: string }) => c.id)).toEqual([key.id]);
    const ok = await t.http
      .post('/api/auth/mfa/verify')
      .send({ challenge, method: 'passkey', credential: key.assert(options.body) });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(claims(ok.body.accessToken).amr).toEqual(['pwd', 'passkey']);
    expect((await mfa(t, a).get()).body.passkeys[0].lastUsedAt).not.toBeNull();
  });

  it('refuses a registration that is not what was asked for', async () => {
    const a = await signup(t);
    const b = await signup(t);
    const key = new VirtualAuthenticator();
    const options = await mfa(t, a).post('passkeys/options');
    const body = { ...pw, name: 'K', credential: key.register(options.body.options) };
    // somebody else's signed challenge, a garbled one, and an authenticator that did not check the person
    const others = await mfa(t, b).post('passkeys/options');
    expect(
      (await mfa(t, a).post('passkeys', { ...body, challenge: others.body.challenge })).status,
    ).toBe(400);
    expect((await mfa(t, a).post('passkeys', { ...body, challenge: 'x'.repeat(60) })).status).toBe(
      400,
    );
    const unverified = await mfa(t, a).post('passkeys', {
      ...body,
      challenge: options.body.challenge,
      credential: key.register(options.body.options, { userVerified: false }),
    });
    expect(unverified.status).toBe(400);
    const wrongOrigin = await mfa(t, a).post('passkeys', {
      ...body,
      challenge: options.body.challenge,
      credential: key.register(options.body.options, { origin: 'https://evil.example' }),
    });
    expect(wrongOrigin.status).toBe(400);
    expect((await mfa(t, a).get()).body.passkeys).toHaveLength(0);
    // and the real thing still works with the same options
    expect(
      (await mfa(t, a).post('passkeys', { ...body, challenge: options.body.challenge })).status,
    ).toBe(200);
    // the same key cannot be added to a second account
    const again = await mfa(t, b).post('passkeys/options');
    expect(
      (
        await mfa(t, b).post('passkeys', {
          ...pw,
          name: 'K',
          challenge: again.body.challenge,
          credential: key.register(again.body.options),
        })
      ).status,
    ).toBe(409);
  });

  it('signs in with nothing else, and a replayed or cloned key is refused', async () => {
    const a = await signup(t);
    const key = new VirtualAuthenticator();
    expect((await addPasskey(a, key)).status).toBe(200);

    const start = await t.http.post('/api/auth/passkey/options').send({});
    expect(start.status).toBe(200);
    expect(start.body.options.allowCredentials ?? []).toEqual([]); // discoverable: no account is named
    const assertion = key.assert(start.body.options); // counter 1
    const ok = await t.http
      .post('/api/auth/passkey/login')
      .send({ challenge: start.body.challenge, credential: assertion });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.user.email).toBe(a.email);
    expect(claims(ok.body.accessToken).amr).toEqual(['passkey']); // both factors in one: strong
    expect(ok.body.user.mfaStrong).toBe(true);

    // the same answer again (same challenge, same counter)
    const replay = await t.http
      .post('/api/auth/passkey/login')
      .send({ challenge: start.body.challenge, credential: assertion });
    expect(replay.status).toBe(401);
    // a copy of the key that went back in its counter
    const next = await t.http.post('/api/auth/passkey/options').send({});
    const cloned = await t.http
      .post('/api/auth/passkey/login')
      .send({
        challenge: next.body.challenge,
        credential: key.assert(next.body.options, { counter: 1 }),
      });
    expect(cloned.status).toBe(401);
    // a challenge made for something else, and one that is forged
    const forged = await t.http
      .post('/api/auth/passkey/login')
      .send({ challenge: 'e'.repeat(80), credential: key.assert(next.body.options) });
    expect(forged.status).toBe(401);
    const noCheck = await t.http.post('/api/auth/passkey/options').send({});
    const unverified = await t.http
      .post('/api/auth/passkey/login')
      .send({
        challenge: noCheck.body.challenge,
        credential: key.assert(noCheck.body.options, { userVerified: false, counter: 50 }),
      });
    expect(unverified.status).toBe(401);
    // a key nobody registered
    const stranger = new VirtualAuthenticator();
    const lost = await t.http.post('/api/auth/passkey/options').send({});
    expect(
      (
        await t.http
          .post('/api/auth/passkey/login')
          .send({ challenge: lost.body.challenge, credential: stranger.assert(lost.body.options) })
      ).status,
    ).toBe(401);
    // a registration challenge is not a sign-in challenge
    const reg = await mfa(t, a).post('passkeys/options');
    expect(
      (
        await t.http
          .post('/api/auth/passkey/login')
          .send({
            challenge: reg.body.challenge,
            credential: key.assert(reg.body.options, { counter: 60 }),
          })
      ).status,
    ).toBe(401);
  });

  it('keeps ten at most, and renames and removes only its own', async () => {
    const a = await signup(t);
    const b = await signup(t);
    const keys = Array.from({ length: MFA_LIMITS.maxPasskeys }, () => new VirtualAuthenticator());
    for (const [i, k] of keys.entries())
      expect((await addPasskey(a, k, `Key ${i}`)).status).toBe(200);
    const over = await mfa(t, a).post('passkeys/options');
    expect(over.status).toBe(409);

    const list = (await mfa(t, a).get()).body.passkeys as { id: string }[];
    const id = list[0]!.id;
    // somebody else's passkey: 404 (after the password, which is asked first)
    expect(
      (
        await t.http
          .patch(`/api/me/mfa/passkeys/${id}`)
          .set(b.auth)
          .send({ ...pw, name: 'mine now' })
      ).status,
    ).toBe(404);
    expect((await t.http.delete(`/api/me/mfa/passkeys/${id}`).set(b.auth).send(pw)).status).toBe(
      404,
    );
    expect(
      (
        await t.http
          .patch(`/api/me/mfa/passkeys/${id}`)
          .set(a.auth)
          .send({ ...WRONG, name: 'x' })
      ).status,
    ).toBe(401);
    expect(
      (
        await t.http
          .patch(`/api/me/mfa/passkeys/${id}`)
          .set(a.auth)
          .send({ ...pw, name: 'Renamed' })
      ).status,
    ).toBe(204);
    expect(
      ((await mfa(t, a).get()).body.passkeys as { id: string; name: string }[]).find(
        (p) => p.id === id,
      )!.name,
    ).toBe('Renamed');
    expect((await t.http.delete(`/api/me/mfa/passkeys/${id}`).set(a.auth).send(pw)).status).toBe(
      204,
    );
    expect((await mfa(t, a).get()).body.passkeys).toHaveLength(MFA_LIMITS.maxPasskeys - 1);
  });
});

describe('turning it all off, and an administrator resetting it', () => {
  it('removes every factor with the password and ends the other sessions', async () => {
    const a = await signup(t);
    await enrollTotp(t, a);
    await mfa(t, a).post('email');
    expect((await mfa(t, a).del('', WRONG)).status).toBe(401);
    expect((await mfa(t, a).del('')).status).toBe(204);
    expect((await mfa(t, a).get()).body).toMatchObject({
      enabled: false,
      strong: false,
      totp: false,
      email: false,
      recoveryCodesLeft: 0,
    });
    expect((await login(t, a)).status).toBe(200);
    expect(await t.prisma.mfaFactor.count({ where: { userId: a.id } })).toBe(0);
  });

  it('an administrator removes the factors of somebody who lost them, ends every session, and the person is told', async () => {
    const admin = await adminOf(t);
    const a = await signup(t);
    await enrollTotp(t, a);
    await mfa(t, a).post('email');
    const reset = await t.http.post(`/api/admin/users/${a.id}/mfa/reset`).set(admin.auth).send({});
    expect(reset.status).toBe(204);
    expect(await t.prisma.mfaFactor.count({ where: { userId: a.id } })).toBe(0);
    expect(await t.prisma.recoveryCode.count({ where: { userId: a.id } })).toBe(0);
    expect(await t.prisma.refreshToken.count({ where: { userId: a.id, revokedAt: null } })).toBe(0);
    expect(t.mail.last('security', a.email)?.token).toBe('reset_by_admin');
    expect((await login(t, a)).status).toBe(200); // only the password now
    // not for everybody
    expect(
      (await t.http.post(`/api/admin/users/${a.id}/mfa/reset`).set(a.auth).send({})).status,
    ).toBe(404);
    expect(
      (await t.http.post(`/api/admin/users/${uuid()}/mfa/reset`).set(admin.auth).send({})).status,
    ).toBe(404);
    const list = await t.http.get('/api/admin/users').set(admin.auth);
    expect(list.body.items.find((u: { id: string }) => u.id === a.id).mfa).toBe(false);
  });
});

describe('the settings of the server', () => {
  const base = () => ({ ...process.env, NODE_ENV: 'test' }) as NodeJS.ProcessEnv;

  it('say what is possible in /api/features', async () => {
    const res = await t.http.get('/api/features');
    expect(res.body.mfa).toEqual({ totp: true, passkey: true, required: 'off' });
  });

  it('refuse a key that is short, equal to a signing secret, or an old key without a new one', () => {
    const env = base();
    expect(() => parseEnv({ ...env, MFA_ENCRYPTION_KEY: 'short' })).toThrow(/MFA_ENCRYPTION_KEY/);
    expect(() => parseEnv({ ...env, MFA_ENCRYPTION_KEY: env.JWT_ACCESS_SECRET })).toThrow(
      /MFA_ENCRYPTION_KEY/,
    );
    expect(() =>
      parseEnv({ ...env, MFA_ENCRYPTION_KEY: undefined, MFA_ENCRYPTION_KEY_OLD: 'o'.repeat(40) }),
    ).toThrow(/MFA_ENCRYPTION_KEY_OLD/);
    expect(() =>
      parseEnv({ ...env, WEBAUTHN_RP_ID: 'example.org', APP_URL: 'https://app.example.com' }),
    ).toThrow(/WEBAUTHN_RP_ID/);
    expect(
      parseEnv({ ...env, WEBAUTHN_RP_ID: 'example.com', APP_URL: 'https://app.example.com' })
        .WEBAUTHN_RP_ID,
    ).toBe('example.com');
    expect(() => parseEnv({ ...env, WEBAUTHN_ORIGINS: 'http://evil.example.com' })).toThrow(
      /WEBAUTHN_ORIGINS/,
    );
  });

  it('open what the previous key sealed, and stop opening what a lost key sealed', () => {
    const env = base();
    const make = (key: string | undefined, old?: string) =>
      new MfaCrypto({
        ...parseEnv(env),
        MFA_ENCRYPTION_KEY: key,
        MFA_ENCRYPTION_KEY_OLD: old,
      } as never);
    const oldKey = 'old-key-0123456789abcdef0123456789abcdef';
    const newKey = 'new-key-0123456789abcdef0123456789abcdef';
    const sealed = make(oldKey).seal(Buffer.from('secret bytes'));
    expect(make(newKey, oldKey).open(sealed)?.toString()).toBe('secret bytes');
    expect(make(newKey, oldKey).isStale(sealed.keyId)).toBe(true);
    expect(make(newKey).open(sealed)).toBeNull(); // the old key was dropped
    expect(
      make(oldKey).open({
        ...sealed,
        enc: sealed.enc.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')),
      }),
    ).toBeNull(); // altered
    expect(make(undefined).available).toBe(false);
  });
});

describe('MFA_REQUIRED=admins', () => {
  let app: TestApp;
  beforeAll(async () => {
    app = await boot('admins');
  });
  afterAll(async () => {
    await app.close();
    process.env.MFA_REQUIRED = 'off';
  });

  it('needs an authenticator app or a passkey for the administrator area and the metrics, and nothing for anybody else', async () => {
    const admin = await adminOf(app);
    const other = await signup(app);
    expect((await app.http.get('/api/me').set(other.auth)).status).toBe(200);
    expect((await app.http.get('/api/teams').set(other.auth)).status).toBe(200);
    // not an administrator: still 404, whatever the second step
    expect((await app.http.get('/api/admin/users').set(other.auth)).status).toBe(404);

    const denied = await app.http.get('/api/admin/users').set(admin.auth);
    expect(denied.status).toBe(403);
    expect(denied.body.message).toBe('mfa_required_admin');
    expect((await app.http.get('/api/metrics').set(admin.auth)).status).toBe(403);
    expect((await app.http.get('/api/me').set(admin.auth)).status).toBe(200);

    // the email code is not strong enough
    await mfa(app, admin).post('email');
    const viaEmail = await challengeOf(app, admin);
    await app.http.post('/api/auth/mfa/email').send({ challenge: viaEmail.challenge });
    const emailed = await app.http
      .post('/api/auth/mfa/verify')
      .send({
        challenge: viaEmail.challenge,
        method: 'email',
        code: app.mail.last('mfa_code', admin.email)!.token,
      });
    expect(emailed.status).toBe(200);
    expect(
      (
        await app.http
          .get('/api/admin/users')
          .set({ Authorization: `Bearer ${emailed.body.accessToken}` })
      ).status,
    ).toBe(403);

    // an authenticator app is
    const { secret } = await enrollTotp(app, admin);
    await forgetStep(app, admin.id);
    const { challenge } = await challengeOf(app, admin);
    const ok = await app.http
      .post('/api/auth/mfa/verify')
      .send({ challenge, method: 'totp', code: totpAt(secret, Date.now()) });
    const auth = { Authorization: `Bearer ${ok.body.accessToken}` };
    expect((await app.http.get('/api/admin/users').set(auth)).status).toBe(200);
    expect((await app.http.get('/api/metrics').set(auth)).status).toBe(200);
  });
});

describe('MFA_REQUIRED=all', () => {
  let app: TestApp;
  beforeAll(async () => {
    app = await boot('all');
  });
  afterAll(async () => {
    await app.close();
    process.env.MFA_REQUIRED = 'off';
  });

  it('lets a person without a second factor reach only what gets them one', async () => {
    const a = await signup(app);
    const blocked = await app.http.get('/api/teams').set(a.auth);
    expect(blocked.status).toBe(403);
    expect(blocked.body.message).toBe('mfa_enrollment_required');
    expect((await app.http.get('/api/me/sessions').set(a.auth)).status).toBe(403);
    expect((await app.http.post('/api/auth/media-token').set(a.auth)).status).toBe(403);
    expect(
      (
        await app.http
          .post('/api/me/password')
          .set(a.auth)
          .send({ currentPassword: 'x', newPassword: 'y' })
      ).status,
    ).toBe(403);
    // what gets them one
    expect((await app.http.get('/api/me').set(a.auth)).status).toBe(200);
    expect((await app.http.get('/api/me/mfa').set(a.auth)).status).toBe(200);
    expect((await app.http.get('/api/features')).status).toBe(200);
    expect(
      (await app.http.post('/api/auth/logout').set('X-Requested-With', 'os_planner')).status,
    ).toBe(204);

    // the live connection refuses too
    const url = await listen(app);
    expect(await refused(url, a)).toBe('unauthorized');
    closeSockets();

    await enrollTotp(app, a);
    expect((await app.http.get('/api/teams').set(a.auth)).status).toBe(200);
    expect((await app.http.post('/api/auth/media-token').set(a.auth)).status).toBe(200);
    expect((await connect(url, a)).connected).toBe(true);
    closeSockets();
  });
});

describe('a team that requires two-step sign-in', () => {
  async function makeTeam(): Promise<{
    owner: Account;
    boss: Account;
    plain: Account;
    teamId: string;
    roleId: string;
  }> {
    const admin = await adminOf(t);
    const owner = await signup(t);
    const boss = await signup(t);
    const plain = await signup(t);
    const res = await t.http
      .post('/api/admin/teams')
      .set(admin.auth)
      .send({ name: 'Strict', ownerEmail: owner.email });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const teamId = res.body.id as string;
    // the owner is attached when they sign in with a verified address
    await t.http.post('/api/auth/login').send({ email: owner.email, password: GOOD_PASSWORD });
    for (const u of [boss, plain])
      await t.prisma.teamMember.create({ data: { teamId, userId: u.id } });
    const role = await t.http
      .post(`/api/teams/${teamId}/roles`)
      .set(owner.auth)
      .send({
        name: 'Boss',
        permissions: permissionsToString(
          Permission.MANAGE_ROLES | Permission.MANAGE_CHANNELS | Permission.VIEW_CHANNEL,
        ),
      });
    expect(role.status, JSON.stringify(role.body)).toBe(201);
    await t.http
      .put(`/api/teams/${teamId}/members/${boss.id}/roles/${role.body.id}`)
      .set(owner.auth)
      .send({});
    return { owner, boss, plain, teamId, roleId: role.body.id };
  }

  const me = async (who: Account, teamId: string) =>
    (await t.http.get(`/api/teams/${teamId}/me`).set(who.auth)).body as {
      permissions: string;
      mfaRequired: boolean;
      mfaRestricted: boolean;
    };
  const has = (perms: string, p: bigint) => (BigInt(perms) & p) === p;

  it('takes the elevated rights from a member without a strong factor until they have one, and never from the owner', async () => {
    const { owner, boss, plain, teamId } = await makeTeam();
    expect(has((await me(boss, teamId)).permissions, Permission.MANAGE_ROLES)).toBe(true);

    // only an owner with a strong factor of their own can switch it on
    expect(
      (await t.http.patch(`/api/teams/${teamId}`).set(owner.auth).send({ mfaRequired: true }))
        .status,
    ).toBe(409);
    await enrollTotp(t, owner);
    const on = await t.http
      .patch(`/api/teams/${teamId}`)
      .set(owner.auth)
      .send({ mfaRequired: true });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body.mfaRequired).toBe(true);
    // somebody who can manage the team but is not the owner cannot
    expect(
      (await t.http.patch(`/api/teams/${teamId}`).set(boss.auth).send({ mfaRequired: false }))
        .status,
    ).toBe(403);

    const restricted = await me(boss, teamId);
    expect(restricted).toMatchObject({ mfaRequired: true, mfaRestricted: true });
    expect(has(restricted.permissions, Permission.MANAGE_ROLES)).toBe(false);
    expect(has(restricted.permissions, Permission.MANAGE_CHANNELS)).toBe(false);
    expect(has(restricted.permissions, Permission.VIEW_CHANNEL)).toBe(true); // ordinary rights stay
    expect(
      (
        await t.http
          .post(`/api/teams/${teamId}/roles`)
          .set(boss.auth)
          .send({ name: 'Nope', permissions: '0' })
      ).status,
    ).toBe(403);
    expect(await me(plain, teamId)).toMatchObject({ mfaRestricted: true });
    expect(await me(owner, teamId)).toMatchObject({ mfaRequired: true, mfaRestricted: false });
    expect(
      (
        await t.http
          .post(`/api/teams/${teamId}/roles`)
          .set(owner.auth)
          .send({ name: 'Fine', permissions: '0' })
      ).status,
    ).toBe(201);

    // a strong factor lifts it again; an email code does not
    await mfa(t, boss).post('email');
    expect((await me(boss, teamId)).mfaRestricted).toBe(true);
    await enrollTotp(t, boss);
    const lifted = await me(boss, teamId);
    expect(lifted.mfaRestricted).toBe(false);
    expect(has(lifted.permissions, Permission.MANAGE_ROLES)).toBe(true);
    // and taking the factor away brings the restriction back
    expect((await mfa(t, boss).del('totp')).status).toBe(204);
    expect((await me(boss, teamId)).mfaRestricted).toBe(true);

    // the owner cannot lose the last strong factor while the team requires it, nor hand the team to somebody without one
    expect((await mfa(t, owner).del('totp')).status).toBe(409);
    expect((await mfa(t, owner).del('')).status).toBe(409);
    const transfer = await t.http
      .post(`/api/teams/${teamId}/transfer-ownership`)
      .set(owner.auth)
      .send({ userId: plain.id, password: GOOD_PASSWORD });
    expect(transfer.status).toBe(409);
    expect(transfer.body.message).toBe('mfa_owner_required');
    // switching it off again lets them
    expect(
      (await t.http.patch(`/api/teams/${teamId}`).set(owner.auth).send({ mfaRequired: false }))
        .status,
    ).toBe(200);
    expect((await me(plain, teamId)).mfaRestricted).toBe(false);
  });
});
