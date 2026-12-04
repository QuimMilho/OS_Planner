// End-to-end, phase 24 (desktop updates in the website): the green Update button, "Check for updates" in the account menu, and the
// Settings → Desktop app card. The desktop shell is replaced by a stub bridge (`window.osPlannerDesktop`, added before the page loads), so
// this runs in plain Chrome and proves what the website does with whatever the shell says.
//   npm run e2e          (needs `docker compose up -d mysql mailpit` and a build)
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, describe, test } from 'node:test';
import {
  createNotebookAndPage,
  launch,
  register,
  startStack,
  verify,
  writePage,
} from './harness.mjs';

const T = { timeout: 180_000 };
const AXE = createRequire(import.meta.url).resolve('axe-core/axe.min.js');
let stack;
let browser;
let base;

before(async () => {
  stack = await startStack();
  base = stack.baseUrl;
  browser = await launch();
});
after(async () => {
  await browser?.close();
  await stack?.stop();
});

/** What the shell would put on `window.osPlannerDesktop`; the test drives it through `window.__shell`. */
function stubBridge({
  state = { kind: 'idle' },
  trayAvailable = true,
  closeAction = 'ask',
  withUpdates = true,
} = {}) {
  const shell = {
    state,
    checkAnswer: { kind: 'up-to-date' },
    checks: 0,
    installs: 0,
    closeAction,
    sets: [],
    push: null,
    menu: null,
    busy: [],
  };
  window.__shell = shell;
  window.osPlannerDesktop = {
    isDesktop: true,
    version: '1.1.1',
    updatedFrom: null,
    platform: 'win32',
    trayAvailable,
    setBusy: (b) => shell.busy.push(!!b),
    saveFile: async () => true,
    onMenuCommand: (cb) => (shell.menu = cb),
    ...(withUpdates
      ? {
          updates: {
            state: () => shell.state,
            onState: (cb) => {
              shell.push = cb;
              return () => (shell.push = null);
            },
            check: async () => {
              shell.checks++;
              return shell.checkAnswer;
            },
            install: async () => void shell.installs++,
          },
          closeAction: {
            get: () => shell.closeAction,
            set: (v) => {
              shell.closeAction = v;
              shell.sets.push(v);
            },
          },
        }
      : {}),
  };
}

/** A signed-in window, with or without the stub shell. */
async function openApp(options) {
  const ctx = await browser.newContext({
    viewport: { width: 1400, height: 900 },
    bypassCSP: true,
    serviceWorkers: 'block',
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(20_000);
  if (options) await page.addInitScript(stubBridge, options);
  const { email } = await register(page, base);
  await verify(page, email);
  await page.goto(`${base}/app`);
  await page.waitForSelector('app-shell');
  return { ctx, page };
}

const push = (page, state) => page.evaluate((s) => window.__shell.push?.(s), state);
const snack = (page) => page.locator('.mdc-snackbar__label');
const openMenu = async (page) => {
  await page.click('button[aria-label="Account"]');
  await page.waitForSelector('.mat-mdc-menu-panel');
};

describe('desktop updates in the website', () => {
  test(
    'the green Update button shows only when an update is ready, sits between the sync chip and the avatar, and restarts through the bridge',
    T,
    async () => {
      const { ctx, page } = await openApp({});
      try {
        assert.equal(await page.locator('[data-update-ready]').count(), 0, 'nothing to update');
        for (const state of [
          { kind: 'checking' },
          { kind: 'downloading', percent: 30 },
          { kind: 'up-to-date' },
          { kind: 'error', message: 'x' },
          { kind: 'unsupported' },
        ]) {
          await push(page, state);
          await page.waitForTimeout(100);
          assert.equal(
            await page.locator('[data-update-ready]').count(),
            0,
            `not while ${state.kind}`,
          );
        }

        await push(page, { kind: 'ready', version: '2.0.0' });
        const button = page.locator('[data-update-ready]');
        await button.waitFor();
        assert.match(await button.getAttribute('aria-label'), /Update to 2\.0\.0 and restart/);
        assert.match(
          await page.locator('[data-update-status]').textContent(),
          /2\.0\.0 is ready/,
          'announced to screen readers',
        );
        // the order in the top bar: sync chip, then the Update button, then the avatar
        const order = await page.evaluate(() => {
          const all = [...document.querySelectorAll('header button, header a')];
          const at = (el) => all.indexOf(el);
          return [
            at(document.querySelector('button.chip')),
            at(document.querySelector('[data-update-ready]')),
            at(document.querySelector('button[aria-label="Account"]')),
          ];
        });
        assert.ok(
          order[0] >= 0 && order[0] < order[1] && order[1] < order[2],
          `chip < update < avatar: ${order}`,
        );
        assert.equal(
          await page.evaluate(
            () => getComputedStyle(document.querySelector('[data-update-ready]')).color,
          ),
          await page.evaluate(() => {
            const probe = document.createElement('i');
            probe.style.color = 'var(--update)';
            document.body.append(probe);
            const c = getComputedStyle(probe).color;
            probe.remove();
            return c;
          }),
          'it uses the --update colour',
        );

        await button.click();
        await page.waitForFunction(() => window.__shell.installs === 1);
        assert.equal(
          await page.locator('app-confirm-dialog').count(),
          0,
          'nothing is in progress: no question',
        );

        // the update goes away (installed, or the shell lost it)
        await push(page, { kind: 'up-to-date' });
        await page.waitForFunction(() => !document.querySelector('[data-update-ready]'));
      } finally {
        await ctx.close();
      }
    },
  );

  test(
    'while something is in progress the button asks first; Cancel keeps the app, Restart installs',
    T,
    async () => {
      const { ctx, page } = await openApp({});
      try {
        await createNotebookAndPage(page, 'Busy');
        await writePage(page, 'A page', 'Some text.');
        await push(page, { kind: 'ready', version: '2.0.0' });
        await page.waitForSelector('[data-update-ready]');
        await page.click('button.export-btn'); // an open dialog counts as busy
        await page.waitForSelector('app-export-dialog');
        await page.waitForFunction(() => window.__shell.busy.at(-1) === true);
        // the dialog covers the page: press the button the way a keyboard shortcut or a script would
        await page.evaluate(() => document.querySelector('[data-update-ready]').click());
        await page.waitForSelector('app-confirm-dialog');
        assert.match(await page.textContent('app-confirm-dialog'), /interrupted/);
        await page.click('app-confirm-dialog button:has-text("Cancel")');
        await page.waitForTimeout(300);
        assert.equal(await page.evaluate(() => window.__shell.installs), 0);

        await page.evaluate(() => document.querySelector('[data-update-ready]').click());
        await page.waitForSelector('app-confirm-dialog');
        await page.click('app-confirm-dialog button:has-text("Restart")');
        await page.waitForFunction(() => window.__shell.installs === 1);
      } finally {
        await ctx.close();
      }
    },
  );

  test('"Check for updates" in the account menu says what the shell found', T, async () => {
    const { ctx, page } = await openApp({});
    try {
      const check = async (answer, expected) => {
        await page.evaluate((a) => (window.__shell.checkAnswer = a), answer);
        await openMenu(page);
        await page.click('[data-check-updates]');
        await snack(page).filter({ hasText: expected }).waitFor();
      };
      await check({ kind: 'up-to-date' }, 'OS_Planner is up to date.');
      await check({ kind: 'downloading', percent: 42 }, 'Downloading the update… 42 %');
      await check(
        { kind: 'unsupported' },
        'Updates are installed from the downloads page for this kind of install.',
      );
      await check({ kind: 'error', message: 'offline' }, 'Could not check for updates.');
      await check({ kind: 'ready', version: '3.1.0' }, 'OS_Planner 3.1.0 is ready.');
      await page.waitForSelector('[data-update-ready]'); // the answer also made the button appear
      assert.equal(await page.evaluate(() => window.__shell.checks), 5);

      // the native menu and the tray send the same request
      await page.evaluate(() => {
        window.__shell.checkAnswer = { kind: 'up-to-date' };
        window.__shell.menu('check-updates');
      });
      await page.waitForFunction(() => window.__shell.checks === 6);
    } finally {
      await ctx.close();
    }
  });

  test('the snackbar of a ready update offers Restart, which installs', T, async () => {
    const { ctx, page } = await openApp({});
    try {
      await page.evaluate(() => (window.__shell.checkAnswer = { kind: 'ready', version: '3.1.0' }));
      await openMenu(page);
      await page.click('[data-check-updates]');
      await page.locator('.mat-mdc-snack-bar-action').filter({ hasText: 'Restart' }).click();
      await page.waitForFunction(() => window.__shell.installs === 1);
    } finally {
      await ctx.close();
    }
  });

  test(
    'Settings → Desktop app: version, the update state, Check for updates, and the close choice written through the bridge',
    T,
    async () => {
      const { ctx, page } = await openApp({ trayAvailable: true, closeAction: 'ask' });
      try {
        await page.goto(`${base}/app/settings`);
        const card = page.locator('#desktop');
        await card.waitFor();
        assert.match(await card.textContent(), /Version 1\.1\.1/);
        assert.match(
          await card.locator('[data-update-state]').textContent(),
          /Updates are checked automatically/,
        );

        await push(page, { kind: 'downloading', percent: 64 });
        await card.locator('[data-update-state]', { hasText: '64 %' }).waitFor();
        await push(page, { kind: 'ready', version: '2.0.0' });
        await card.locator('[data-update-state]', { hasText: '2.0.0 is ready' }).waitFor();
        await card.locator('[data-install-update-settings]').click();
        await page.waitForFunction(() => window.__shell.installs === 1);
        await push(page, { kind: 'unsupported' });
        await card.locator('[data-update-state]', { hasText: 'downloads page' }).waitFor();

        await page.evaluate(() => (window.__shell.checkAnswer = { kind: 'up-to-date' }));
        await card.locator('[data-check-updates-settings]').click();
        await snack(page).filter({ hasText: 'up to date' }).waitFor();
        assert.equal(await page.evaluate(() => window.__shell.checks), 1);

        const select = card.locator('[data-close-action]');
        assert.match(await select.textContent(), /Ask me/);
        await select.click();
        await page.getByRole('option', { name: 'Keep running in the background' }).click();
        assert.deepEqual(await page.evaluate(() => window.__shell.sets), ['background']);
        await select.click();
        await page.getByRole('option', { name: 'Exit' }).click();
        assert.deepEqual(await page.evaluate(() => window.__shell.sets), ['background', 'exit']);
        assert.equal(await card.locator('[data-needs-tray]').count(), 0);
      } finally {
        await ctx.close();
      }
    },
  );

  test(
    'without a notification area "keep running in the background" is not offered and the card says why',
    T,
    async () => {
      const { ctx, page } = await openApp({ trayAvailable: false, closeAction: 'exit' });
      try {
        await page.goto(`${base}/app/settings`);
        const card = page.locator('#desktop');
        await card.waitFor();
        assert.match(await card.locator('[data-needs-tray]').textContent(), /needs a system tray/);
        await card.locator('[data-close-action]').click();
        assert.equal(
          await page
            .getByRole('option', { name: 'Keep running in the background' })
            .getAttribute('aria-disabled'),
          'true',
        );
      } finally {
        await ctx.close();
      }
    },
  );

  test(
    'an older shell without the update bridge shows only its version, and no menu item or button',
    T,
    async () => {
      const { ctx, page } = await openApp({ withUpdates: false });
      try {
        await openMenu(page);
        assert.equal(await page.locator('[data-check-updates]').count(), 0);
        await page.keyboard.press('Escape');
        await page.goto(`${base}/app/settings`);
        const card = page.locator('#desktop');
        await card.waitFor();
        assert.match(await card.textContent(), /Version 1\.1\.1/);
        assert.equal(await card.locator('[data-check-updates-settings]').count(), 0);
        assert.equal(await card.locator('[data-close-action]').count(), 0);
        assert.equal(await page.locator('[data-update-ready]').count(), 0);
      } finally {
        await ctx.close();
      }
    },
  );

  test('in a plain browser none of it exists', T, async () => {
    const { ctx, page } = await openApp(undefined);
    try {
      await openMenu(page);
      assert.equal(await page.locator('[data-check-updates]').count(), 0);
      assert.equal(await page.locator('[data-update-ready]').count(), 0);
      await page.keyboard.press('Escape');
      await page.goto(`${base}/app/settings`);
      await page.waitForSelector('#appearance');
      assert.equal(await page.locator('#desktop').count(), 0);
    } finally {
      await ctx.close();
    }
  });

  test(
    'the shell with the Update button, and Settings with the desktop card, pass axe (serious and critical)',
    T,
    async () => {
      const { ctx, page } = await openApp({});
      try {
        const audit = async (where) => {
          await page.addScriptTag({ path: AXE });
          await page.waitForTimeout(400);
          const violations = await page.evaluate(async () => {
            const result = await window.axe.run(document, {
              runOnly: {
                type: 'tag',
                values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'],
              },
              resultTypes: ['violations'],
            });
            return result.violations
              .filter((v) => v.impact === 'serious' || v.impact === 'critical')
              .map((v) => ({
                id: v.id,
                nodes: v.nodes.slice(0, 3).map((n) => n.target.join(' ')),
              }));
          });
          assert.deepEqual(violations, [], `${where}: ${JSON.stringify(violations)}`);
        };
        await push(page, { kind: 'ready', version: '2.0.0' });
        await page.waitForSelector('[data-update-ready]');
        await audit('shell with the Update button');
        await page.goto(`${base}/app/settings`);
        await page.waitForSelector('#desktop');
        await push(page, { kind: 'ready', version: '2.0.0' });
        await audit('settings with the desktop card');
      } finally {
        await ctx.close();
      }
    },
  );

  test('a theme change keeps the button readable: it is green on every theme', T, async () => {
    const { ctx, page } = await openApp({});
    try {
      await push(page, { kind: 'ready', version: '2.0.0' });
      await page.waitForSelector('[data-update-ready]');
      for (const theme of ['light', 'dark', 'purple', 'red', 'green', 'blue', 'darkblue']) {
        await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
        const [r, g, b] = (
          await page.evaluate(
            () => getComputedStyle(document.querySelector('[data-update-ready]')).color,
          )
        )
          .match(/\d+(\.\d+)?/g)
          .map(Number);
        assert.ok(g > r && g > b, `${theme}: the button is green (${r},${g},${b})`);
      }
    } finally {
      await ctx.close();
    }
  });
});
