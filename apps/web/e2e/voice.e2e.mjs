// End-to-end: voice and video channels. The real app in real Chrome (with fake microphone and camera) against the real server and a real
// LiveKit media server in a docker container.
//   npm run e2e          (needs `docker compose up -d mysql mailpit`, a build, and docker with the livekit/livekit-server image)
// Without docker or the image the voice tests are skipped (and say so); the "voice is off" test needs neither.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright-core';
import { register, sql, startStack, uniqueEmail, verify } from './harness.mjs';

const T = { timeout: 300_000 };
const ADMIN_EMAIL = uniqueEmail('voiceadmin');
const KEY = 'APIe2ekey';
const SECRET = 'e2e-livekit-secret-0123456789-abcdefghij';
const NAME = 'os-planner-e2e-livekit';
const STACK_PORT = 3100;
const BIT = {
  CONNECT: 1n << 33n,
  SPEAK: 1n << 34n,
  VIDEO: 1n << 35n,
  SCREEN_SHARE: 1n << 36n,
  MUTE_MEMBERS: 1n << 37n,
  MOVE_MEMBERS: 1n << 38n,
};
const EVERYONE_VOICE = BIT.CONNECT | BIT.SPEAK | BIT.VIDEO | BIT.SCREEN_SHARE;

function dockerReady() {
  try {
    execFileSync('docker', ['image', 'inspect', 'livekit/livekit-server'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const SKIP = process.env.E2E_BASE_URL
  ? 'E2E_BASE_URL is set (the media server cannot be started)'
  : process.env.E2E_NO_VOICE
    ? 'E2E_NO_VOICE is set'
    : dockerReady()
      ? false
      : 'docker or the livekit/livekit-server image is not available';

function startLiveKit() {
  try {
    execFileSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
  } catch {
    /* none running */
  }
  const config = [
    'port: 7880',
    'rtc:',
    '  tcp_port: 7881',
    '  udp_port: 7882',
    '  node_ip: 127.0.0.1',
    '  use_external_ip: false',
    'keys:',
    `  ${KEY}: ${SECRET}`,
    'webhook:',
    `  api_key: ${KEY}`,
    '  urls:',
    `    - http://host.docker.internal:${STACK_PORT}/api/voice/webhook`,
    '',
  ].join('\n');
  // create + start (not `docker run -d`, which has been seen to hang on Docker Desktop for Windows while publishing the UDP port)
  execFileSync(
    'docker',
    [
      'create',
      '--name',
      NAME,
      '-p',
      '7880:7880',
      '-p',
      '7881:7881',
      '-p',
      '7882:7882/udp',
      '--add-host',
      'host.docker.internal:host-gateway',
      '-e',
      `LIVEKIT_CONFIG=${config}`,
      'livekit/livekit-server',
    ],
    { stdio: 'ignore', timeout: 60_000 },
  );
  execFileSync('docker', ['start', NAME], { stdio: 'ignore', timeout: 60_000 });
}
function stopLiveKit() {
  try {
    execFileSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
  } catch {
    /* already gone */
  }
}
async function waitForLiveKit() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch('http://localhost:7880', { signal: AbortSignal.timeout(2000) })).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('the media server did not start');
}

let stack;
let browser;
let base;
let adminOnce;

const FLAGS = [
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
  '--auto-select-desktop-capture-source=Entire screen',
  '--autoplay-policy=no-user-gesture-required',
];

async function open() {
  return chromium.launch({ channel: 'chrome', headless: true, args: FLAGS });
}

async function device({ blockWorkers = false } = {}) {
  const ctx = await browser.newContext({
    // a service worker fetches by itself, out of reach of page.route(): tests that block files turn it off
    ...(blockWorkers ? { serviceWorkers: 'block' } : {}),
    viewport: { width: 1280, height: 1000 },
    permissions: ['microphone', 'camera'],
  });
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
  return { ctx, page, problems, close: async () => ctx.close() };
}

async function account(name, wanted, options) {
  const d = await device(options);
  const { email } = await register(d.page, base, { name, ...(wanted ? { email: wanted } : {}) });
  await verify(d.page, email);
  await d.page.goto(`${base}/app`);
  await d.page.waitForSelector('app-rail');
  const id = (await sql('SELECT id FROM `User` WHERE email = ?', [email]))[0].id;
  return { ...d, email, id, name };
}
const getAdmin = () => (adminOnce ??= account('The Admin', ADMIN_EMAIL));

async function createTeam(admin, name, owner) {
  await admin.page.goto(`${base}/app/admin`);
  await admin.page.waitForSelector('[data-admin-teams]');
  await admin.page.fill('input[name=teamName]', name);
  await admin.page.fill('input[name=teamOwner]', owner.email);
  await admin.page.click('[data-create-team]');
  await admin.page.locator(`[data-team-row="${name}"]`).waitFor();
  return (await sql('SELECT id FROM `Team` WHERE name = ?', [name]))[0].id;
}
const joinTeam = (teamId, who) =>
  sql('INSERT INTO `TeamMember` (teamId, userId, joinedAt) VALUES (?, ?, NOW(3))', [
    teamId,
    who.id,
  ]);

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
    [method, path, body ?? null],
  );
}

async function answerPrompt(page, text) {
  const box = page.locator('mat-dialog-container input');
  await box.waitFor();
  await box.fill(text);
  await box.press('Enter');
  await page.waitForSelector('mat-dialog-container', { state: 'detached' });
}

/** The owner makes a voice channel through the sidebar menu; returns its id (read from the address). */
async function newVoiceChannel(owner, teamId, name) {
  await owner.page.goto(`${base}/app/t/${teamId}`);
  await owner.page.waitForSelector('[data-channel-list]');
  await owner.page.click('[data-action=new-channel-menu]');
  await owner.page.click('[data-action=new-voice-channel]');
  await answerPrompt(owner.page, name);
  await owner.page.waitForURL(/\/app\/v\/[0-9a-f-]{36}$/);
  await owner.page.waitForSelector('[data-voice-page]');
  return owner.page.url().split('/').pop();
}

const tile = (page, who) => page.locator(`[data-voice-tile][data-user="${who.id}"]`).first();

/** Goes to the channel and joins its call. */
async function joinCall(who, channelId) {
  await who.page.goto(`${base}/app/v/${channelId}`);
  await who.page.waitForSelector('[data-voice-join]').catch(async (e) => {
    const text = await who.page.locator('body').innerText().catch(() => '?');
    throw new Error(`${e.message}\nthe page said:\n${text.slice(0, 600)}`);
  });
  await who.page.click('[data-voice-join]');
  await who.page.locator('[data-voice-stage]').waitFor();
  await who.page.locator('[data-voice-bar], [data-voice-stage]').first().waitFor();
}

/** A team where everyone may talk: an owner, three members. */
async function setup(name, extraMembers = 3, ownerOptions) {
  const admin = await getAdmin();
  const owner = await account('Olga Owner', undefined, ownerOptions);
  const members = [];
  for (let i = 0; i < extraMembers; i++)
    members.push(await account(['Ben', 'Cleo', 'Dan'][i] ?? `M${i}`));
  const teamId = await createTeam(admin, name, owner);
  for (const m of members) await joinTeam(teamId, m);
  await sql('UPDATE `Role` SET permissions = permissions | ? WHERE teamId = ? AND isEveryone = 1', [
    EVERYONE_VOICE.toString(),
    teamId,
  ]);
  return { owner, members, teamId };
}

before(async () => {
  if (!SKIP) startLiveKit();
  stack = await startStack({
    port: STACK_PORT,
    // with no media server running, the address still answers nothing: the screens that need only the server's own list still work
    env: {
      ADMIN_EMAILS: ADMIN_EMAIL,
      LIVEKIT_URL: 'ws://localhost:7880',
      LIVEKIT_API_KEY: KEY,
      LIVEKIT_API_SECRET: SECRET,
      VOICE_CHECK_SECONDS: '5',
    },
  });
  base = stack.baseUrl;
  browser = await open();
  if (!SKIP) await waitForLiveKit();
});
after(async () => {
  await (await adminOnce)?.close();
  await browser?.close();
  await stack?.stop();
  stopLiveKit();
});

describe('voice', { skip: SKIP }, () => {
  test(
    'two people join one voice channel and see each other and who is speaking; mute works; somebody who is not connected sees who is in it',
    T,
    async () => {
      const { owner, members, teamId } = await setup('Voice Team One');
      const [ben, cleo] = members;
      const channelId = await newVoiceChannel(owner, teamId, 'Lounge');

      await joinCall(owner, channelId);
      await joinCall(ben, channelId);
      await tile(owner.page, ben).waitFor();
      await tile(ben.page, owner).waitFor();
      await owner.page
        .locator('[data-voice-bar][data-state=connected]')
        .first()
        .waitFor()
        .catch(() => undefined);
      // the fake microphone makes a beep now and then: the other side sees the speaking ring
      await ben.page
        .locator(`[data-voice-tile][data-user="${owner.id}"][data-speaking=true]`)
        .first()
        .waitFor({ timeout: 30_000 });

      // muting: the other page sees the microphone go off
      assert.equal(await tile(ben.page, owner).getAttribute('data-mic'), 'true');
      await owner.page.click('[data-voice-mute]');
      await ben.page
        .locator(`[data-voice-tile][data-user="${owner.id}"][data-mic=false]`)
        .first()
        .waitFor();
      await owner.page.click('[data-voice-mute]');
      await ben.page
        .locator(`[data-voice-tile][data-user="${owner.id}"][data-mic=true]`)
        .first()
        .waitFor();

      // Cleo is not connected: the sidebar still shows who is in the channel, and follows them leaving
      await cleo.page.goto(`${base}/app/t/${teamId}`);
      await cleo.page.waitForSelector('[data-channel-list]');
      await cleo.page.locator('[data-voice-participant]').nth(1).waitFor();
      assert.equal(await cleo.page.locator('[data-voice-participant]').count(), 2);
      await ben.page.click('[data-voice-leave]');
      await cleo.page.waitForFunction(
        () => document.querySelectorAll('[data-voice-participant]').length === 1,
      );
      await owner.page.click('[data-voice-leave]');
      await cleo.page.waitForFunction(
        () => document.querySelectorAll('[data-voice-participant]').length === 0,
      );

      // the team's other people never saw a policy error on the way
      for (const d of [owner, ben, cleo]) assert.deepEqual(d.problems, []);
      for (const d of [owner, ...members]) await d.close();
    },
  );

  test(
    'somebody without SPEAK joins muted and cannot unmute; a moderator server-mutes someone, who sees the reason; moving a person works',
    T,
    async () => {
      const { owner, members, teamId } = await setup('Voice Team Two');
      const [ben, cleo, dan] = members;
      const lounge = await newVoiceChannel(owner, teamId, 'Lounge');
      const quiet = await newVoiceChannel(owner, teamId, 'Quiet');
      await sql(
        "INSERT INTO `Overwrite` (id, targetKind, targetId, subjectKind, subjectId, allow, deny) VALUES (UUID(), 'channel', ?, 'member', ?, 0, ?)",
        [lounge, dan.id, BIT.SPEAK.toString()],
      );

      await joinCall(owner, lounge);
      await joinCall(ben, lounge);
      await joinCall(dan, lounge);
      await joinCall(cleo, lounge);

      // Dan may listen, not speak
      await dan.page.locator('[data-voice-listen-only]').waitFor();
      assert.equal(await dan.page.locator('[data-voice-mute]').first().isDisabled(), true);
      await tile(ben.page, dan).waitFor();
      assert.equal(await tile(ben.page, dan).getAttribute('data-mic'), 'false');
      assert.equal(await tile(dan.page, ben).getAttribute('data-mic'), 'true'); // and hears: Ben's tile shows a live microphone

      // The owner mutes Ben from the tile menu: Ben is told, cannot unmute, and the others see the badge
      await tile(owner.page, ben).hover();
      await tile(owner.page, ben).locator('[data-voice-moderate]').click();
      await owner.page.locator('.mat-mdc-menu-panel [data-voice-action=mute]').click();
      await ben.page.locator('[data-voice-modmuted]').waitFor();
      assert.equal(await ben.page.locator('[data-voice-mute]').first().isDisabled(), true);
      await tile(cleo.page, ben).locator('[data-voice-modbadge]').waitFor();
      // ...and the owner lets Ben speak again
      await tile(owner.page, ben).hover();
      await tile(owner.page, ben).locator('[data-voice-moderate]').click();
      await owner.page.locator('.mat-mdc-menu-panel [data-voice-action=unmute]').click();
      await ben.page.locator('[data-voice-modmuted]').waitFor({ state: 'detached' });
      await ben.page.waitForFunction(() => !document.querySelector('[data-voice-mute]')?.disabled);

      // Moving Cleo to #Quiet: her page follows and she is in the other channel's list
      await tile(owner.page, cleo).hover();
      await tile(owner.page, cleo).locator('[data-voice-moderate]').click();
      await owner.page
        .locator('.mat-mdc-menu-panel [data-voice-action=move][data-to="Quiet"]')
        .click();
      await cleo.page.waitForURL(new RegExp(`/app/v/${quiet}$`));
      await cleo.page.locator('[data-voice-stage]').waitFor();
      await tile(cleo.page, cleo).waitFor();
      await tile(owner.page, cleo).waitFor({ state: 'detached' });

      // Disconnecting Dan ends his call
      await tile(owner.page, dan).hover();
      await tile(owner.page, dan).locator('[data-voice-moderate]').click();
      await owner.page.locator('.mat-mdc-menu-panel [data-voice-action=disconnect]').click();
      await dan.page.locator('[data-voice-join]').waitFor();
      const left = await sql('SELECT COUNT(*) AS n FROM `VoiceParticipant` WHERE userId = ?', [
        dan.id,
      ]);
      assert.equal(Number(left[0].n), 0);
      const audit = await sql(
        "SELECT action FROM `AuditLog` WHERE teamId = ? AND action LIKE 'voice.%' ORDER BY id",
        [teamId],
      );
      assert.deepEqual(
        audit.map((a) => a.action),
        ['voice.mute', 'voice.unmute', 'voice.move', 'voice.disconnect'],
      );
      for (const d of [owner, ...members]) await d.close();
    },
  );

  test('a shared screen shows up for the other person, and leaving ends it', T, async () => {
    const { owner, members, teamId } = await setup('Voice Team Three', 1);
    const [ben] = members;
    const channelId = await newVoiceChannel(owner, teamId, 'Lounge');
    await joinCall(owner, channelId);
    await joinCall(ben, channelId);
    await tile(ben.page, owner).waitFor();

    await owner.page.click('[data-voice-share]');
    await owner.page
      .locator('[data-voice-bar][data-state=connected], [data-voice-stage]')
      .first()
      .waitFor();
    await ben.page
      .locator('[data-voice-focus] video[data-voice-video=screen]')
      .waitFor({ timeout: 30_000 });
    assert.equal(await tile(ben.page, owner).getAttribute('data-screen'), 'true');
    // the person sharing is always told it is on
    await owner.page.locator('[data-voice-share][aria-pressed=true]').first().waitFor();

    await owner.page.click('[data-voice-leave]');
    await ben.page.locator('[data-voice-focus]').waitFor({ state: 'detached' });
    assert.equal(await ben.page.locator(`[data-voice-tile][data-user="${owner.id}"]`).count(), 0);
    for (const d of [owner, ...members]) await d.close();
  });

  test('removing CONNECT disconnects the person within seconds', T, async () => {
    const { owner, members, teamId } = await setup('Voice Team Four', 1);
    const [ben] = members;
    const channelId = await newVoiceChannel(owner, teamId, 'Lounge');
    await joinCall(owner, channelId);
    await joinCall(ben, channelId);
    await tile(owner.page, ben).waitFor();
    const res = await api(owner.page, 'PUT', '/api/overwrites', {
      targetKind: 'channel',
      targetId: channelId,
      subjectKind: 'member',
      subjectId: ben.id,
      allow: '0',
      deny: BIT.CONNECT.toString(),
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await ben.page
      .locator('[data-voice-join], [data-voice-no-permission]')
      .first()
      .waitFor({ timeout: 10_000 });
    await tile(owner.page, ben).waitFor({ state: 'detached', timeout: 10_000 });
    for (const d of [owner, ...members]) await d.close();
  });
});

// Phase 20: the sounds of a call. The page announces every sound it is asked to play with a window event (played or not), which is the log
// here: no audio is captured.
const SOUND_PAUSE = 1500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Starts the log of sounds (and of the media server's sockets, so a test can break the connection) in every page this device opens. */
const watchSounds = (page) =>
  page.addInitScript(() => {
    window.__sounds = [];
    window.addEventListener('os-planner:sound', (e) =>
      window.__sounds.push(e.detail.id + (e.detail.preview ? '*' : '')),
    );
    window.__sockets = [];
    const Native = window.WebSocket;
    window.WebSocket = new Proxy(Native, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget);
        if (String(args[0]).includes('/rtc')) window.__sockets.push(ws);
        return ws;
      },
    });
  });
const heard = (page) => page.evaluate(() => window.__sounds.slice());
/** Waits until the sounds this page was asked to play are exactly these. */
async function soundsAre(page, want, what = '', timeout = 20_000) {
  try {
    await page.waitForFunction(
      (w) => JSON.stringify(window.__sounds) === JSON.stringify(w),
      want,
      { timeout },
    );
  } catch {
    assert.deepEqual(await heard(page), want, what);
    throw new Error('the sounds differ: ' + what);
  }
  // ...and nothing more comes
  await sleep(SOUND_PAUSE);
  assert.deepEqual(await heard(page), want, what);
}
/** A range slider is set the way a hand does it: the value, then the events the page listens to. */
const setRange = (page, selector, value) =>
  page.locator(selector).evaluate((el, v) => {
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
async function openSettings(who) {
  await who.page.goto(base + '/app/settings');
  await who.page.locator('#voice [data-voice-sounds]').waitFor();
}

describe('voice sounds', { skip: SKIP }, () => {
  test(
    'joining, sharing and leaving make the sounds, for the person who did it and for the others',
    T,
    async () => {
      const { owner, members, teamId } = await setup('Voice Team Sounds', 1);
      const [ben] = members;
      await watchSounds(owner.page);
      await watchSounds(ben.page);
      const channelId = await newVoiceChannel(owner, teamId, 'Lounge');

      await joinCall(owner, channelId);
      await soundsAre(owner.page, ['self_join']);
      await joinCall(ben, channelId);
      await tile(owner.page, ben).waitFor();
      await soundsAre(ben.page, ['self_join'], 'those already there are not announced');
      await soundsAre(owner.page, ['self_join', 'other_join']);

      await ben.page.click('[data-voice-share]');
      await owner.page.locator('[data-voice-focus] video[data-voice-video=screen]').waitFor({ timeout: 30_000 });
      await ben.page.click('[data-voice-share]');
      await ben.page.locator('[data-voice-share][aria-pressed=false]').first().waitFor();
      await soundsAre(owner.page, ['self_join', 'other_join', 'stream_start', 'stream_stop']);
      await soundsAre(ben.page, ['self_join', 'self_stream_start', 'self_stream_stop']);

      await ben.page.click('[data-voice-leave]');
      await soundsAre(owner.page, ['self_join', 'other_join', 'stream_start', 'stream_stop', 'other_leave']);
      await soundsAre(ben.page, ['self_join', 'self_stream_start', 'self_stream_stop', 'self_leave']);
      await owner.page.click('[data-voice-leave]');
      await soundsAre(owner.page, [
        'self_join',
        'other_join',
        'stream_start',
        'stream_stop',
        'other_leave',
        'self_leave',
      ]);
      for (const d of [owner, ben]) assert.deepEqual(d.problems, []);
      for (const d of [owner, ben]) await d.close();
    },
  );

  test(
    'a dropped connection says so and that it is back, with no second "you joined"; a moderator acting on you has its own sound; a move plays one join',
    T,
    async () => {
      const { owner, members, teamId } = await setup('Voice Team Sounds Two', 2);
      const [ben, cleo] = members;
      for (const d of [owner, ben, cleo]) await watchSounds(d.page);
      const lounge = await newVoiceChannel(owner, teamId, 'Lounge');
      const quiet = await newVoiceChannel(owner, teamId, 'Quiet');
      await joinCall(owner, lounge);
      await joinCall(ben, lounge);
      await joinCall(cleo, lounge);
      await soundsAre(ben.page, ['self_join', 'other_join']); // Ben was there first, so he hears Cleo arrive
      await ben.page.evaluate(() => (window.__sounds.length = 0));

      // the connection to the media server breaks and comes back: two sounds, and no second "you joined"
      // (LiveKit resumes a signalling socket that closes on a healthy network without saying anything, so the media server itself restarts)
      execFileSync('docker', ['restart', '-t', '1', NAME], { stdio: 'ignore', timeout: 60_000 });
      await ben.page.waitForFunction(() => window.__sounds.includes('reconnected'), null, { timeout: 90_000 });
      for (const d of [owner, cleo]) await tile(d.page, ben).waitFor({ timeout: 60_000 });
      // the whole room went away, so Ben also hears the others leave and come back: what matters is his own connection, once each, and no "you joined"
      await sleep(SOUND_PAUSE);
      const own = (await heard(ben.page)).filter((s) => ['self_join', 'disconnected', 'reconnected'].includes(s));
      assert.deepEqual(own, ['disconnected', 'reconnected'], 'a connection that drops');
      await ben.page.evaluate(() => (window.__sounds.length = 0));

      // a moderator mutes and un-mutes Ben
      await tile(owner.page, ben).hover();
      await tile(owner.page, ben).locator('[data-voice-moderate]').click();
      await owner.page.locator('.mat-mdc-menu-panel [data-voice-action=mute]').click();
      await ben.page.locator('[data-voice-modmuted]').waitFor();
      await tile(owner.page, ben).hover();
      await tile(owner.page, ben).locator('[data-voice-moderate]').click();
      await owner.page.locator('.mat-mdc-menu-panel [data-voice-action=unmute]').click();
      await ben.page.locator('[data-voice-modmuted]').waitFor({ state: 'detached' });
      await soundsAre(ben.page, ['moderated', 'moderated']);

      // Cleo is moved to the other channel: the notice and one "you joined", no "you left"
      await cleo.page.evaluate(() => (window.__sounds.length = 0));
      await tile(owner.page, cleo).hover();
      await tile(owner.page, cleo).locator('[data-voice-moderate]').click();
      await owner.page.locator('.mat-mdc-menu-panel [data-voice-action=move][data-to="Quiet"]').click();
      await cleo.page.waitForURL(new RegExp('/app/v/' + quiet + '$'));
      await tile(cleo.page, cleo).waitFor();
      await soundsAre(cleo.page, ['moderated', 'self_join'], 'a move');
      for (const d of [owner, ben, cleo]) await d.close();
    },
  );

  test(
    'a switched-off group, the volume at 0 and being deafened keep sounds from being requested; the preview button plays',
    T,
    async () => {
      const { owner, members, teamId } = await setup('Voice Team Sounds Three', 1);
      const [ben] = members;
      await watchSounds(owner.page);
      await watchSounds(ben.page);
      const channelId = await newVoiceChannel(owner, teamId, 'Lounge');

      // the settings have the block, all on at first; a group is switched off and the choice is remembered
      await openSettings(owner);
      const people = owner.page.locator('#voice [data-field=sound-people]');
      assert.equal(await people.isChecked(), true);
      assert.equal(await owner.page.locator('#voice [data-field=sound-volume]').inputValue(), '70');
      await owner.page.locator('#voice [data-field=sound-stream]').uncheck();
      await owner.page.reload();
      await owner.page.locator('#voice [data-voice-sounds]').waitFor();
      assert.equal(await owner.page.locator('#voice [data-field=sound-stream]').isChecked(), false);
      // ...the preview plays even for a group that is off, and says so
      await owner.page.locator('#voice [data-action=sound-preview-stream]').click();
      await soundsAre(owner.page, ['stream_start*']);

      await joinCall(owner, channelId);
      await joinCall(ben, channelId);
      await tile(owner.page, ben).waitFor();
      await ben.page.click('[data-voice-share]');
      await owner.page.locator('[data-voice-focus] video[data-voice-video=screen]').waitFor({ timeout: 30_000 });
      await ben.page.click('[data-voice-share]');
      await ben.page.locator('[data-voice-share][aria-pressed=false]').first().waitFor();
      await soundsAre(owner.page, ['self_join', 'other_join'], 'screen sharing is off');
      await owner.page.click('[data-voice-leave]');
      await ben.page.click('[data-voice-leave]');

      // volume 0: nothing is requested at all
      await openSettings(owner);
      await owner.page.locator('#voice [data-field=sound-stream]').check();
      await setRange(owner.page, '#voice [data-field=sound-volume]', 0);
      assert.equal(
        await owner.page.locator('#voice [data-action=sound-preview-people]').isDisabled(),
        true,
      );
      await joinCall(owner, channelId);
      await joinCall(ben, channelId);
      await tile(owner.page, ben).waitFor();
      await owner.page.click('[data-voice-mute]');
      await ben.page.click('[data-voice-leave]');
      await soundsAre(owner.page, [], 'volume 0');
      await owner.page.click('[data-voice-leave]');

      // deafened: other people's coming and going stays silent, your own undeafen is heard
      await openSettings(owner);
      await setRange(owner.page, '#voice [data-field=sound-volume]', 70);
      await joinCall(owner, channelId);
      await soundsAre(owner.page, ['self_join']);
      await owner.page.click('[data-voice-deafen]');
      await soundsAre(owner.page, ['self_join', 'deafen']);
      await joinCall(ben, channelId);
      await tile(owner.page, ben).waitFor();
      await ben.page.click('[data-voice-leave]');
      await tile(owner.page, ben).waitFor({ state: 'detached' });
      await soundsAre(owner.page, ['self_join', 'deafen'], 'deafened: others are silent');
      await owner.page.click('[data-voice-deafen]');
      await soundsAre(owner.page, ['self_join', 'deafen', 'undeafen']);
      for (const d of [owner, ben]) assert.deepEqual(d.problems, []);
      for (const d of [owner, ben]) await d.close();
    },
  );
});

/** A webhook as the media server sends it (a signed JWT over the exact body). */
async function webhook(event) {
  const body = JSON.stringify({
    id: `EV_${Math.random().toString(36).slice(2)}`,
    createdAt: Math.floor(Date.now() / 1000),
    ...event,
  });
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const claims = b64({
    iss: KEY,
    exp: Math.floor(Date.now() / 1000) + 300,
    sha256: createHash('sha256').update(body).digest('base64'),
  });
  const sig = createHmac('sha256', SECRET).update(`${head}.${claims}`).digest('base64url');
  const res = await fetch(`${base}/api/voice/webhook`, {
    method: 'POST',
    headers: {
      Authorization: `${head}.${claims}.${sig}`,
      'Content-Type': 'application/webhook+json',
    },
    body,
  });
  assert.equal(res.status, 200);
}

// These need no media server: they check what the website does around a call (the channel, the list of who is in it, the settings, what is
// refused), with the server's own list of participants fed by signed webhooks.
describe(
  'voice without a reachable media server',
  { skip: SKIP ? false : 'covered by the full voice tests' },
  () => {
    test(
      'voice channels are made and listed, the list of who is in them follows the server, and a failed join says so and leaves nothing behind',
      T,
      async () => {
        const { owner, members, teamId } = await setup('Voice Team Five', 2);
        const [ben, cleo] = members;
        const lounge = await newVoiceChannel(owner, teamId, 'Lounge');
        await owner.page.goto(`${base}/app/t/${teamId}`);
        await owner.page.locator('[data-voice-row][data-channel-row="Lounge"]').waitFor();

        // the settings of a voice channel: limit and quality
        await owner.page.goto(`${base}/app/c/${lounge}/settings`);
        await owner.page.fill('[data-field=user-limit]', '3');
        await owner.page.selectOption('[data-field=quality]', { label: 'High' });
        await owner.page.click('[data-action=save-channel]');
        await owner.page.waitForFunction(
          () => !document.querySelector('[data-action=save-channel]')?.disabled,
        );
        // the button is enabled again before the save has reached the database: look until it has
        let row;
        for (let i = 0; i < 40; i++) {
          row = (await sql('SELECT userLimit, quality FROM `Channel` WHERE id = ?', [lounge]))[0];
          if (row.userLimit === 3 && row.quality === 'high') break;
          await sleep(250);
        }
        assert.deepEqual({ ...row }, { userLimit: 3, quality: 'high' });

        // people the media server reports show in the sidebar of somebody who is not in the call, and leave it again
        await cleo.page.goto(`${base}/app/t/${teamId}`);
        await cleo.page.waitForSelector('[data-channel-list]');
        await webhook({
          event: 'participant_joined',
          room: { name: lounge },
          participant: { sid: 'PA_b', identity: ben.id, joinedAt: Math.floor(Date.now() / 1000) },
        });
        await cleo.page.locator(`[data-voice-participant][data-user="${ben.id}"]`).waitFor();
        await cleo.page.click('[data-voice-row] a.name');
        await cleo.page.locator('[data-voice-people] [data-user]').first().waitFor();
        assert.equal(
          (await cleo.page.textContent('[data-voice-count]')).trim(),
          '1 in the channel',
        );
        await webhook({
          event: 'participant_left',
          room: { name: lounge },
          participant: { sid: 'PA_b', identity: ben.id },
        });
        await cleo.page.waitForFunction(
          () => document.querySelectorAll('[data-voice-participant]').length === 0,
        );

        // a hidden channel is not listed: Cleo may not see it, so she is not told who is in it
        await sql(
          "INSERT INTO `Overwrite` (id, targetKind, targetId, subjectKind, subjectId, allow, deny) VALUES (UUID(), 'channel', ?, 'member', ?, 0, ?)",
          [lounge, cleo.id, (1n << 7n).toString()],
        );
        await cleo.page.reload();
        await cleo.page.waitForSelector('[data-channel-list]');
        assert.equal(await cleo.page.locator('[data-voice-row]').count(), 0);
        await sql('DELETE FROM `Overwrite` WHERE targetId = ?', [lounge]);

        // joining while the media server cannot be reached: an error, no half-open call, no bar
        await ben.page.goto(`${base}/app/v/${lounge}`);
        await ben.page.click('[data-voice-join]');
        await ben.page.locator('.mat-mdc-snack-bar-container').waitFor();
        await ben.page.locator('[data-voice-join]').waitFor();
        assert.equal(await ben.page.locator('[data-voice-bar]').count(), 0);

        // a person who may not connect is told so instead of being offered a button
        await sql(
          'UPDATE `Role` SET permissions = permissions & ~? WHERE teamId = ? AND isEveryone = 1',
          [BIT.CONNECT.toString(), teamId],
        );
        await ben.page.reload();
        await ben.page.locator('[data-voice-no-permission]').waitFor({ timeout: 30_000 });
        assert.equal(await ben.page.locator('[data-voice-join]').count(), 0);

        // Settings has the voice section with the device pickers
        await watchSounds(ben.page);
        await ben.page.goto(`${base}/app/settings`);
        await ben.page.locator('#voice [data-voice-settings] [data-field=voice-mic]').waitFor();
        await ben.page.locator('#voice [data-field=voice-ptt]').check();
        await ben.page.locator('[data-voice-ptt-key]').waitFor();

        // ...and the sounds block: all on at 70 %, a group can be switched off and stays off, the preview plays (and says it is a preview)
        const volume = ben.page.locator('#voice [data-field=sound-volume]');
        await volume.waitFor();
        assert.equal(await volume.inputValue(), '70');
        for (const g of ['people', 'stream', 'self', 'moderation', 'connection'])
          assert.equal(await ben.page.locator('#voice [data-field=sound-' + g + ']').isChecked(), true, g);
        await ben.page.locator('#voice [data-field=sound-stream]').uncheck();
        await setRange(ben.page, '#voice [data-field=sound-volume]', 40);
        await ben.page.reload();
        await ben.page.locator('#voice [data-voice-sounds]').waitFor();
        assert.equal(await ben.page.locator('#voice [data-field=sound-stream]').isChecked(), false);
        assert.equal(await ben.page.locator('#voice [data-field=sound-people]').isChecked(), true);
        assert.equal(await ben.page.locator('#voice [data-field=sound-volume]').inputValue(), '40');
        await ben.page.locator('#voice [data-action=sound-preview-connection]').click();
        await soundsAre(ben.page, ['disconnected*']);
        // a device that stored its voice settings before the sounds existed: everything on, default volume
        await ben.page.evaluate(() =>
          localStorage.setItem('os_planner.voice', JSON.stringify({ micId: '', pushToTalk: true })),
        );
        await ben.page.reload();
        await ben.page.locator('#voice [data-voice-sounds]').waitFor();
        assert.equal(await ben.page.locator('#voice [data-field=sound-volume]').inputValue(), '70');
        assert.equal(await ben.page.locator('#voice [data-field=sound-stream]').isChecked(), true);
        assert.equal(await ben.page.locator('#voice [data-field=voice-ptt]').isChecked(), true);
        for (const d of [owner, ...members]) assert.deepEqual(d.problems, []);
        for (const d of [owner, ...members]) await d.close();
      },
    );
  },
);

// Drag and drop in the channel list: voice channels, text channels and categories. No media server is needed (only the list of who is in a
// channel, fed by a signed webhook), so this runs in every mode of this file.
/** What the sidebar shows: the loose channels, then each category with its channels, in the order drawn. */
const layout = (page) =>
  page.evaluate(() => {
    const names = (rows) => [...rows].map((e) => e.getAttribute('data-channel-row'));
    const list = document.querySelector('[data-channel-list]');
    return {
      loose: names(list.querySelectorAll(':scope > .list [data-channel-row]')),
      cats: [...list.querySelectorAll('[data-category]')].map((c) => ({
        name: c.getAttribute('data-category'),
        channels: names(c.querySelectorAll('[data-channel-row]')),
      })),
    };
  });
async function settle(page, expected, what) {
  let seen;
  for (let i = 0; i < 40; i++) {
    seen = await layout(page);
    try {
      assert.deepEqual(seen, expected);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  assert.deepEqual(seen, expected, what);
}
/**
 * Presses on `from`, carries it to `to` and lets go in its upper or lower half, like a hand would. The CDK decides by the last
 * direction of the pointer, so it arrives from the far side: going up over a row puts the dragged item above it, going down puts it below.
 */
async function drag(page, from, to, where) {
  const a = await from.boundingBox();
  const b = await to.boundingBox();
  assert.ok(a && b, 'both ends of the drag are on screen');
  const above = where === 'above';
  const grabX = a.x + Math.min(20, a.width / 2); // a small handle is pressed in its middle
  await page.mouse.move(grabX, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(grabX, a.y + a.height / 2 + 8, { steps: 4 });
  await page.mouse.move(b.x + 20, b.y + b.height * (above ? 0.9 : 0.1), { steps: 30 });
  await page.mouse.move(b.x + 20, b.y + b.height * (above ? 0.25 : 0.75), { steps: 8 });
  await page.mouse.up();
}
const rowOf = (page, name) => page.locator(`[data-channel-row="${name}"]`);
/** The channels of a space as the database orders them (compared in code: the collation is not the order of the keys). */
async function stored(spaceId) {
  const rows = await sql('SELECT id, name, kind, parentId, position FROM `Channel` WHERE spaceId = ?', [spaceId]);
  const byKey = (a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0);
  const cats = rows.filter((r) => r.kind === 'category').sort(byKey);
  return {
    loose: rows.filter((r) => r.kind !== 'category' && !r.parentId).sort(byKey).map((r) => r.name),
    cats: cats.map((c) => ({
      name: c.name,
      channels: rows
        .filter((r) => r.kind !== 'category' && r.parentId === c.id)
        .sort(byKey)
        .map((r) => r.name),
    })),
  };
}

// ---- camera backgrounds (phase 21) ----

/** A picture made in the page (a gradient, larger than the 1280 px limit), as the bytes of a PNG. */
async function testPicture(page, width = 2400, height = 1800) {
  const base64 = await page.evaluate(
    ([w, h]) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const g = c.getContext('2d');
      const grad = g.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, '#d33');
      grad.addColorStop(1, '#36c');
      g.fillStyle = grad;
      g.fillRect(0, 0, w, h);
      return c.toDataURL('image/png').split(',')[1];
    },
    [width, height],
  );
  return Buffer.from(base64, 'base64');
}

/** What the person's own pictures look like in the device's database: name and pixel size of each. */
const storedPictures = (page, userId) =>
  page.evaluate(
    (id) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open(`os_planner-${id}`);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const all = open.result.transaction('voiceBackgrounds').objectStore('voiceBackgrounds').getAll();
          all.onsuccess = async () => {
            const out = [];
            for (const row of all.result) {
              const bitmap = await createImageBitmap(row.blob);
              out.push({ type: row.blob.type, size: row.blob.size, width: bitmap.width, height: bitmap.height });
            }
            open.result.close();
            resolve(out);
          };
        };
      }),
    userId,
  );

const savedBackground = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('os_planner.voice') ?? '{}').background);

describe('camera background pictures and the browser without support', () => {
  test(
    'own pictures: scaled down, listed, usable, kept after a reload, removed; a 7th picture and a file that is not a picture are refused; the preview follows the choice',
    T,
    async () => {
      const owner = await account('Pia Pictures');
      await owner.page.goto(`${base}/app/settings`);
      await owner.page.waitForSelector('[data-background-block]');
      assert.match(await owner.page.locator('[data-background-privacy]').innerText(), /Nothing is uploaded/i);
      const picture = await testPicture(owner.page);
      const add = (file) => owner.page.locator('[data-background-block] [data-background-add]').setInputFiles(file);

      await add({ name: 'wall.png', mimeType: 'image/png', buffer: picture });
      await owner.page.locator('[data-background-choice^="own-"]').first().waitFor();
      const stored = await storedPictures(owner.page, owner.id);
      assert.equal(stored.length, 1);
      assert.ok(Math.max(stored[0].width, stored[0].height) <= 1280, `scaled to ${stored[0].width}x${stored[0].height}`);
      assert.equal(Math.max(stored[0].width, stored[0].height), 1280);
      assert.ok(stored[0].size < picture.length, 're-encoded smaller than the PNG');
      assert.match(stored[0].type, /^image\/(webp|jpeg)$/);

      // usable: the choice is remembered on this device
      await owner.page.click('[data-background-choice^="own-"]');
      await owner.page.locator('[data-background-choice^="own-"][aria-pressed=true]').waitFor();
      const chosen = await savedBackground(owner.page);
      assert.equal(chosen.kind, 'image');
      assert.match(chosen.image, /^own:/);

      // survives a reload (the list and the choice)
      await owner.page.reload();
      await owner.page.locator('[data-background-choice^="own-"][aria-pressed=true]').waitFor();

      // the preview opens its own camera and follows the choice
      await owner.page.click('[data-action=background-preview]');
      await owner.page.locator('[data-background-block] .stage.on').waitFor({ timeout: 60_000 });
      assert.equal(await owner.page.locator('[data-background-block] .stage').getAttribute('data-background'), 'image');
      await owner.page.click('[data-background-choice="blur-strong"]');
      await owner.page.waitForFunction(() => document.querySelector('[data-background-block] .stage')?.getAttribute('data-background') === 'blur', null, { timeout: 60_000 });
      await owner.page.click('[data-background-choice="none"]');
      await owner.page.waitForFunction(() => document.querySelector('[data-background-block] .stage')?.getAttribute('data-background') === 'none');
      await owner.page.click('[data-action=background-preview]');
      await owner.page.locator('[data-background-block] .stage.on').waitFor({ state: 'detached' });

      // a file that is not a picture
      await add({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
      assert.match(await owner.page.locator('[data-background-message]').innerText(), /picture file/i);
      // a picture the browser cannot read, whatever it says it is
      await add({ name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not really a png') });
      await owner.page.waitForFunction(() => /picture file/i.test(document.querySelector('[data-background-message]')?.textContent ?? ''));
      assert.equal((await storedPictures(owner.page, owner.id)).length, 1);

      // up to six, then a message
      for (let i = 2; i <= 6; i++) await add({ name: `p${i}.png`, mimeType: 'image/png', buffer: await testPicture(owner.page, 300 + i, 200) });
      await owner.page.waitForFunction(() => document.querySelectorAll('[data-background-choice^="own-"]').length === 6);
      await add({ name: 'seventh.png', mimeType: 'image/png', buffer: await testPicture(owner.page, 320, 200) });
      await owner.page.waitForFunction(() => /up to 6/i.test(document.querySelector('[data-background-message]')?.textContent ?? ''));
      assert.equal((await storedPictures(owner.page, owner.id)).length, 6);

      // removing the one in use puts the camera back to no background
      await owner.page.locator('[data-background-remove]').first().click();
      await owner.page.waitForFunction(() => document.querySelectorAll('[data-background-choice^="own-"]').length === 5);
      assert.equal((await savedBackground(owner.page)).kind, 'none');
      // one at a time, waiting for each to go (a second click on a button that is on its way out finds it detached)
      for (let left = await owner.page.locator('[data-background-remove]').count(); left > 0; left--) {
        await owner.page.locator('[data-background-remove]').first().click();
        await owner.page.waitForFunction((n) => document.querySelectorAll('[data-background-remove]').length === n, left - 1);
      }
      assert.equal((await storedPictures(owner.page, owner.id)).length, 0);
      assert.deepEqual(owner.problems, []);
      await owner.close();
    },
  );

  test('a browser that cannot run the segmentation hides the options and says why; the camera menu is absent', T, async () => {
    const owner = await account('Una Unsupported');
    await owner.page.addInitScript(() => {
      delete window.OffscreenCanvas;
    });
    await owner.page.goto(`${base}/app/settings`);
    await owner.page.waitForSelector('[data-background-block]');
    await owner.page.locator('[data-background-unsupported]').waitFor();
    assert.equal(await owner.page.locator('[data-background-choice]').count(), 0);
    assert.equal(await owner.page.locator('[data-action=background-preview]').count(), 0);
    await owner.close();
  });
});

describe('camera backgrounds in a call', { skip: SKIP }, () => {
  test(
    'blur on a running camera, a picture, none again, and blur chosen before the camera starts: the other person keeps getting video, the files come from this site only and only when first needed, no CSP violation',
    T,
    async () => {
      const { owner, members, teamId } = await setup('Background Team', 1);
      const [ben] = members;
      const requests = [];
      owner.page.on('request', (r) => requests.push(r.url()));
      const media = () => requests.filter((u) => u.includes('/mediapipe/'));
      const channelId = await newVoiceChannel(owner, teamId, 'Stage');
      await joinCall(owner, channelId);
      await joinCall(ben, channelId);
      await tile(ben.page, owner).waitFor();

      const mine = () => tile(owner.page, owner);
      const choose = async (choice) => {
        await owner.page.click('main [data-voice-background-menu]');
        await owner.page.click(`main [data-voice-background-panel] [data-background-choice="${choice}"]`);
        await owner.page.locator(`main [data-voice-background-panel] [data-background-choice="${choice}"][aria-pressed=true]`).waitFor();
        await owner.page.keyboard.press('Escape');
      };
      const background = (page, who, value) =>
        page.waitForFunction(
          ([id, v]) => document.querySelector(`[data-voice-tile][data-user="${id}"]`)?.getAttribute('data-background') === v,
          [who.id, value],
          { timeout: 90_000 },
        );
      const receives = async () => {
        const video = ben.page.locator(`[data-voice-tile][data-user="${owner.id}"] video[data-voice-video=camera]`);
        await video.waitFor({ timeout: 30_000 });
        await ben.page.waitForFunction(
          (id) => {
            const v = document.querySelector(`[data-voice-tile][data-user="${id}"] video[data-voice-video=camera]`);
            return !!v && v.videoWidth > 0 && !v.paused;
          },
          owner.id,
          { timeout: 30_000 },
        );
      };

      // a plain camera first: nothing of the segmentation has been fetched yet
      await owner.page.click('main [data-voice-camera]');
      await owner.page.locator('main [data-voice-camera][aria-pressed=true]').waitFor();
      await receives();
      assert.equal(await mine().getAttribute('data-background'), 'none');
      assert.deepEqual(media(), [], 'nothing is fetched before a background is chosen');

      // blur, turned on while the camera runs
      await choose('blur-light');
      await background(owner.page, owner, 'blur');
      assert.ok(media().length > 0, 'the model and runtime were fetched');
      const origin = new URL(base).origin;
      for (const url of media()) assert.equal(new URL(url).origin, origin, `served from this site: ${url}`);
      const foreign = requests.filter((u) => /^https?:/.test(u) && ![origin, 'http://localhost:7880'].includes(new URL(u).origin));
      assert.deepEqual(foreign, [], 'no request leaves for a third party');
      await receives();

      // a picture, and none, without leaving the call
      await choose('preset-office');
      await background(owner.page, owner, 'image');
      await receives();
      await choose('none');
      await background(owner.page, owner, 'none');
      assert.equal(await owner.page.locator('[data-voice-bar]').count() + (await owner.page.locator('[data-voice-stage]').count()) > 0, true, 'still in the call');
      await receives();

      // chosen before the camera starts: the first picture sent already has it
      await choose('blur-strong');
      await owner.page.click('main [data-voice-camera]');
      await owner.page.locator('main [data-voice-camera][aria-pressed=false]').waitFor();
      await owner.page.click('main [data-voice-camera]');
      await background(owner.page, owner, 'blur');
      await receives();

      // the other person sees the plain tile data only (no background claim about someone else)
      assert.equal(await tile(ben.page, owner).getAttribute('data-background'), null);
      for (const d of [owner, ...members]) assert.deepEqual(d.problems, []);
      for (const d of [owner, ...members]) await d.close();
    },
  );

  test('when the model cannot be loaded the camera keeps running without a background and the person is told, once', T, async () => {
    const { owner, members, teamId } = await setup('Background Failure Team', 1, { blockWorkers: true });
    const [ben] = members;
    await owner.page.route('**/mediapipe/**', (route) => route.abort());
    if (process.env.E2E_DEBUG) owner.page.on('console', (m) => console.log('[owner]', m.type(), m.text().slice(0, 300)));
    let tries = 0;
    owner.page.on('request', (r) => r.url().includes('/mediapipe/') && tries++);
    const channelId = await newVoiceChannel(owner, teamId, 'Blocked');
    await joinCall(owner, channelId);
    await joinCall(ben, channelId);
    await tile(ben.page, owner).waitFor();
    await owner.page.click('main [data-voice-background-menu]');
    await owner.page.click('main [data-voice-background-panel] [data-background-choice="blur-light"]');
    await owner.page.keyboard.press('Escape');
    await owner.page.click('main [data-voice-camera]');
    await owner.page.locator('.mat-mdc-snack-bar-container').waitFor({ timeout: 60_000 });
    assert.match(await owner.page.locator('.mat-mdc-snack-bar-container').innerText(), /background could not be used/i);
    // the camera runs, plain
    await owner.page.locator('main [data-voice-camera][aria-pressed=true]').waitFor({ timeout: 30_000 });
    assert.equal(await tile(owner.page, owner).getAttribute('data-background'), 'none');
    await ben.page.locator(`[data-voice-tile][data-user="${owner.id}"] video[data-voice-video=camera]`).waitFor({ timeout: 30_000 });
    // nothing retried in a loop
    const before = tries;
    await owner.page.waitForTimeout(4000);
    assert.equal(tries, before, 'no retries');
    for (const d of [owner, ...members]) await d.close();
  });
});

describe('channel list drag and drop', () => {
  test(
    'voice channels and categories can be dragged, text lands exactly where it is dropped, and only managers can',
    T,
    async () => {
      const { owner, members, teamId } = await setup('Voice Team Order', 1);
      const [ben] = members;
      const spaceId = (await sql('SELECT spaceId FROM `Team` WHERE id = ?', [teamId]))[0].spaceId;
      await owner.page.goto(`${base}/app`);
      const make = async (name, kind = 'text', parentId) => {
        const res = await api(owner.page, 'POST', `/api/spaces/${spaceId}/channels`, {
          name,
          kind,
          ...(parentId ? { parentId } : {}),
        });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        return res.body.id;
      };
      await make('alpha');
      await make('beta');
      const lounge = await make('Lounge', 'voice');
      const catA = await make('Cat A', 'category');
      const catB = await make('Cat B', 'category');
      await make('inA', 'text', catA);
      await make('inB', 'text', catB);

      await owner.page.goto(`${base}/app/t/${teamId}`);
      await owner.page.locator('[data-voice-row][data-channel-row="Lounge"]').waitFor();
      await settle(owner.page, {
        loose: ['alpha', 'beta', 'Lounge'],
        cats: [
          { name: 'Cat A', channels: ['inA'] },
          { name: 'Cat B', channels: ['inB'] },
        ],
      });

      // somebody is in the call: they must move with the channel
      // (really in the call: a made-up webhook person is swept away within seconds when the media server answers)
      await joinCall(ben, lounge);
      await owner.page.locator(`[data-voice-item] [data-voice-participant][data-user="${ben.id}"]`).waitFor();

      // a voice channel above a text channel
      await drag(owner.page, rowOf(owner.page, 'Lounge'), rowOf(owner.page, 'alpha'), 'above');
      await settle(owner.page, {
        loose: ['Lounge', 'alpha', 'beta'],
        cats: [
          { name: 'Cat A', channels: ['inA'] },
          { name: 'Cat B', channels: ['inB'] },
        ],
      });
      await owner.page.locator(`[data-voice-item] [data-voice-participant][data-user="${ben.id}"]`).waitFor();

      // a text channel dropped just below a voice channel lands exactly there
      await drag(owner.page, rowOf(owner.page, 'beta'), rowOf(owner.page, 'alpha'), 'above');
      await settle(owner.page, {
        loose: ['Lounge', 'beta', 'alpha'],
        cats: [
          { name: 'Cat A', channels: ['inA'] },
          { name: 'Cat B', channels: ['inB'] },
        ],
      });

      // the voice channel into a category, people and all
      await drag(owner.page, rowOf(owner.page, 'Lounge'), rowOf(owner.page, 'inA'), 'below');
      const afterVoice = {
        loose: ['beta', 'alpha'],
        cats: [
          { name: 'Cat A', channels: ['inA', 'Lounge'] },
          { name: 'Cat B', channels: ['inB'] },
        ],
      };
      await settle(owner.page, afterVoice);
      await owner.page
        .locator(`[data-category="Cat A"] [data-voice-item] [data-voice-participant][data-user="${ben.id}"]`)
        .waitFor();
      await owner.page.reload();
      await owner.page.locator('[data-voice-row]').waitFor();
      await settle(owner.page, afterVoice, 'the order survives a reload');
      assert.deepEqual(await stored(spaceId), afterVoice);

      // a second device sees it; a member cannot drag anything
      await ben.page.goto(`${base}/app/t/${teamId}`);
      await ben.page.locator('[data-voice-row]').waitFor();
      await settle(ben.page, afterVoice, 'a second device');
      assert.equal(await ben.page.locator('[data-category-handle]').count(), 0);
      await drag(ben.page, rowOf(ben.page, 'beta'), rowOf(ben.page, 'alpha'), 'below');
      await new Promise((r) => setTimeout(r, 1000));
      await settle(ben.page, afterVoice, 'a member cannot drag');
      assert.deepEqual(await stored(spaceId), afterVoice);

      // categories: Cat B above Cat A, each keeps its channels
      const afterCats = {
        loose: ['beta', 'alpha'],
        cats: [
          { name: 'Cat B', channels: ['inB'] },
          { name: 'Cat A', channels: ['inA', 'Lounge'] },
        ],
      };
      await drag(
        owner.page,
        owner.page.locator('[data-category="Cat B"] [data-category-handle]'),
        owner.page.locator('[data-category="Cat A"] .cat'),
        'above',
      );
      await settle(owner.page, afterCats);
      await owner.page.reload();
      await owner.page.locator('[data-voice-row]').waitFor();
      await settle(owner.page, afterCats, 'categories survive a reload');
      assert.deepEqual(await stored(spaceId), afterCats);
      await ben.page.reload();
      await ben.page.locator('[data-voice-row]').waitFor();
      await settle(ben.page, afterCats, 'a second device sees the categories');

      // a channel cannot be dropped among the categories, nor a category among the channels
      await drag(owner.page, rowOf(owner.page, 'alpha'), owner.page.locator('[data-category="Cat B"] .cat'), 'above');
      await new Promise((r) => setTimeout(r, 800));
      assert.deepEqual((await stored(spaceId)).cats.map((c) => c.name), ['Cat B', 'Cat A']);

      for (const d of [owner, ...members]) assert.deepEqual(d.problems, []);
      for (const d of [owner, ...members]) await d.close();
    },
  );
});

describe('voice off', () => {
  test(
    'without a media server there is no voice option anywhere and the API says so',
    T,
    async () => {
      // a server without LIVEKIT_*: restart the stack
      await stack.stop();
      stack = await startStack({
        port: STACK_PORT,
        env: {
          ADMIN_EMAILS: ADMIN_EMAIL,
          LIVEKIT_URL: '',
          LIVEKIT_API_KEY: '',
          LIVEKIT_API_SECRET: '',
        },
      });
      base = stack.baseUrl;
      adminOnce = undefined; // the database was reset: nobody is known any more
      const admin = await getAdmin();
      const owner = await account('Quiet Owner');
      const teamId = await createTeam(admin, 'Voice Team Off', owner);
      assert.equal((await (await fetch(`${base}/api/features`)).json()).voice, false);

      await owner.page.goto(`${base}/app/t/${teamId}`);
      await owner.page.waitForSelector('[data-channel-list]');
      await owner.page.click('[data-action=new-channel-menu]');
      await owner.page.locator('[data-action=new-channel]').waitFor();
      assert.equal(await owner.page.locator('[data-action=new-voice-channel]').count(), 0);
      await owner.page.keyboard.press('Escape');
      await owner.page.goto(`${base}/app/settings`);
      await owner.page.waitForSelector('#storage');
      assert.equal(await owner.page.locator('#voice, [data-voice-settings]').count(), 0);
      assert.equal(await owner.page.locator('[data-voice-bar]').count(), 0);
      const channel = await api(
        owner.page,
        'POST',
        `/api/spaces/${(await sql('SELECT spaceId FROM `Team` WHERE id = ?', [teamId]))[0].spaceId}/channels`,
        { name: 'v', kind: 'voice' },
      );
      assert.equal(channel.status, 422);

      // a voice channel left over from when voice was on is not drawn, and must not shift where a text channel lands
      const spaceId = (await sql('SELECT spaceId FROM `Team` WHERE id = ?', [teamId]))[0].spaceId;
      let two;
      for (const name of ['one', 'two', 'three']) {
        const res = await api(owner.page, 'POST', `/api/spaces/${spaceId}/channels`, { name });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        if (name === 'two') two = res.body.position;
      }
      await sql(
        "INSERT INTO `Channel` (id, spaceId, kind, name, position, createdAt) VALUES (UUID(), ?, 'voice', 'Hidden', ?, NOW(3))",
        [spaceId, `${two}V`],
      );
      await owner.page.goto(`${base}/app/t/${teamId}`);
      await owner.page.locator('[data-channel-row="three"]').waitFor();
      await settle(owner.page, { loose: ['one', 'two', 'three'], cats: [] });
      await drag(owner.page, rowOf(owner.page, 'one'), rowOf(owner.page, 'three'), 'below');
      await settle(owner.page, { loose: ['two', 'three', 'one'], cats: [] });
      await owner.page.reload();
      await owner.page.locator('[data-channel-row="three"]').waitFor();
      await settle(owner.page, { loose: ['two', 'three', 'one'], cats: [] }, 'after a reload');
      await owner.close();
      await (await adminOnce)?.close();
    },
  );
});
