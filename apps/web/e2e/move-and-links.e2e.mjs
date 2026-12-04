// End-to-end: phase 23 fixes. "Move to…" lists the folders of the item's own space, and a link in a task description saves.
//   npm run e2e          (needs `docker compose up -d mysql mailpit` and a build)
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { positionBetween } from '@os-planner/shared';
import { launch, login, register, sql, startStack, uniqueEmail, verify } from './harness.mjs';

const T = { timeout: 300_000 };
const ADMIN_EMAIL = uniqueEmail('moveadmin');

let stack;
let browser;
let base;
let adminOnce;
let lastPos = null;
const nextPos = () => (lastPos = positionBetween(lastPos, null));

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
  page.on('console', (m) => /Content Security Policy|violates the following/i.test(m.text()) && problems.push(m.text().slice(0, 200)));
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
  const [row] = await sql('SELECT t.id, s.id AS spaceId FROM `Team` t JOIN `Space` s ON s.teamId = t.id WHERE t.name = ?', [name]);
  return { id: row.id, spaceId: row.spaceId };
}

/** Calls the API as the signed-in person of that page. */
async function api(page, method, path, body) {
  return page.evaluate(
    async ([m, p, b]) => {
      const refresh = await fetch('/api/auth/refresh', { method: 'POST', headers: { 'X-Requested-With': 'os_planner' } });
      const { accessToken } = await refresh.json();
      const res = await fetch(p, { method: m, headers: { Authorization: `Bearer ${accessToken}`, ...(b ? { 'Content-Type': 'application/json' } : {}) }, body: b ? JSON.stringify(b) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    [method, path, body ?? null],
  );
}

const ok = (res, status = 201) => (assert.equal(res.status, status, JSON.stringify(res.body)), res.body);

/** A notebook through the API: `{ id, general }` (its first folder). */
async function notebook(page, name, spaceId) {
  const id = randomUUID();
  ok(await api(page, 'POST', '/api/notebooks', { id, name, position: 'a0', ...(spaceId ? { spaceId } : {}) }));
  const tree = await api(page, 'GET', `/api/notebooks/${id}/tree`);
  return { id, general: tree.body.categories[0].id };
}
async function folder(page, notebookId, name, parentId = null) {
  const id = randomUUID();
  ok(await api(page, 'POST', '/api/categories', { id, notebookId, parentId, name, position: nextPos() }));
  return id;
}
async function pageIn(page, categoryId, title) {
  const id = randomUUID();
  ok(await api(page, 'POST', '/api/pages', { id, categoryId, title, position: nextPos() }));
  return id;
}

/** Opens "Move to…" from the context menu of a row. */
async function openMove(page, row) {
  await row.click({ button: 'right' });
  await page.locator('button[mat-menu-item]', { hasText: /^\s*drive_file_move\s*Move to…/ }).click();
  await page.waitForSelector('app-move-dialog');
}
const pageRow = (page, title) => page.locator('app-tree-category .row.page', { hasText: title });
const folderRow = (page, name) => page.locator('app-tree-category > .row', { hasText: name }).first();
const options = async (page) => (await page.locator('app-move-dialog .nb, app-move-dialog [role=option]').allInnerTexts()).map((t) => t.replace(/^\s*(folder|book)\s*/, '').split('\n')[0].trim());
const enabled = (page) => page.locator('app-move-dialog [role=option]:not([disabled])');

describe('phase 23: fixes', () => {
  test('Move to… in a team notebook lists the team folders; a folder goes to the top level; the other device sees both', T, async () => {
    const owner = await account('Tess Team');
    const team = await createTeam('Movers', owner);
    const nb = await notebook(owner.page, 'Handbook', team.spaceId);
    const archive = await folder(owner.page, nb.id, 'Archive');
    const sub = await folder(owner.page, nb.id, 'Sub', archive);
    const pid = await pageIn(owner.page, nb.general, 'Policy');

    // the same person on a second device
    const second = await device();
    await login(second.page, base, owner.email);
    await second.page.goto(`${base}/app/t/${team.id}`);
    await second.page.waitForSelector('[data-notebook="Handbook"]');

    await owner.page.goto(`${base}/app/t/${team.id}`);
    await owner.page.waitForSelector('[data-notebook="Handbook"]');
    await owner.page.waitForSelector('app-tree-category');
    await pageRow(owner.page, 'Policy').waitFor();

    // the page: the team's folders are listed (the person has no personal notebook at all)
    await openMove(owner.page, pageRow(owner.page, 'Policy'));
    const listed = await options(owner.page);
    assert.ok(listed.includes('Handbook') && listed.includes('Archive') && listed.includes('Sub'), `listed: ${listed}`);
    // the current folder is greyed out, the others can be picked
    assert.equal(await owner.page.locator('app-move-dialog [role=option][disabled]', { hasText: 'General' }).count(), 1);
    await owner.page.locator('app-move-dialog [role=option]', { hasText: 'Archive' }).click();
    await owner.page.waitForSelector('app-move-dialog', { state: 'detached' });
    await owner.page.waitForFunction(async () => (await fetch('/api/health')).ok);
    await (async () => {
      for (let i = 0; i < 40; i++) {
        if ((await sql('SELECT categoryId FROM `Page` WHERE id = ?', [pid]))[0].categoryId === archive) return;
        await owner.page.waitForTimeout(500);
      }
      assert.fail('the page did not move');
    })();

    // the other device sees it under Archive after it syncs
    await second.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await second.page.locator('app-tree-category:has(> .row:has-text("Archive")) > .row.page', { hasText: 'Policy' }).waitFor({ timeout: 40_000 });

    // a sub-folder goes to the top level of its notebook through the notebook row
    const subRow = folderRow(owner.page, 'Sub');
    await subRow.waitFor();
    await openMove(owner.page, subRow);
    const topRow = owner.page.locator(`app-move-dialog [role=option][data-notebook="${nb.id}"]`);
    assert.equal(await topRow.isDisabled(), false);
    await topRow.click();
    await owner.page.waitForSelector('app-move-dialog', { state: 'detached' });
    for (let i = 0; ; i++) {
      if ((await sql('SELECT parentId FROM `Category` WHERE id = ?', [sub]))[0].parentId === null) break;
      assert.ok(i < 40, 'the folder did not reach the top level');
      await owner.page.waitForTimeout(500);
    }

    assert.deepEqual(owner.problems, []);
    await second.close();
    await owner.close();
  });

  test('nothing to move to shows a message; a shared notebook lists only its own folders', T, async () => {
    const alice = await account('Alice Alone');
    const ben = await account('Ben Borrower');

    // alice: one folder, one page: there is nowhere else to go
    const solo = await notebook(alice.page, 'Solo');
    await pageIn(alice.page, solo.general, 'Lonely');
    await alice.page.reload();
    await alice.page.waitForSelector('[data-notebook="Solo"]');
    await pageRow(alice.page, 'Lonely').waitFor({ timeout: 40_000 });
    await openMove(alice.page, pageRow(alice.page, 'Lonely'));
    await alice.page.locator('app-move-dialog [role=status]').waitFor();
    assert.equal(await enabled(alice.page).count(), 0);
    await alice.page.locator('app-move-dialog button[mat-dialog-close]').click();
    await alice.page.waitForSelector('app-move-dialog', { state: 'detached' });

    // a notebook alice shares with ben (edit): ben's own folders are not offered, the shared notebook's are
    const shared = await notebook(alice.page, 'Shared bits');
    await folder(alice.page, shared.id, 'Extra');
    await pageIn(alice.page, shared.general, 'Common');
    // people can only share with someone they have a team with
    const team = await createTeam('Sharers', alice);
    await sql('INSERT INTO `TeamMember` (teamId, userId, joinedAt) VALUES (?, ?, NOW(3))', [team.id, ben.id]);
    ok(await api(alice.page, 'PUT', `/api/notebooks/${shared.id}/shares`, { userId: ben.id, access: 'edit' }), 200);
    const mine = await notebook(ben.page, 'Mine');
    await folder(ben.page, mine.id, 'MineOnly');

    await ben.page.goto(`${base}/app`);
    await ben.page.locator('[data-section="shared"]').waitFor({ timeout: 40_000 });
    const sharedTree = ben.page.locator('app-tree', { has: ben.page.locator('[data-section="shared"]') });
    const row = sharedTree.locator('app-tree-category .row.page', { hasText: 'Common' });
    await row.waitFor({ timeout: 40_000 });
    await openMove(ben.page, row);
    const listed = await options(ben.page);
    assert.ok(listed.includes('Shared bits') && listed.includes('Extra'), `listed: ${listed}`);
    assert.ok(!listed.includes('MineOnly') && !listed.includes('Mine'), `listed: ${listed}`);
    await ben.page.locator('app-move-dialog button[mat-dialog-close]').click();

    assert.deepEqual(alice.problems, []);
    assert.deepEqual(ben.problems, []);
    await alice.close();
    await ben.close();
  });

  test('a link in a task description is saved and survives a reload', T, async () => {
    const owner = await account('Lena Linker');
    const team = await createTeam('Linkers', owner);
    const boardId = randomUUID();
    ok(await api(owner.page, 'POST', `/api/spaces/${team.spaceId}/boards`, { id: boardId, name: 'Links', position: nextPos() }));
    const detail = (await api(owner.page, 'GET', `/api/boards/${boardId}`)).body;
    const todo = detail.columns.find((c) => c.name === 'To do').id;
    const taskId = randomUUID();
    ok(await api(owner.page, 'POST', `/api/boards/${boardId}/tasks`, { id: taskId, columnId: todo, position: nextPos(), title: 'Read the docs' }));

    await owner.page.goto(`${base}/app/b/${boardId}`);
    await owner.page.locator('article.card[data-task="Read the docs"]').click();
    await owner.page.waitForSelector('[data-task-drawer]');
    const editor = owner.page.locator('[data-task-description] .ProseMirror');
    await editor.click();
    await owner.page.keyboard.type('See https://example.com/a?b=1 now');
    assert.equal(await editor.locator('a[href="https://example.com/a?b=1"]').count(), 1);
    // leaving the field saves it: no "invalid description" message, and the server holds the link
    await owner.page.locator('[data-task-title]').click();
    for (let i = 0; ; i++) {
      const row = (await sql('SELECT description FROM `Task` WHERE id = ?', [taskId]))[0];
      const text = typeof row.description === 'string' ? row.description : JSON.stringify(row.description);
      if (text?.includes('https://example.com/a?b=1')) break;
      assert.ok(i < 40, 'the description was not saved');
      await owner.page.waitForTimeout(500);
    }
    assert.equal(await owner.page.locator('.mat-mdc-snack-bar-container').count(), 0);

    await owner.page.reload();
    await owner.page.waitForSelector('[data-task-drawer]');
    const link = owner.page.locator('[data-task-description] .ProseMirror a[href="https://example.com/a?b=1"]');
    await link.waitFor();
    assert.match((await link.getAttribute('rel')) ?? '', /noopener/);

    assert.deepEqual(owner.problems, []);
    await owner.close();
  });
});
