// End-to-end: sub-labels (sprint:01), one label per family and the shared label tabs of a board (phase 19).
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

describe('sub-labels and board tabs', () => {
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
    'shared tabs: a manager adds and orders them, a member sees the same and cannot change them; tab and sub-tabs filter the board and the list; the address restores the tab',
    T,
    async () => {
      const owner = await account('Tabitha Owner');
      const member = await account('Max Member');
      const team = await createTeam('Tabbers', owner);
      await joinTeam(team, member);
      const board = await apiBoard(owner.page, team.spaceId);
      const sprint = await apiLabel(owner.page, team.spaceId, 'sprint');
      const s1 = await apiLabel(owner.page, team.spaceId, '01', { parentId: sprint.id });
      const s2 = await apiLabel(owner.page, team.spaceId, '02', { parentId: sprint.id });
      const bug = await apiLabel(owner.page, team.spaceId, 'bug', { color: '#ef4444' });
      await apiTask(owner.page, board.id, board.columns['To do'], 'One', { labelIds: [s1.id] });
      await apiTask(owner.page, board.id, board.columns['Doing'], 'Two', { labelIds: [s2.id] });
      await apiTask(owner.page, board.id, board.columns['To do'], 'Three', { labelIds: [bug.id] });
      await apiTask(owner.page, board.id, board.columns['To do'], 'Four');

      await owner.page.goto(`${base}/app/b/${board.id}`);
      await member.page.goto(`${base}/app/b/${board.id}`);
      for (const p of [owner.page, member.page]) await p.waitForSelector('[data-board-page]');
      // nobody has a tab yet: the member sees no strip, the manager gets "Add tab"
      assert.equal(await member.page.locator('[data-tabs]').count(), 0);

      // the manager adds a tab for the parent label sprint, then one for bug
      await owner.page.click('[data-action=add-tab]');
      await owner.page.click('[data-pick-label="sprint"]');
      await owner.page.locator('[data-tab="sprint"]').waitFor();
      await owner.page.click('[data-action=add-tab]');
      assert.equal(await owner.page.locator('[data-pick-label="sprint"]').count(), 0); // already a tab
      await owner.page.click('[data-pick-label="bug"]');
      await owner.page.locator('[data-tab="bug"]').waitFor();
      const order = (page) =>
        page
          .locator('[data-tabs] [data-tab-id]')
          .evaluateAll((els) => els.map((e) => e.getAttribute('data-tab')));
      assert.deepEqual(await order(owner.page), ['sprint', 'bug']);

      // the member sees the same tabs live, and cannot add or manage them
      await member.page.locator('[data-tab="bug"]').waitFor({ timeout: 30_000 });
      assert.deepEqual(await order(member.page), ['sprint', 'bug']);
      assert.equal(await member.page.locator('[data-action=add-tab]').count(), 0);
      assert.equal(await member.page.locator('[data-tab-menu]').count(), 0);

      // the sprint tab: only tasks that carry a sprint; sub-tabs All, 01, 02, None
      await member.page.click('[data-tab="sprint"]');
      for (const name of ['all', '01', '02', 'none'])
        await member.page.locator(`[data-sub-tab="${name}"]`).waitFor();
      const shown = async (page) =>
        (
          await page
            .locator('article.card')
            .evaluateAll((els) => els.map((e) => e.getAttribute('data-task')))
        ).sort();
      assert.deepEqual(await shown(member.page), ['One', 'Two']);
      await member.page.click('[data-sub-tab="01"]');
      assert.deepEqual(await shown(member.page), ['One']);
      await member.page.click('[data-sub-tab="none"]');
      assert.deepEqual(await shown(member.page), ['Four', 'Three']);
      // the address holds the tab, the reload restores it
      const sprintId = sprint.id;
      assert.match(member.page.url(), new RegExp(`tab=${sprintId}`));
      assert.match(member.page.url(), /sub=none/);
      await member.page.reload();
      await member.page.waitForSelector('[data-board-page]');
      await member.page.locator('[data-tab="sprint"][aria-current=true]').waitFor();
      await member.page.locator('[data-sub-tab="none"][aria-current=true]').waitFor();
      assert.deepEqual(await shown(member.page), ['Four', 'Three']);
      // ... and the list view obeys the same tab and sub-tab, combined with the filter bar
      await member.page.click('[data-view=list]');
      await member.page.locator('[data-list]').waitFor();
      const listed = async (page) =>
        (
          await page
            .locator('tr[data-task]')
            .evaluateAll((els) => els.map((e) => e.getAttribute('data-task')))
        ).sort();
      assert.deepEqual(await listed(member.page), ['Four', 'Three']);
      await member.page.click('[data-sub-tab="02"]');
      assert.deepEqual(await listed(member.page), ['Two']);
      await member.page.fill('[data-filter-text]', 'nothing like it');
      assert.deepEqual(await listed(member.page), []);
      await member.page.fill('[data-filter-text]', '');
      // grouping the list by the label family
      await member.page.click('[data-tab="sprint"]');
      await member.page.selectOption('[data-group-by]', 'family');
      await member.page.locator('[data-group="sprint:01"]').waitFor();
      await member.page.locator('[data-group="sprint:02"]').waitFor();
      await member.page.click('[data-view=board]');

      // the tab of a single sub-label shows only its tasks, with no sub-tabs
      await owner.page.click('[data-action=add-tab]');
      await owner.page.click('[data-pick-label="sprint:02"]');
      await owner.page.locator('[data-tab="sprint:02"]').waitFor();
      assert.equal(await owner.page.locator('[data-subtabs]').count(), 0);
      assert.deepEqual(await shown(owner.page), ['Two']);

      // the manager moves "bug" to the front: the member's strip follows
      await owner.page
        .locator('[data-tab-id]', { hasText: 'bug' })
        .locator('xpath=following-sibling::button[@data-tab-menu]')
        .click();
      await owner.page.click('[data-action=tab-left]');
      await waitUntil(
        async () => (await order(owner.page)).join() === 'bug,sprint,sprint:02',
        'the tabs are in the new order for the manager',
      );
      await waitUntil(
        async () => (await order(member.page)).join() === 'bug,sprint,sprint:02',
        'the second device shows the new order',
        90,
      );
      const server = await sql(
        'SELECT l.name FROM `BoardTab` bt JOIN `Label` l ON l.id = bt.labelId WHERE bt.boardId = ? AND bt.deletedAt IS NULL',
        [board.id],
      );
      assert.equal(server.length, 3);

      // removing a tab: gone for both
      await owner.page
        .locator('[data-tab-id]', { hasText: 'sprint:02' })
        .locator('xpath=following-sibling::button[@data-tab-menu]')
        .click();
      await owner.page.click('[data-action=tab-remove]');
      await owner.page.locator('[data-tab="sprint:02"]').waitFor({ state: 'detached' });
      await member.page
        .locator('[data-tab="sprint:02"]')
        .waitFor({ state: 'detached', timeout: 30_000 });

      assert.deepEqual(owner.problems, []);
      assert.deepEqual(member.problems, []);
      await owner.close();
      await member.close();
    },
  );
});
