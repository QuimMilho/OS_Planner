// End-to-end: two-step sign-in (phase 22). The real app in real Chrome against the real server, with real mail (Mailpit).
// Authenticator codes are computed here from the secret on screen; passkeys are Chrome's virtual authenticator (CDP: WebAuthn.*).
//   npm run e2e          (needs `docker compose up -d mysql mailpit` and a build)
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import {
  launch,
  register,
  sql,
  startStack,
  uniqueEmail,
  verify,
  waitForMail,
  PASSWORD,
} from './harness.mjs';

const T = { timeout: 300_000 };
const E2E_MFA_KEY = 'e2e-mfa-encryption-key-0123456789abcdefghij';
const ADMIN_EMAIL = uniqueEmail('admin');

let stack;
let browser;
let base;

const start = async (env = {}) => {
  stack = await startStack({
    env: {
      ADMIN_EMAILS: ADMIN_EMAIL,
      MFA_ENCRYPTION_KEY: E2E_MFA_KEY,
      MFA_REQUIRED: 'off',
      ...env,
    },
  });
  base = stack.baseUrl;
};

/** RFC 6238 (SHA-1, 30 s, 6 digits) from a base32 secret, written out here on purpose: the test does not share the server's code. */
function totp(secretBase32, offsetSteps = 0) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secretBase32.replace(/[=\s]/g, '').toUpperCase())
    bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + offsetSteps));
  const mac = createHmac('sha1', key).update(counter).digest();
  const o = mac[mac.length - 1] & 15;
  const n = ((mac[o] & 0x7f) << 24) | (mac[o + 1] << 16) | (mac[o + 2] << 8) | mac[o + 3];
  return String(n % 1_000_000).padStart(6, '0');
}

async function device({ passkeys = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(20_000);
  const problems = [];
  page.on(
    'console',
    (m) =>
      /Content Security Policy|violates the following/i.test(m.text()) &&
      problems.push(m.text().slice(0, 200)),
  );
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message.slice(0, 200)}`));
  let cdp = null;
  if (passkeys) {
    cdp = await ctx.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
  }
  return { ctx, page, problems, cdp, close: async () => ctx.close() };
}

/** A verified account on its own device. */
async function account(name, wanted, options) {
  const d = await device(options);
  const { email } = await register(d.page, base, { name, ...(wanted ? { email: wanted } : {}) });
  await verify(d.page, email);
  await d.page.goto(`${base}/app`);
  await d.page.waitForSelector('app-rail');
  return { ...d, email, name };
}

/** Calls the API as the signed-in person (from inside their page, so the session cookie applies). */
async function api(page, method, path, body) {
  return page.evaluate(
    async ([m, p, b]) => {
      const refresh = await fetch('/api/auth/refresh', {
        method: 'POST',
        headers: { 'X-Requested-With': 'os_planner' },
      });
      const { accessToken } = await refresh.json();
      const res = await fetch(p, {
        method: m,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...(b ? { 'Content-Type': 'application/json' } : {}),
        },
        body: b ? JSON.stringify(b) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    [method, path, body],
  );
}

const card = (page) => page.locator('app-security-card');

async function openSecurity(page) {
  await page.goto(`${base}/app/settings`);
  await card(page).waitFor();
  await page.waitForSelector('[data-mfa-state]');
}

/** Types the password the card asks for, then clicks the action. */
async function confirmWith(page, action, password = PASSWORD) {
  await page.fill('[data-mfa-password]', password);
  await page.click(action);
}

/** Adds an authenticator app on the Settings page; returns its secret and the recovery codes. */
async function enrollTotp(page) {
  await openSecurity(page);
  await confirmWith(page, '[data-mfa-totp-start]');
  const secret = (await page.locator('[data-mfa-secret]').textContent()).trim();
  await page.fill('[data-mfa-totp-code]', totp(secret));
  await page.fill('[data-mfa-password]', PASSWORD);
  await page.click('[data-mfa-totp-confirm]');
  await page.waitForSelector('[data-mfa-codes]');
  const codes = await page.locator('[data-mfa-codes] code').allTextContents();
  assert.equal(codes.length, 10);
  assert.match(codes[0], /^[a-z0-9]{4}-[a-z0-9]{4}$/);
  await page.click('[data-mfa-codes-done]');
  return { secret, codes };
}

/** On a fresh device: the password step of the sign-in. Returns once the second step (or the app) shows. */
async function signIn(d, email, password = PASSWORD) {
  await d.page.goto(`${base}/login`);
  await d.page.fill('input[name=email]', email);
  await d.page.fill('input[name=password]', password);
  await d.page.click('button[type=submit]');
}

before(async () => {
  browser = await launch();
});
after(async () => {
  await browser?.close();
  await stack?.stop();
});

describe('two-step sign-in', () => {
  before(() => start());

  test(
    'an authenticator app: set up in Settings, asked for at sign-in, a code works once, a recovery code works once',
    T,
    async () => {
      const a = await account('Tina Totp');
      const { secret, codes } = await enrollTotp(a.page);
      assert.match(
        await a.page.locator('[data-mfa-state]').textContent(),
        /Two-step sign-in is on/,
      );
      assert.match(await a.page.locator('[data-mfa-codes-left]').textContent(), /10/);

      // a new device: the password alone is not enough
      const b = await device();
      await signIn(b, a.email);
      await b.page.waitForSelector('[data-mfa-code]');
      assert.ok(!b.page.url().includes('/app'), 'the app did not open after the password');
      // a wrong code
      await b.page.fill('[data-mfa-code]', '000000');
      await b.page.click('[data-mfa-verify]');
      await b.page.waitForSelector('[data-mfa-error]');
      // the right one (the next step: the one used to confirm is spent)
      await b.page.fill('[data-mfa-code]', totp(secret, 1));
      await b.page.click('[data-mfa-verify]');
      await b.page.waitForURL('**/app');
      await b.page.waitForSelector('app-shell');
      await b.close();

      // the same code again is refused
      const c = await device();
      await signIn(c, a.email);
      await c.page.waitForSelector('[data-mfa-code]');
      await c.page.fill('[data-mfa-code]', totp(secret, 1));
      await c.page.click('[data-mfa-verify]');
      await c.page.waitForSelector('[data-mfa-error]');
      // a recovery code instead
      await c.page.click('[data-mfa-use="recovery"]');
      await c.page.fill('[data-mfa-code]', codes[0]);
      await c.page.click('[data-mfa-verify]');
      await c.page.waitForURL('**/app');
      await c.close();
      const mail = await waitForMail(a.email, 'recovery code was used');
      assert.match(mail, /recovery codes/i);

      // and not twice
      const d = await device();
      await signIn(d, a.email);
      await d.page.click('[data-mfa-use="recovery"]');
      await d.page.fill('[data-mfa-code]', codes[0]);
      await d.page.click('[data-mfa-verify]');
      await d.page.waitForSelector('[data-mfa-error]');
      assert.ok(!d.page.url().includes('/app'));
      await d.close();

      // turning it off needs the password and ends nothing for the caller
      await openSecurity(a.page);
      await a.page.fill('[data-mfa-password]', PASSWORD);
      await a.page.click('[data-mfa-off]');
      await a.page.waitForFunction(() =>
        /is off/.test(document.querySelector('[data-mfa-state]')?.textContent ?? ''),
      );
      assert.deepEqual([...a.problems, ...d.problems], []);
      await a.close();
    },
  );

  test('the email code: asked for, mailed, typed', T, async () => {
    const a = await account('Emil Email');
    await openSecurity(a.page);
    await confirmWith(a.page, '[data-mfa-email-on]');
    await a.page.waitForSelector('[data-mfa-codes]');
    await a.page.click('[data-mfa-codes-done]');
    assert.match(await a.page.locator('[data-mfa-state]').textContent(), /email code only/);

    const b = await device();
    const since = Date.now() - 1000;
    await signIn(b, a.email);
    await b.page.waitForSelector('[data-mfa-send]');
    await b.page.click('[data-mfa-send]');
    const mail = await waitForMail(a.email, 'sign-in code', { since });
    const code = /\b(\d{6})\b/.exec(mail)?.[1];
    assert.ok(code, `a six-digit code in: ${mail}`);
    await b.page.fill('[data-mfa-code]', code);
    await b.page.click('[data-mfa-verify]');
    await b.page.waitForURL('**/app');
    await b.page.waitForSelector('app-shell');
    await b.close();
    await a.close();
  });

  test(
    'a passkey: added in Settings, a second step, and a sign-in with nothing else',
    T,
    async () => {
      const a = await account('Pia Passkey', undefined, { passkeys: true });
      await openSecurity(a.page);
      await a.page.fill('[data-mfa-passkey-name]', 'Virtual key');
      await a.page.fill('[data-mfa-password]', PASSWORD);
      await a.page.click('[data-mfa-passkey-add]');
      await a.page.waitForSelector('[data-mfa-codes]');
      await a.page.click('[data-mfa-codes-done]');
      await a.page.locator('[data-mfa-passkey]').filter({ hasText: 'Virtual key' }).waitFor();

      // a device with the same authenticator type: copy the credential over by signing in on the same context's browser profile
      // (the virtual authenticator belongs to its context), so sign out of the tab by clearing the cookies and reloading
      await a.ctx.clearCookies();
      await a.page.goto(`${base}/login`);

      // as the second step after the password
      await a.page.fill('input[name=email]', a.email);
      await a.page.fill('input[name=password]', PASSWORD);
      await a.page.click('button[type=submit]');
      await a.page.waitForSelector('[data-mfa-passkey]');
      await a.page.click('[data-mfa-passkey]');
      await a.page.waitForURL('**/app');
      await a.page.waitForSelector('app-shell');

      // as the only step: no email, no password
      await a.ctx.clearCookies();
      await a.page.goto(`${base}/login`);
      await a.page.waitForSelector('[data-passkey-login]');
      await a.page.click('[data-passkey-login]');
      await a.page.waitForURL('**/app');
      await a.page.waitForSelector('app-shell');
      assert.equal((await api(a.page, 'GET', '/api/me')).body.email, a.email);
      assert.deepEqual(a.problems, []);
      await a.close();
    },
  );

  test(
    'a team that requires two-step sign-in: the banner shows for a member without one, and goes when they have one',
    T,
    async () => {
      const admin = await account('The Admin', ADMIN_EMAIL);
      const owner = await account('Olga Owner');
      const member = await account('Mick Member');
      const team = (
        await api(admin.page, 'POST', '/api/admin/teams', {
          name: 'Strict team',
          ownerEmail: owner.email,
        })
      ).body;
      await admin.close();
      await api(owner.page, 'GET', '/api/teams'); // signing in again claims the team for its owner
      await sql('INSERT INTO `TeamMember` (teamId, userId, joinedAt) VALUES (?, ?, NOW(3))', [
        team.id,
        (await api(member.page, 'GET', '/api/me')).body.id,
      ]);

      // the owner needs a strong step of their own first
      await owner.page.goto(`${base}/app/t/${team.id}/settings?tab=discover`);
      await owner.page.waitForSelector('[data-discover-tab]');
      await owner.page.check('[data-field="mfa-required"]');
      await owner.page.click('[data-action="save-discover"]');
      await owner.page.waitForTimeout(1500);
      assert.equal(
        (await api(owner.page, 'GET', `/api/teams/${team.id}`)).body.mfaRequired,
        false,
        'refused while the owner has no strong step',
      );
      await enrollTotp(owner.page);
      await owner.page.goto(`${base}/app/t/${team.id}/settings?tab=discover`);
      await owner.page.waitForSelector('[data-discover-tab]');
      await owner.page.check('[data-field="mfa-required"]');
      await owner.page.click('[data-action="save-discover"]');
      for (
        let i = 0;
        i < 30 && !(await api(owner.page, 'GET', `/api/teams/${team.id}`)).body.mfaRequired;
        i++
      )
        await owner.page.waitForTimeout(300);
      assert.equal((await api(owner.page, 'GET', `/api/teams/${team.id}`)).body.mfaRequired, true);
      assert.equal(
        await owner.page.locator('[data-mfa-banner]').count(),
        0,
        'the owner is never restricted',
      );

      // the member sees the banner on the team's page
      await member.page.goto(`${base}/app/t/${team.id}`);
      await member.page.waitForSelector('[data-mfa-banner]');
      // and it goes once they have an authenticator app (the page follows without a reload)
      const secretRes = await api(member.page, 'POST', '/api/me/mfa/totp/setup', {
        currentPassword: PASSWORD,
      });
      const base32 = secretRes.body.secret;
      const done = await api(member.page, 'POST', '/api/me/mfa/totp/confirm', {
        currentPassword: PASSWORD,
        code: totp(base32),
      });
      assert.equal(done.status, 200);
      await member.page.waitForSelector('[data-mfa-banner]', { state: 'detached' });
      assert.deepEqual([...owner.problems, ...member.problems], []);
      await owner.close();
      await member.close();
    },
  );
});

describe('MFA_REQUIRED=all', () => {
  before(async () => {
    await stack?.stop();
    await start({ MFA_REQUIRED: 'all' });
  });

  test(
    'a person without a second step is taken to the set-up screen and reaches nothing else until it exists',
    T,
    async () => {
      const d = await device();
      await d.page.goto(`${base}/register`);
      await d.page.fill('input[name=name]', 'Ela Enrol');
      await d.page.fill('input[name=email]', uniqueEmail());
      await d.page.fill('input[name=password]', PASSWORD);
      await d.page.click('button[type=submit]');
      // registering lands on /app, which the server then refuses: the interceptor sends the person to /enroll
      await d.page.waitForURL('**/enroll');
      await d.page.waitForSelector('[data-enroll]');
      assert.equal(await d.page.locator('[data-enroll-continue]').isDisabled(), true);

      await d.page.fill('[data-mfa-password]', PASSWORD);
      await d.page.click('[data-mfa-totp-start]');
      const secret = (await d.page.locator('[data-mfa-secret]').textContent()).trim();
      await d.page.fill('[data-mfa-totp-code]', totp(secret));
      await d.page.fill('[data-mfa-password]', PASSWORD);
      await d.page.click('[data-mfa-totp-confirm]');
      await d.page.waitForSelector('[data-mfa-codes]');
      await d.page.click('[data-mfa-codes-done]');
      await d.page.waitForFunction(
        () => !document.querySelector('[data-enroll-continue]')?.disabled,
      );
      await d.page.click('[data-enroll-continue]');
      await d.page.waitForURL('**/app');
      await d.page.waitForSelector('app-shell');
      assert.deepEqual(d.problems, []);
      await d.close();
    },
  );
});
