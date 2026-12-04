// The desktop shell's close choice, tray, update bridge and hidden relaunch.
//   npm run test -w @os-planner/desktop      (needs `docker compose up -d mysql mailpit` and a build of web + server + desktop)
//
// The app is started with OS_PLANNER_E2E=1, which adds a small hook in the main process (globalThis.__osPlannerTest):
// it forces an update state, counts installs instead of really installing, and shows the tray. Dialogs are stubbed
// the same way the "Save as" test does it. The tray needs a notification area, so these run on Windows (and macOS).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { _electron as electron } from 'playwright-core';
import { startStack } from '../../web/e2e/harness.mjs';

const T = { timeout: 120_000 };
const appDir = resolve(import.meta.dirname, '..');
const electronPath = createRequire(import.meta.url)('electron');
const env = { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1', OS_PLANNER_E2E: '1' };
const noTray = process.platform === 'linux' ? 'needs a notification area' : false;
let stack;
let base;

before(async () => {
  stack = await startStack();
  base = stack.baseUrl;
});
after(async () => stack?.stop());

const readConfig = (userData) => JSON.parse(readFileSync(join(userData, 'config.json'), 'utf8'));

/** Starts the app with its own profile folder and the given settings. */
async function launch(config = {}) {
  const userData = mkdtempSync(join(tmpdir(), 'os-planner-shell-'));
  writeFileSync(join(userData, 'config.json'), JSON.stringify({ serverUrl: base, ...config }));
  const app = await electron.launch({
    args: ['.', `--user-data-dir=${userData}`],
    cwd: appDir,
    env,
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(30_000);
  await page.waitForSelector('h1');
  const exited = new Promise((done) => app.process().once('exit', done));
  const hook = (fn, arg) => app.evaluate(fn, arg);
  return {
    app,
    page,
    userData,
    exited,
    /** Whether the main window is on screen. */
    visible: () =>
      app.evaluate(
        ({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find((w) => w.getTitle() === 'OS_Planner')
            ?.isVisible() ?? false,
      ),
    /** Closes the window as the close button does. */
    close: () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find((w) => w.getTitle() === 'OS_Planner')
          ?.close(),
      ),
    test: (name, ...args) =>
      hook(({}, [n, a]) => globalThis.__osPlannerTest[n](...a), [name, args]),
    stubDialog: (answer) =>
      hook(({ dialog }, a) => (dialog.showMessageBox = async () => a), answer),
    async stop() {
      try {
        await app.close();
      } catch {
        /* already gone */
      }
      rmSync(userData, { recursive: true, force: true });
    },
  };
}

const waitUntil = async (condition, message, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await condition()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.fail(message);
};

describe('close choice', () => {
  test(
    'the choice is saved in config.json, read back validated, and an invalid value is ignored',
    T,
    async () => {
      const shell = await launch({ closeAction: 'banana' });
      try {
        assert.equal(
          await shell.page.evaluate(() => window.osPlannerDesktop.closeAction.get()),
          'ask',
          'unknown values count as ask',
        );
        await shell.page.evaluate(() => window.osPlannerDesktop.closeAction.set('exit'));
        await waitUntil(() => readConfig(shell.userData).closeAction === 'exit', 'saved');
        await shell.page.evaluate(() => window.osPlannerDesktop.closeAction.set('explode'));
        await shell.page.waitForTimeout(500);
        assert.equal(readConfig(shell.userData).closeAction, 'exit');
        assert.equal(
          await shell.page.evaluate(() => window.osPlannerDesktop.closeAction.get()),
          'exit',
        );
      } finally {
        await shell.stop();
      }
    },
  );

  test('"exit": closing the window quits the app', T, async () => {
    const shell = await launch({ closeAction: 'exit' });
    try {
      await shell.close();
      await Promise.race([
        shell.exited,
        new Promise((_, no) => setTimeout(() => no(new Error('the app did not quit')), 20_000)),
      ]);
    } finally {
      await shell.stop();
    }
  });

  test(
    '"background": closing hides the window, the app keeps running, and a second launch brings it back',
    { ...T, skip: noTray },
    async () => {
      const shell = await launch({ closeAction: 'background' });
      try {
        assert.equal(await shell.test('hasTray'), true, 'the tray is there from the start');
        assert.equal(await shell.visible(), true);
        await shell.close();
        await waitUntil(async () => !(await shell.visible()), 'the window hides');
        assert.notEqual(await shell.test('hiddenSince'), null);
        assert.equal(
          await shell.page.evaluate(() => 1 + 1),
          2,
          'the page keeps running while hidden',
        );

        const second = spawn(electronPath, ['.', `--user-data-dir=${shell.userData}`], {
          cwd: appDir,
          env,
          stdio: 'ignore',
        });
        await new Promise((done) => second.once('exit', done)); // a second copy never stays
        await waitUntil(() => shell.visible(), 'the second launch shows the hidden window');
        assert.equal(await shell.test('hiddenSince'), null);
      } finally {
        await shell.stop();
      }
    },
  );

  test(
    '"background": the tray menu opens the window and Quit always exits; so does any real quit',
    { ...T, skip: noTray },
    async () => {
      const shell = await launch({ closeAction: 'background' });
      try {
        await shell.close();
        await waitUntil(async () => !(await shell.visible()), 'the window hides');
        assert.deepEqual(await shell.test('trayMenu'), [
          'Open OS_Planner',
          'Check for updates',
          'Quit',
        ]);
        await shell.test('clickTray', 'Open OS_Planner');
        await waitUntil(() => shell.visible(), 'Open shows the window');

        await shell.close();
        await waitUntil(async () => !(await shell.visible()), 'hidden again');
        await shell.test('clickTray', 'Quit');
        await Promise.race([
          shell.exited,
          new Promise((_, no) => setTimeout(() => no(new Error('Quit did not exit')), 20_000)),
        ]);
      } finally {
        await shell.stop();
      }

      const other = await launch({ closeAction: 'background' });
      try {
        await other.app.evaluate(({ app }) => app.quit()); // a quit from the menu, an update or the OS
        await Promise.race([
          other.exited,
          new Promise((_, no) => setTimeout(() => no(new Error('quit did not exit')), 20_000)),
        ]);
      } finally {
        await other.stop();
      }
    },
  );

  test('"background" without a notification area falls back to exit', T, async () => {
    const shell = await launch({ closeAction: 'background' });
    try {
      await shell.test('setTrayAvailable', false);
      await shell.close();
      await Promise.race([
        shell.exited,
        new Promise((_, no) => setTimeout(() => no(new Error('the app did not quit')), 20_000)),
      ]);
    } finally {
      await shell.stop();
    }
  });

  test(
    '"ask": Keep running with "Remember" hides the window and saves the choice',
    { ...T, skip: noTray },
    async () => {
      const shell = await launch();
      try {
        await shell.stubDialog({ response: 1, checkboxChecked: true });
        await shell.close();
        await waitUntil(async () => !(await shell.visible()), 'the window hides');
        assert.equal(readConfig(shell.userData).closeAction, 'background');
        assert.equal(await shell.test('quitting'), false);
      } finally {
        await shell.stop();
      }
    },
  );

  test(
    '"ask": Exit without "Remember" quits and asks again next time; Cancel and Esc keep the window',
    T,
    async () => {
      const cancel = await launch();
      try {
        await cancel.stubDialog({ response: 2, checkboxChecked: true });
        await cancel.close();
        await cancel.page.waitForTimeout(1500);
        assert.equal(await cancel.visible(), true, 'cancelling the question cancels the close');
        assert.equal(
          readConfig(cancel.userData).closeAction,
          undefined,
          'a cancelled question is not remembered',
        );
      } finally {
        await cancel.stop();
      }

      const exit = await launch();
      try {
        await exit.stubDialog({ response: 0, checkboxChecked: false });
        await exit.close();
        await Promise.race([
          exit.exited,
          new Promise((_, no) => setTimeout(() => no(new Error('the app did not quit')), 20_000)),
        ]);
        assert.equal(readConfig(exit.userData).closeAction, undefined);
      } finally {
        await exit.stop();
      }
    },
  );
});

describe('updates through the bridge', () => {
  test(
    'a state the shell sends reaches the page, and the page can read the latest one at any time',
    T,
    async () => {
      const shell = await launch();
      try {
        assert.deepEqual(
          await shell.page.evaluate(() => window.osPlannerDesktop.updates.state()),
          { kind: 'unsupported' },
          'an unpackaged app cannot update itself',
        );
        await shell.page.evaluate(() => {
          window.__states = [];
          window.__off = window.osPlannerDesktop.updates.onState((s) => window.__states.push(s));
        });
        await shell.test('setUpdateState', { kind: 'downloading', percent: 42 });
        await shell.test('setUpdateState', { kind: 'ready', version: '9.9.9' });
        await waitUntil(
          () => shell.page.evaluate(() => window.__states.length === 2),
          'two states arrive',
        );
        assert.deepEqual(await shell.page.evaluate(() => window.__states), [
          { kind: 'downloading', percent: 42 },
          { kind: 'ready', version: '9.9.9' },
        ]);
        assert.deepEqual(await shell.page.evaluate(() => window.osPlannerDesktop.updates.state()), {
          kind: 'ready',
          version: '9.9.9',
        });
        // after a reload the page asks again and gets the same answer
        await shell.page.reload();
        await shell.page.waitForSelector('h1');
        assert.deepEqual(await shell.page.evaluate(() => window.osPlannerDesktop.updates.state()), {
          kind: 'ready',
          version: '9.9.9',
        });
        // unsubscribing works
        await shell.page.evaluate(() => {
          window.__n = 0;
          window.osPlannerDesktop.updates.onState(() => window.__n++)();
        });
        await shell.test('setUpdateState', { kind: 'up-to-date' });
        await shell.page.waitForTimeout(500);
        assert.equal(await shell.page.evaluate(() => window.__n), 0);
        // an update that cannot install itself says so
        await shell.test('setUpdateState', { kind: 'unsupported' });
        assert.deepEqual(await shell.page.evaluate(() => window.osPlannerDesktop.updates.check()), {
          kind: 'unsupported',
        });
      } finally {
        await shell.stop();
      }
    },
  );

  test(
    'install is refused unless an update is ready; then it saves where to come back to and restarts once',
    T,
    async () => {
      const shell = await launch();
      try {
        for (const state of [
          { kind: 'idle' },
          { kind: 'checking' },
          { kind: 'downloading', percent: 50 },
          { kind: 'up-to-date' },
          { kind: 'error', message: 'x' },
        ]) {
          await shell.test('setUpdateState', state);
          await shell.page.evaluate(() => window.osPlannerDesktop.updates.install());
          assert.equal(await shell.test('installs'), 0, `not while ${state.kind}`);
        }
        await shell.page.goto(`${base}/register`);
        await shell.page.waitForSelector('form');
        await shell.test('setUpdateState', { kind: 'ready', version: '9.9.9' });
        await shell.page.evaluate(() => window.osPlannerDesktop.updates.install());
        await waitUntil(async () => (await shell.test('installs')) === 1, 'installs');
        await shell.page.evaluate(() => window.osPlannerDesktop.updates.install());
        await shell.page.waitForTimeout(500);
        assert.equal(
          await shell.test('installs'),
          1,
          'a second press does nothing while it installs',
        );
        assert.deepEqual(readConfig(shell.userData).resume, {
          url: `${base}/register`,
          minimized: false,
          hidden: false,
        });
      } finally {
        await shell.stop();
      }
    },
  );

  test(
    'another site in the window cannot read the update state, check, or install',
    T,
    async () => {
      const shell = await launch();
      try {
        await shell.test('setUpdateState', { kind: 'ready', version: '9.9.9' });
        const other = base.replace('localhost', '127.0.0.1');
        assert.notEqual(other, base);
        const answer = await shell.app.evaluate(async ({ app, BrowserWindow }, url) => {
          const win = new BrowserWindow({
            show: false,
            webPreferences: {
              partition: 'persist:os_planner',
              sandbox: true,
              contextIsolation: true,
              preload: `${app.getAppPath()}/dist/preload.js`,
            },
          });
          try {
            await win.loadURL(url);
            return await win.webContents.executeJavaScript(`(async () => ({
            state: window.osPlannerDesktop.updates.state(),
            close: window.osPlannerDesktop.closeAction.get(),
            install: await window.osPlannerDesktop.updates.install().then(() => 'ok', (e) => String(e)),
            check: await window.osPlannerDesktop.updates.check().then(() => 'ok', (e) => String(e)),
          }))()`);
          } finally {
            win.destroy();
          }
        }, other);
        assert.deepEqual(answer.state, { kind: 'unsupported' });
        assert.equal(answer.close, 'ask');
        assert.match(answer.install, /not allowed/);
        assert.match(answer.check, /not allowed/);
        assert.equal(await shell.test('installs'), 0);
      } finally {
        await shell.stop();
      }
    },
  );

  test(
    'the tray offers "Restart to update" only when an update is ready, and installing from the page while hidden relaunches hidden',
    { ...T, skip: noTray },
    async () => {
      const shell = await launch({ closeAction: 'background' });
      try {
        assert.deepEqual(await shell.test('trayMenu'), [
          'Open OS_Planner',
          'Check for updates',
          'Quit',
        ]);
        await shell.test('setUpdateState', { kind: 'ready', version: '9.9.9' });
        assert.deepEqual(await shell.test('trayMenu'), [
          'Open OS_Planner',
          'Check for updates',
          'Restart to update (v9.9.9)',
          'Quit',
        ]);
        await shell.close();
        await waitUntil(async () => !(await shell.visible()), 'the window hides');
        await shell.test('clickTray', 'Restart to update (v9.9.9)');
        await waitUntil(async () => (await shell.test('installs')) === 1, 'installs from the tray');
        assert.equal(readConfig(shell.userData).resume.hidden, true, 'it will come back hidden');
      } finally {
        await shell.stop();
      }
    },
  );

  test(
    '"Check for updates" in the tray asks the page to show the answer',
    { ...T, skip: noTray },
    async () => {
      const shell = await launch({ closeAction: 'background' });
      try {
        await shell.page.evaluate(() => {
          window.__commands = [];
          window.osPlannerDesktop.onMenuCommand((c) => window.__commands.push(c));
        });
        await shell.test('clickTray', 'Check for updates');
        await waitUntil(
          () => shell.page.evaluate(() => window.__commands.includes('check-updates')),
          'the page hears it',
        );
        assert.equal(await shell.test('checkRequests'), 1);
      } finally {
        await shell.stop();
      }
    },
  );
});

describe('relaunch after an update', () => {
  test(
    'an app that was in the tray comes back in the tray: nothing pops up',
    { ...T, skip: noTray },
    async () => {
      const userData = mkdtempSync(join(tmpdir(), 'os-planner-shell-'));
      mkdirSync(userData, { recursive: true });
      writeFileSync(
        join(userData, 'config.json'),
        JSON.stringify({
          serverUrl: base,
          closeAction: 'background',
          resume: { url: `${base}/register`, minimized: false, hidden: true },
        }),
      );
      const app = await electron.launch({
        args: ['.', `--user-data-dir=${userData}`],
        cwd: appDir,
        env,
      });
      try {
        const page = await app.firstWindow();
        await page.waitForSelector('form');
        assert.equal(new URL(page.url()).pathname, '/register');
        await page.waitForTimeout(2500); // long enough for the window to have shown itself if it were going to
        assert.equal(
          await app.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()
              .find((w) => w.getTitle() === 'OS_Planner')
              ?.isVisible(),
          ),
          false,
        );
        assert.equal(await app.evaluate(() => globalThis.__osPlannerTest.hasTray()), true);
        assert.equal(
          JSON.parse(readFileSync(join(userData, 'config.json'), 'utf8')).resume,
          undefined,
          'the note is used up',
        );
      } finally {
        await app.close().catch(() => undefined);
        rmSync(userData, { recursive: true, force: true });
      }
    },
  );
});
