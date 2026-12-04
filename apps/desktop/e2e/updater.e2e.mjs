// The update state machine and the rule for restarting a hidden app (both are pure functions).
//   npm run test -w @os-planner/desktop      (needs the desktop built: `npx tsc -p apps/desktop/tsconfig.json`)
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { shellStrings } from '../dist/strings.js';
import { HIDDEN_INSTALL_AFTER_MS, shouldInstallWhileHidden } from '../dist/updater-policy.js';
import { asUpdateState, INITIAL_UPDATE_STATE, reduceUpdateState } from '../dist/updater-state.js';

/** Feeds events one after the other and returns every state on the way. */
const run = (events, from = INITIAL_UPDATE_STATE) => {
  const states = [];
  let state = from;
  for (const event of events) states.push((state = reduceUpdateState(state, event)));
  return states;
};

describe('update state machine', () => {
  test('a normal update: checking, downloading with progress, ready', () => {
    const states = run([
      { type: 'checking-for-update' },
      { type: 'update-available', version: '2.0.0' },
      { type: 'download-progress', percent: 41.7 },
      { type: 'download-progress', percent: 100 },
      { type: 'update-downloaded', version: '2.0.0' },
    ]);
    assert.deepEqual(states, [
      { kind: 'checking' },
      { kind: 'downloading', percent: 0 },
      { kind: 'downloading', percent: 41 },
      { kind: 'downloading', percent: 100 },
      { kind: 'ready', version: '2.0.0' },
    ]);
  });

  test('nothing newer: checking then up to date; a later check starts over', () => {
    assert.deepEqual(
      run([
        { type: 'checking-for-update' },
        { type: 'update-not-available' },
        { type: 'checking-for-update' },
      ]),
      [{ kind: 'checking' }, { kind: 'up-to-date' }, { kind: 'checking' }],
    );
  });

  test('an error (offline, no feed, a bad file) is shown, and the next check clears it', () => {
    const states = run([
      { type: 'checking-for-update' },
      { type: 'error', message: 'net::ERR_INTERNET_DISCONNECTED' },
      { type: 'checking-for-update' },
    ]);
    assert.deepEqual(states[1], { kind: 'error', message: 'net::ERR_INTERNET_DISCONNECTED' });
    assert.deepEqual(states[2], { kind: 'checking' });
    // an error while the file comes down
    assert.equal(
      run([
        { type: 'update-available' },
        { type: 'download-progress', percent: 3 },
        { type: 'error', message: 'x' },
      ]).at(-1).kind,
      'error',
    );
  });

  test('progress is clamped and a very long message is cut', () => {
    assert.deepEqual(run([{ type: 'download-progress', percent: 250 }])[0], {
      kind: 'downloading',
      percent: 100,
    });
    assert.deepEqual(run([{ type: 'download-progress', percent: -4 }])[0], {
      kind: 'downloading',
      percent: 0,
    });
    assert.deepEqual(run([{ type: 'download-progress', percent: NaN }])[0], {
      kind: 'downloading',
      percent: 0,
    });
    assert.equal(run([{ type: 'error', message: 'x'.repeat(5000) }])[0].message.length, 300);
  });

  test('a downloaded update stays ready through later checks, progress and errors; only a newer one replaces it', () => {
    const ready = { kind: 'ready', version: '2.0.0' };
    const after = run(
      [
        { type: 'checking-for-update' },
        { type: 'update-available', version: '2.0.0' },
        { type: 'download-progress', percent: 10 },
        { type: 'update-not-available' },
        { type: 'error', message: 'offline' },
      ],
      ready,
    );
    for (const state of after) assert.deepEqual(state, ready);
    assert.deepEqual(run([{ type: 'update-downloaded', version: '2.1.0' }], ready)[0], {
      kind: 'ready',
      version: '2.1.0',
    });
  });

  test('unsupported never leaves', () => {
    const states = run(
      [
        { type: 'checking-for-update' },
        { type: 'update-available', version: '9.9.9' },
        { type: 'download-progress', percent: 50 },
        { type: 'update-downloaded', version: '9.9.9' },
        { type: 'error', message: 'x' },
        { type: 'update-not-available' },
      ],
      { kind: 'unsupported' },
    );
    for (const state of states) assert.deepEqual(state, { kind: 'unsupported' });
  });

  test('a state read back from outside is narrowed; anything else is refused', () => {
    assert.deepEqual(asUpdateState({ kind: 'ready', version: '1.2.3', extra: true }), {
      kind: 'ready',
      version: '1.2.3',
    });
    assert.deepEqual(asUpdateState({ kind: 'downloading', percent: 'abc' }), {
      kind: 'downloading',
      percent: 0,
    });
    assert.deepEqual(asUpdateState({ kind: 'idle' }), { kind: 'idle' });
    for (const bad of [
      null,
      'ready',
      4,
      {},
      { kind: 'ready' },
      { kind: 'ready', version: '' },
      { kind: 'explode' },
    ])
      assert.equal(asUpdateState(bad), null);
  });
});

describe('restarting a hidden app', () => {
  const idleInTray = {
    ready: true,
    hidden: true,
    hiddenForMs: HIDDEN_INSTALL_AFTER_MS,
    webBusy: false,
  };

  test('installs an update when the app has sat hidden in the tray for five minutes with nothing in progress', () => {
    assert.equal(HIDDEN_INSTALL_AFTER_MS, 5 * 60_000);
    assert.equal(shouldInstallWhileHidden(idleInTray), true);
    assert.equal(shouldInstallWhileHidden({ ...idleInTray, hiddenForMs: 60 * 60_000 }), true);
  });

  test('not before the five minutes are over', () => {
    assert.equal(
      shouldInstallWhileHidden({ ...idleInTray, hiddenForMs: HIDDEN_INSTALL_AFTER_MS - 1 }),
      false,
    );
    assert.equal(shouldInstallWhileHidden({ ...idleInTray, hiddenForMs: 0 }), false);
  });

  test('never while the page says there is a call, a dialog or unsaved work', () => {
    assert.equal(shouldInstallWhileHidden({ ...idleInTray, webBusy: true }), false);
    assert.equal(
      shouldInstallWhileHidden({ ...idleInTray, webBusy: true, hiddenForMs: 99 * 60 * 60_000 }),
      false,
    );
  });

  test('never a visible window (however idle) and never without a downloaded update', () => {
    assert.equal(
      shouldInstallWhileHidden({ ...idleInTray, hidden: false, hiddenForMs: 99 * 60 * 60_000 }),
      false,
    );
    assert.equal(shouldInstallWhileHidden({ ...idleInTray, ready: false }), false);
  });
});

describe('shell texts', () => {
  test('Portuguese for a Portuguese system, English for everything else', () => {
    assert.equal(shellStrings('pt-PT').exit, 'Sair');
    assert.equal(shellStrings('pt').exit, 'Sair');
    assert.equal(shellStrings('en-US').exit, 'Exit');
    assert.equal(shellStrings('de').exit, 'Exit');
    assert.equal(shellStrings('').exit, 'Exit');
    for (const lang of ['en', 'pt'])
      for (const [key, value] of Object.entries(shellStrings(lang)))
        assert.ok(value.length > 0, `${lang}.${key}`);
  });
});
