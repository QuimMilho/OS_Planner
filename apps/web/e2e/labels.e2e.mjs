// End-to-end: sub-labels (sprint:01), one label per family (phase 19), custom colours and the Labels page (phase 25), label columns, column order and default statuses (phase 26).
//   npm run e2e          (needs `docker compose up -d mysql mailpit` and a build)
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { positionBetween } from '@os-planner/shared';
import { launch, register, sql, startStack, uniqueEmail, verify } from './harness.mjs';

const T = { timeout: 300_000 };
const ADMIN_EMAIL = uniqueEmail('labelsadmin');

let stack;
let browser;
let base;
let adminOnce;

before(async () => {
  stack = await startStack({ env: { ADMIN_EMAILS: ADMIN_EMAIL } });
  base = stack.baseUrl;
  browser = await launch();
});
after(async () => {
  await (await adminOnce)?.close();
  await browser?.close();
  await stack?.stop();
});

async function device() {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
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

async function account(name, wanted) {
  const d = await device();
  const { email } = await register(d.page, base, { name, ...(wanted ? { email: wanted } : {}) });
  await verify(d.page, email);
  await d.page.goto(`${base}/app`);
  await d.page.waitForSelector('app-rail');
  const id = (await sql('SELECT id FROM `User` WHERE email = ?', [email]))[0].id;
  return { ...d, email, id, name };
}

const getAdmin = () => (adminOnce ??= account('The Admin', ADMIN_EMAIL));

async function createTeam(name, owner) {
  const admin = await getAdmin();
  await admin.page.goto(`${base}/app/admin`);
  await admin.page.waitForSelector('[data-admin-teams]');
  await admin.page.fill('input[name=teamName]', name);
  await admin.page.fill('input[name=teamOwner]', owner.email);
  await admin.page.click('[data-create-team]');
  await admin.page.locator(`[data-team-row="${name}"]`).waitFor();
  const [row] = await sql(
    'SELECT t.id, s.id AS spaceId FROM `Team` t JOIN `Space` s ON s.teamId = t.id WHERE t.name = ?',
    [name],
  );
  return { id: row.id, spaceId: row.spaceId };
}

const joinTeam = (team, who) =>
  sql('INSERT INTO `TeamMember` (teamId, userId, joinedAt) VALUES (?, ?, NOW(3))', [
    team.id,
    who.id,
  ]);

/** Calls the API as the signed-in person of that page. */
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

let lastPos = null;
const nextPos = () => (lastPos = positionBetween(lastPos, null));

async function apiBoard(page, spaceId, name = 'Sprint board') {
  const id = randomUUID();
  const res = await api(page, 'POST', `/api/spaces/${spaceId}/boards`, {
    id,
    name,
    position: nextPos(),
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const detail = (await api(page, 'GET', `/api/boards/${id}`)).body;
  return { id, columns: Object.fromEntries(detail.columns.map((c) => [c.name, c.id])) };
}

async function apiTask(page, boardId, columnId, title, extra = {}) {
  const res = await api(page, 'POST', `/api/boards/${boardId}/tasks`, {
    id: randomUUID(),
    columnId,
    position: nextPos(),
    title,
    ...extra,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

async function apiLabel(page, spaceId, name, extra = {}) {
  const res = await api(page, 'POST', `/api/spaces/${spaceId}/labels`, {
    id: randomUUID(),
    name,
    color: '#3b82f6',
    ...extra,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

const card = (page, title) => page.locator(`article.card[data-task="${title}"]`);
const row = (page, title) => page.locator(`tr[data-task="${title}"]`);
const labelsOfTask = async (title) =>
  (
    await sql(
      'SELECT l.name, l.parentId FROM `TaskLabel` tl JOIN `Label` l ON l.id = tl.labelId JOIN `Task` t ON t.id = tl.taskId WHERE t.title = ? AND t.deletedAt IS NULL ORDER BY l.name',
      [title],
    )
  ).map((r) => r.name);

/** Lifts a card with the mouse and drops it in the middle of another column's list of cards. */
async function drag(page, from, column) {
  const target = page.locator(`[data-cards="${column}"]`);
  const a = await from.boundingBox();
  const b = await target.boundingBox();
  const x = a.x + 40; // near the left edge: a card in the last column can reach past the window
  await page.mouse.move(x, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(x + 12, a.y + a.height / 2 + 12, { steps: 4 });
  await page.mouse.move(b.x + 60, b.y + Math.min(b.height / 2, 30), { steps: 20 });
  await page.mouse.up();
}

const taskColumn = async (title) =>
  (
    await sql(
      'SELECT c.name FROM `Task` t JOIN `BoardColumn` c ON c.id = t.columnId WHERE t.title = ? AND t.deletedAt IS NULL',
      [title],
    )
  )[0]?.name;

async function openLabels(page) {
  await page.click('[data-board-menu]');
  await page.click('[data-action=labels]');
  await page.waitForSelector('[data-new-label-name]');
}

async function typeLabel(page, name) {
  await page.fill('[data-new-label-name]', name);
  await page.click('[data-action=add-label]');
}

const waitUntil = async (fn, what, tries = 60) => {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.fail(what);
};

describe('labels, label columns and statuses', () => {
  test(
    'typing sprint:01 makes a two-part chip; a task keeps one label per sprint, also when it is changed offline',
    T,
    async () => {
      const owner = await account('Olga Labels');
      const team = await createTeam('Sprinters', owner);
      const board = await apiBoard(owner.page, team.spaceId);
      await apiTask(owner.page, board.id, board.columns['To do'], 'Ship it');
      await apiTask(owner.page, board.id, board.columns['To do'], 'Ship it later');

      await owner.page.goto(`${base}/app/b/${board.id}`);
      await owner.page.waitForSelector('[data-board-page]');
      await openLabels(owner.page);
      await typeLabel(owner.page, 'sprint:01'); // makes "sprint" first, then "01" under it
      await owner.page.locator('[data-label-row="sprint:01"]').waitFor();
      await typeLabel(owner.page, 'sprint:02'); // "sprint" exists now
      await owner.page.locator('[data-label-row="sprint:02"]').waitFor();
      const kids = await sql(
        "SELECT name, parentId FROM `Label` WHERE name IN ('01', '02') AND spaceId = ?",
        [team.spaceId],
      );
      const [parent] = await sql(
        "SELECT id FROM `Label` WHERE name = 'sprint' AND spaceId = ? AND parentId IS NULL",
        [team.spaceId],
      );
      assert.equal(kids.length, 2);
      assert.ok(kids.every((k) => k.parentId === parent.id));
      // the chip is in two parts and reads "sprint: 01"
      const chip = owner.page.locator('[data-label-row="sprint:01"] app-label-chip [role=img]');
      assert.equal(await chip.getAttribute('aria-label'), 'sprint: 01');
      assert.equal(await chip.locator('.pn').innerText(), 'sprint');
      assert.equal(await chip.locator('.pv').innerText(), '01');
      await owner.page.keyboard.press('Escape');
      await owner.page.waitForSelector('mat-dialog-container', { state: 'detached' });

      // the drawer: picking sprint:02 on a task with sprint:01 swaps them and says so
      await owner.page.locator('article.card[data-task="Ship it"]').click();
      await owner.page.waitForSelector('[data-task-drawer]');
      await owner.page.click('[data-action=label-menu]');
      await owner.page.click('[data-label-option="sprint:01"]');
      await owner.page.locator('[data-task-drawer] [data-label="sprint:01"]').waitFor();
      await owner.page.click('[data-action=label-menu]');
      await owner.page.click('[data-label-option="sprint:02"]');
      await owner.page.locator('[data-task-drawer] [data-label="sprint:02"]').waitFor();
      assert.equal(
        await owner.page.locator('[data-task-drawer] [data-label="sprint:01"]').count(),
        0,
      );
      assert.match(await owner.page.locator('[data-replaces]').innerText(), /sprint:01/);
      await waitUntil(
        async () => (await labelsOfTask('Ship it')).join() === '02',
        'the server has only sprint:02',
      );
      await owner.page.keyboard.press('Escape');
      await owner.page.waitForSelector('[data-task-drawer]', { state: 'detached' });

      // offline: the second task gets sprint:01, then sprint:02 replaces it; the server stores one label after reconnecting
      await owner.ctx.setOffline(true);
      await owner.page.locator('article.card[data-task="Ship it later"]').click();
      await owner.page.waitForSelector('[data-task-drawer]');
      await owner.page.click('[data-action=label-menu]');
      await owner.page.click('[data-label-option="sprint:01"]');
      await owner.page.locator('[data-task-drawer] [data-label="sprint:01"]').waitFor();
      await owner.page.click('[data-action=label-menu]');
      await owner.page.click('[data-label-option="sprint:02"]');
      await owner.page.locator('[data-task-drawer] [data-label="sprint:02"]').waitFor();
      assert.equal(
        await owner.page.locator('[data-task-drawer] [data-label="sprint:01"]').count(),
        0,
      );
      assert.deepEqual(await labelsOfTask('Ship it later'), []); // nothing has reached the server yet
      await owner.ctx.setOffline(false);
      await owner.page.evaluate(() => dispatchEvent(new Event('online')));
      await waitUntil(
        async () => (await labelsOfTask('Ship it later')).join() === '02',
        'the offline change reached the server as one label',
        90,
      );

      assert.deepEqual(owner.problems, []);
      await owner.close();
    },
  );

  test(
    'custom colours and the Labels page: a custom hex shows on the card, the filter and the drawer and follows an edit on another device; usage counts; a project lists what it inherits; a member sees it read-only; a stranger gets "not found"',
    T,
    async () => {
      const owner = await account('Cora Colours');
      const member = await account('Mia Member');
      const stranger = await account('Sam Stranger');
      const team = await createTeam('Palette', owner);
      await joinTeam(team, member);
      const project = (
        await api(owner.page, 'POST', `/api/teams/${team.id}/projects`, { name: 'Brand site', position: nextPos() })
      ).body;
      assert.ok(project?.id, 'the project exists');
      const board = await apiBoard(owner.page, team.spaceId);
      const rgb = (hex) => {
        const n = parseInt(hex.slice(1), 16);
        return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
      };
      const bg = (loc) => loc.evaluate((el) => getComputedStyle(el).backgroundColor);

      // the page opens from the team page; the new-label form has the colour field with a live chip and a contrast warning
      await owner.page.goto(`${base}/app/t/${team.id}`);
      await owner.page.click('[data-action=labels-page]');
      await owner.page.waitForSelector('[data-space-board-settings]');
      await owner.page.locator('[data-crumbs]').getByText('Palette').waitFor();
      await owner.page.fill('[data-new-label-name]', 'brand');
      const hex = owner.page.locator('[data-new-label-colour] [data-color-hex]');
      await hex.fill('#fafafa');
      await owner.page.locator('[data-new-label-colour] [data-color-warning]').waitFor(); // nearly white: hard to see on a light card
      await hex.fill('not a colour');
      await owner.page.locator('[data-new-label-colour] [role=alert]').waitFor();
      await hex.fill('#2F6F9F');
      await owner.page.locator('[data-new-label-colour] [data-color-warning]').waitFor({ state: 'detached' });
      assert.equal(await bg(owner.page.locator('[data-new-label-colour] [data-color-preview] .chip')), rgb('#2f6f9f'));
      await owner.page.click('[data-action=add-label]');
      await owner.page.locator('[data-label-row="brand"]').waitFor();
      const [stored] = await sql("SELECT color FROM `Label` WHERE name = 'brand' AND spaceId = ?", [team.spaceId]);
      assert.equal(stored.color, '#2f6f9f'); // stored in lower case

      // two tasks carry it: the usage count on the page says so, and so do the card, the filter and the drawer
      const brand = (await sql("SELECT id FROM `Label` WHERE name = 'brand' AND spaceId = ?", [team.spaceId]))[0];
      await apiTask(owner.page, board.id, board.columns['To do'], 'Logo', { labelIds: [brand.id] });
      await apiTask(owner.page, board.id, board.columns['To do'], 'Banner', { labelIds: [brand.id] });
      await apiTask(owner.page, board.id, board.columns['To do'], 'Plain');
      // the count is of the tasks this device has: open the board so it holds them
      await owner.page.goto(`${base}/app/b/${board.id}`);
      await owner.page.waitForSelector('[data-board-page]');
      await member.page.goto(`${base}/app/b/${board.id}`);
      await member.page.waitForSelector('[data-board-page]');
      const chipOf = (page) => card(page, 'Logo').locator('app-label-chip .lab');
      assert.equal(await bg(chipOf(owner.page)), rgb('#2f6f9f'));
      assert.equal(await bg(chipOf(member.page)), rgb('#2f6f9f'));
      await owner.page.locator('[data-filter-label] option', { hasText: 'brand' }).waitFor({ state: 'attached' });
      await card(owner.page, 'Logo').click();
      await owner.page.waitForSelector('[data-task-drawer]');
      assert.equal(await bg(owner.page.locator('[data-task-drawer] [data-label="brand"]')), rgb('#2f6f9f'));
      await owner.page.click('[data-action=close-task]');
      await owner.page.waitForSelector('[data-task-drawer]', { state: 'detached' });

      // an edit of the colour on the page reaches the other device
      await owner.page.goto(`${base}/app/t/${team.id}/labels`);
      await owner.page.waitForSelector('[data-labels-tab]');
      assert.equal(await owner.page.locator('[data-label-row="brand"] [data-usage]').getAttribute('data-usage'), '2');
      await owner.page.click('[data-label-row="brand"] [data-action=label-colour]');
      await owner.page.locator('[data-label-colour-row] [data-color-hex]').fill('#112233');
      await waitUntil(async () => (await sql("SELECT color FROM `Label` WHERE id = ?", [brand.id]))[0].color === '#112233', 'the server has the new colour');
      await waitUntil(async () => (await bg(chipOf(member.page))) === rgb('#112233'), 'the other device shows the new colour', 90);
      // searching narrows the list
      await owner.page.fill('[data-labels-search]', 'zzz');
      await owner.page.locator('[data-labels-empty]').waitFor();
      await owner.page.fill('[data-labels-search]', 'bra');
      await owner.page.locator('[data-label-row="brand"]').waitFor();

      // deleting a parent still says how much it touches
      const made = await apiLabel(owner.page, team.spaceId, 'sprint');
      const kid = await apiLabel(owner.page, team.spaceId, '01', { parentId: made.id });
      await apiTask(owner.page, board.id, board.columns['To do'], 'Planned', { labelIds: [kid.id] });
      await owner.page.reload();
      await owner.page.waitForSelector('[data-labels-tab]');
      await owner.page.fill('[data-labels-search]', 'sprint');
      await owner.page.locator('[data-label-row="sprint"] [data-action=delete-label]').click();
      await owner.page.waitForSelector('mat-dialog-container');
      assert.match(await owner.page.locator('mat-dialog-container').innerText(), /1 sub-labels/);
      await owner.page.click('mat-dialog-container mat-dialog-actions button:first-child'); // Cancel
      await owner.page.waitForSelector('mat-dialog-container', { state: 'detached' });

      // the project page lists what the team shares, read-only, with a way back
      await owner.page.goto(`${base}/app/t/${team.id}/p/${project.id}/labels`);
      await owner.page.waitForSelector('[data-labels-tab]');
      await owner.page.locator('[data-inherited-from="Palette"] [data-inherited-label="brand"]').waitFor();
      assert.equal(await owner.page.locator('[data-inherited-from] [data-new-label-name]').count(), 0);
      await owner.page.click('[data-inherited-from="Palette"] [data-action=open-origin]');
      await owner.page.waitForURL(new RegExp(`/app/t/${team.id}/labels`));

      // a member without Manage labels sees it all read-only
      await member.page.goto(`${base}/app/t/${team.id}/labels`);
      await member.page.locator('[data-labels-readonly]').waitFor();
      await member.page.locator('[data-label-row="brand"]').waitFor();
      for (const hidden of ['[data-new-label-name]', '[data-action=label-colour]', '[data-color-field]', '[data-action=delete-label]'])
        assert.equal(await member.page.locator(hidden).count(), 0, hidden);

      // a person who cannot see the space gets the same "not found" as any hidden page
      await stranger.page.goto(`${base}/app/t/${team.id}/labels`);
      await stranger.page.locator('app-not-found').waitFor({ timeout: 15_000 });

      assert.deepEqual(owner.problems, []);
      assert.deepEqual(member.problems, []);
      assert.deepEqual(stranger.problems, []);
      await owner.close();
      await member.close();
      await stranger.close();
    },
  );

  test(
    'label columns: dragging a card into one adds its label, out removes it, a label added in the drawer moves the card, the same offline; a member sees the link but has no handles',
    T,
    async () => {
      const owner = await account('Lena Columns');
      const member = await account('Max Viewer');
      const team = await createTeam('Columnists', owner);
      await joinTeam(team, member);
      const board = await apiBoard(owner.page, team.spaceId);
      const bug = await apiLabel(owner.page, team.spaceId, 'bug', { color: '#ef4444' });
      await apiLabel(owner.page, team.spaceId, 'urgent', { color: '#eab308' });
      const detail = (await api(owner.page, 'GET', `/api/boards/${board.id}`)).body;
      const made = await api(owner.page, 'POST', `/api/boards/${board.id}/columns`, {
        id: randomUUID(),
        name: 'Bugs',
        position: positionBetween(detail.columns.at(-1).position, null),
        labelId: bug.id,
      });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      await apiTask(owner.page, board.id, board.columns['To do'], 'Alpha');
      await apiTask(owner.page, board.id, board.columns['To do'], 'Beta', { labelIds: [bug.id] });

      await owner.page.goto(`${base}/app/b/${board.id}`);
      await owner.page.waitForSelector('[data-board-page]');
      // a card created with the label sits in the column of the label
      await owner.page.locator('[data-column="Bugs"] article.card[data-task="Beta"]').waitFor();
      await owner.page.locator('[data-column="Bugs"] [data-column-link]').waitFor();

      // into the column: the label is added
      await drag(owner.page, card(owner.page, 'Alpha'), 'Bugs');
      await waitUntil(async () => (await labelsOfTask('Alpha')).join() === 'bug', 'Alpha got the label bug');
      await owner.page.locator('[data-column="Bugs"] article.card[data-task="Alpha"] app-label-chip').waitFor();
      // out of it: the label goes
      await drag(owner.page, card(owner.page, 'Alpha'), 'Doing');
      await waitUntil(async () => (await labelsOfTask('Alpha')).length === 0, 'Alpha lost the label bug');
      await owner.page.locator('[data-column="Doing"] article.card[data-task="Alpha"]').waitFor();

      // the drawer: adding the label moves the card into the column (at the end)
      await card(owner.page, 'Alpha').click();
      await owner.page.waitForSelector('[data-task-drawer]');
      await owner.page.click('[data-action=label-menu]');
      await owner.page.click('[data-label-option="bug"]');
      await owner.page.locator('[data-task-drawer] [data-label="bug"]').waitFor();
      await owner.page.click('[data-action=close-task]');
      await owner.page.waitForSelector('[data-task-drawer]', { state: 'detached' });
      await owner.page.locator('[data-column="Bugs"] article.card[data-task="Alpha"]').waitFor();
      await waitUntil(
        async () => (await taskColumn('Alpha')) === 'Bugs',
        'the server put Alpha in Bugs',
      );
      // the history says it was done by a column move or by the label, not by a person typing it
      // a second device sees it live, without any handle or menu
      await member.page.goto(`${base}/app/b/${board.id}`);
      await member.page.waitForSelector('[data-board-page]');
      await member.page.locator('[data-column="Bugs"] article.card[data-task="Alpha"]').waitFor();
      await member.page.locator('[data-column="Bugs"] [data-column-link]').waitFor();
      assert.equal(await member.page.locator('[data-column-handle]').count(), 0);
      assert.equal(await member.page.locator('[data-column-menu]').count(), 0);
      assert.equal(await member.page.locator('[data-action=add-column]').count(), 0);

      // offline: Beta leaves Bugs; the label goes locally at once and on the server after reconnecting
      await owner.ctx.setOffline(true);
      await drag(owner.page, card(owner.page, 'Beta'), 'Doing');
      await owner.page.locator('[data-column="Doing"] article.card[data-task="Beta"]').waitFor();
      assert.equal(await card(owner.page, 'Beta').locator('app-label-chip').count(), 0);
      assert.deepEqual(await labelsOfTask('Beta'), ['bug']); // nothing has reached the server yet
      await owner.ctx.setOffline(false);
      await owner.page.evaluate(() => dispatchEvent(new Event('online')));
      await waitUntil(
        async () => (await labelsOfTask('Beta')).length === 0 && (await taskColumn('Beta')) === 'Doing',
        'the offline move reached the server with the label removed',
        90,
      );
      await member.page
        .locator('[data-column="Doing"] article.card[data-task="Beta"]')
        .waitFor({ timeout: 30_000 });

      assert.deepEqual(owner.problems, []);
      assert.deepEqual(member.problems, []);
      await owner.close();
      await member.close();
    },
  );

  test(
    'columns: reorder from the menu, with the keyboard and by dragging; add one from a label; unlink it; a second device follows',
    T,
    async () => {
      const owner = await account('Oscar Order');
      const other = await account('Ines Other');
      const team = await createTeam('Orderers', owner);
      await joinTeam(team, other);
      const board = await apiBoard(owner.page, team.spaceId);
      await apiLabel(owner.page, team.spaceId, 'urgent', { color: '#eab308' });
      await owner.page.goto(`${base}/app/b/${board.id}`);
      await other.page.goto(`${base}/app/b/${board.id}`);
      for (const p of [owner.page, other.page]) await p.waitForSelector('[data-board-page]');
      const order = (page) =>
        page
          .locator('[data-column]')
          .evaluateAll((els) => els.map((e) => e.getAttribute('data-column')));
      assert.deepEqual(await order(owner.page), ['To do', 'Doing', 'Done']);
      const serverOrder = async () =>
        (
          await sql(
            'SELECT name FROM `BoardColumn` WHERE boardId = ? AND deletedAt IS NULL ORDER BY position',
            [board.id],
          )
        )
          .map((r) => r.name)
          .join();

      // the menu: Doing one place to the right
      await owner.page.click('[data-column="Doing"] [data-column-menu]');
      await owner.page.click('[data-action=column-right]');
      await waitUntil(async () => (await order(owner.page)).join() === 'To do,Done,Doing', 'menu move');
      await waitUntil(async () => (await serverOrder()) === 'To do,Done,Doing', 'server has the order');
      await waitUntil(
        async () => (await order(other.page)).join() === 'To do,Done,Doing',
        'the other device follows',
        90,
      );
      // the first column has no "move left" and the second device has no handle
      await owner.page.click('[data-column="To do"] [data-column-menu]');
      assert.equal(await owner.page.locator('[data-action=column-left]').isDisabled(), true);
      await owner.page.keyboard.press('Escape');
      assert.equal(await other.page.locator('[data-column-handle]').count(), 0);

      // the keyboard: Alt+ArrowLeft on the handle of Doing puts it back before Done
      await owner.page.locator('[data-column="Doing"] [data-column-handle]').focus();
      await owner.page.keyboard.press('Alt+ArrowLeft');
      await waitUntil(async () => (await order(owner.page)).join() === 'To do,Doing,Done', 'keyboard move');
      await waitUntil(async () => (await serverOrder()) === 'To do,Doing,Done', 'server has it again');

      // dragging the handle: Done to the front
      const h = await owner.page.locator('[data-column="Done"] [data-column-handle]').boundingBox();
      const t = await owner.page.locator('[data-column="To do"]').boundingBox();
      await owner.page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
      await owner.page.mouse.down();
      await owner.page.mouse.move(h.x - 20, h.y + h.height / 2, { steps: 4 });
      await owner.page.mouse.move(t.x + 40, t.y + 20, { steps: 25 });
      await owner.page.mouse.up();
      await waitUntil(async () => (await serverOrder()) === 'Done,To do,Doing', 'drag order on the server');
      await waitUntil(async () => (await order(owner.page)).join() === 'Done,To do,Doing', 'drag order shown');

      // a new column from a label: it takes the label's name and is linked to it
      await owner.page.click('[data-action=add-column]');
      await owner.page.click('[data-action=add-from-label]');
      await owner.page.click('[data-pick-label="urgent"]');
      await owner.page.click('[data-action=save-column]');
      await owner.page.locator('[data-column="urgent"][data-linked-label="urgent"]').waitFor();
      const [urgent] = await sql(
        'SELECT c.labelId, l.name FROM `BoardColumn` c JOIN `Label` l ON l.id = c.labelId WHERE c.boardId = ? AND c.name = ? AND c.deletedAt IS NULL',
        [board.id, 'urgent'],
      );
      assert.equal(urgent.name, 'urgent');
      await other.page.locator('[data-column="urgent"] [data-column-link]').waitFor({ timeout: 30_000 });
      // the label has a column now: it is not offered again
      await owner.page.click('[data-action=add-column]');
      await owner.page.click('[data-action=add-from-label]');
      await owner.page.locator('[data-no-free-labels]').waitFor();
      await owner.page.keyboard.press('Escape');
      await owner.page.waitForSelector('mat-dialog-container', { state: 'detached' });

      // unlinking leaves a plain column
      await owner.page.click('[data-column="urgent"] [data-column-menu]');
      await owner.page.click('[data-action=column-unlink]');
      await waitUntil(
        async () =>
          (
            await sql(
              'SELECT labelId FROM `BoardColumn` WHERE boardId = ? AND name = ? AND deletedAt IS NULL',
              [board.id, 'urgent'],
            )
          )[0].labelId === null,
        'the column is unlinked on the server',
      );
      await owner.page.locator('[data-column="urgent"] [data-column-link]').waitFor({ state: 'detached' });

      assert.deepEqual(owner.problems, []);
      assert.deepEqual(other.problems, []);
      await owner.close();
      await other.close();
    },
  );

  test(
    'default statuses: a team sets them, new boards start with them, a project inherits them, "apply" adds the missing ones to old boards',
    T,
    async () => {
      const owner = await account('Sia Statuses');
      const team = await createTeam('Statusers', owner);
      const oldBoard = await apiBoard(owner.page, team.spaceId, 'Old board');
      const project = (
        await api(owner.page, 'POST', `/api/teams/${team.id}/projects`, {
          name: 'Website',
          position: nextPos(),
        })
      ).body;
      assert.ok(project?.id, 'the project exists');

      await owner.page.goto(`${base}/app/t/${team.id}`);
      await owner.page.click('[data-action=statuses-page]');
      await owner.page.waitForSelector('[data-space-board-settings]');
      await owner.page.locator('[data-status-empty]').waitFor();
      for (const [name, kind] of [['Backlog', 'todo'], ['Review', 'doing']]) {
        await owner.page.fill('[data-new-status-name]', name);
        await owner.page.selectOption('.add select', kind);
        await owner.page.click('[data-action=add-status]');
        await owner.page.locator(`[data-status="${name}"]`).waitFor();
      }

      // a new board of the team, and of the project (which has no statuses of its own), start with them
      const fresh = await api(owner.page, 'POST', `/api/spaces/${team.spaceId}/boards`, {
        id: randomUUID(),
        name: 'Fresh',
        position: nextPos(),
      });
      assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
      const inherited = await api(owner.page, 'POST', `/api/spaces/${project.spaceId}/boards`, {
        id: randomUUID(),
        name: 'Site board',
        position: nextPos(),
      });
      assert.equal(inherited.status, 201, JSON.stringify(inherited.body));
      const namesOf = async (id) =>
        (
          await sql(
            'SELECT name FROM `BoardColumn` WHERE boardId = ? AND deletedAt IS NULL ORDER BY position',
            [id],
          )
        )
          .map((r) => r.name)
          .join();
      assert.equal(await namesOf(fresh.body.id), 'Backlog,Review');
      assert.equal(await namesOf(inherited.body.id), 'Backlog,Review');
      // the project page says where its statuses come from
      await owner.page.goto(`${base}/app/t/${team.id}/p/${project.id}/labels?show=statuses`);
      await owner.page.locator('[data-status-inherited]').waitFor();

      // the old board keeps its columns until "apply": a dry run says how much, then the run adds Backlog and Review
      assert.equal(await namesOf(oldBoard.id), 'To do,Doing,Done');
      await owner.page.goto(`${base}/app/t/${team.id}/labels?show=statuses`);
      await owner.page.click('[data-action=apply-statuses]');
      await owner.page.waitForSelector('mat-dialog-container');
      assert.equal(await namesOf(oldBoard.id), 'To do,Doing,Done'); // the dry run changed nothing
      await owner.page.click('mat-dialog-container mat-dialog-actions button:last-child');
      await waitUntil(
        async () => (await namesOf(oldBoard.id)).split(',').length === 5,
        'Backlog and Review were added to the old board',
      );
      const after = (await namesOf(oldBoard.id)).split(',');
      assert.ok(after.includes('Backlog') && after.includes('Review'));
      // a second run has nothing to add
      await owner.page.click('[data-action=apply-statuses]');
      await owner.page.locator('mat-dialog-container').waitFor({ state: 'detached' }).catch(() => undefined);
      assert.equal((await namesOf(oldBoard.id)).split(',').length, 5);

      // an old address with ?tab= still opens the board, with every card
      await apiTask(owner.page, oldBoard.id, oldBoard.columns['To do'], 'Still here');
      await owner.page.goto(`${base}/app/b/${oldBoard.id}?tab=${randomUUID()}`);
      await owner.page.waitForSelector('[data-board-page]');
      await card(owner.page, 'Still here').waitFor();
      assert.equal(await owner.page.locator('[data-tabs]').count(), 0);

      assert.deepEqual(owner.problems, []);
      await owner.close();
    },
  );
});
