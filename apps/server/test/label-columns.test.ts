import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  baseOf,
  evenPositions,
  positionBetween,
  type ApplyStatusesResultDto,
  type BoardDetailDto,
  type ColumnDto,
  type LabelDto,
  type SpaceStatusDto,
  type SyncChangesDto,
  type SyncOpResult,
  type TaskDetailDto,
  type TaskDto,
} from '@os-planner/shared';
import { BOARD_LIMITS } from '@os-planner/shared/boards';
import { createTestApp, type TestApp } from './app.js';
import { signup, uuid, type Account } from './helpers.js';

// Phase 26: label columns (a column linked to a label), reordering columns, and the default statuses of a team or project.

const ADMIN_EMAIL = `label-columns-admin${Date.now()}@example.com`;
let t: TestApp;
let saved: string | undefined;
let admin: Account;
let owner: Account;
let member: Account;
let outsider: Account;

beforeAll(async () => {
  saved = process.env.ADMIN_EMAILS;
  process.env.ADMIN_EMAILS = ADMIN_EMAIL;
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
  if (saved === undefined) delete process.env.ADMIN_EMAILS;
  else process.env.ADMIN_EMAILS = saved;
});
beforeEach(async () => {
  await t.prisma.team.deleteMany();
  await t.prisma.quotaOverride.deleteMany();
  await t.prisma.user.deleteMany();
  admin = await signup(t, true, ADMIN_EMAIL);
  owner = await signup(t);
  member = await signup(t);
  outsider = await signup(t);
});

// ------------------------------------------------------------------ helpers

let lastPos: string | null = null;
const nextPos = (): string => (lastPos = positionBetween(lastPos, null));

interface Team {
  id: string;
  spaceId: string;
}
async function newTeam(members: Account[] = [member]): Promise<Team> {
  const res = await t.http.post('/api/admin/teams').set(admin.auth).send({ name: 'Planners', ownerEmail: owner.email });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  for (const m of members) await t.prisma.teamMember.create({ data: { teamId: res.body.id, userId: m.id } });
  const row = await t.prisma.team.findUniqueOrThrow({ where: { id: res.body.id } });
  return { id: row.id, spaceId: row.spaceId };
}
async function newProject(teamId: string, parentId: string | null = null): Promise<{ id: string; spaceId: string }> {
  const res = await t.http.post(`/api/teams/${teamId}/projects`).set(owner.auth).send({ name: 'Project', parentId, position: nextPos() });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
async function newBoard(who: Account, spaceId: string, body: object = {}): Promise<{ id: string; spaceId: string }> {
  const res = await t.http.post(`/api/spaces/${spaceId}/boards`).set(who.auth).send({ id: uuid(), name: 'Board', position: nextPos(), ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const detail = async (boardId: string, who: Account = owner): Promise<BoardDetailDto> => {
  const res = await t.http.get(`/api/boards/${boardId}`).set(who.auth);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const columnsOf = async (boardId: string): Promise<ColumnDto[]> => (await detail(boardId)).columns;
const kindCol = async (boardId: string, kind: string) => (await columnsOf(boardId)).find((c) => c.kind === kind)!;

async function newLabel(spaceId: string, name: string, extra: object = {}, who: Account = owner): Promise<LabelDto> {
  const res = await t.http.post(`/api/spaces/${spaceId}/labels`).set(who.auth).send({ id: uuid(), color: '#3366ff', name, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const addColumn = (who: Account, boardId: string, body: object) =>
  t.http.post(`/api/boards/${boardId}/columns`).set(who.auth).send({ id: uuid(), name: 'QA', position: nextPos(), ...body });
async function newColumn(boardId: string, body: object = {}): Promise<ColumnDto> {
  const res = await addColumn(owner, boardId, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const patchColumn = (id: string, body: object, who: Account = owner) => t.http.patch(`/api/columns/${id}`).set(who.auth).send(body);

const taskRes = (who: Account, boardId: string, columnId: string, body: object = {}) =>
  t.http.post(`/api/boards/${boardId}/tasks`).set(who.auth).send({ id: uuid(), columnId, position: nextPos(), title: 'Task', ...body });
async function newTask(boardId: string, columnId: string, body: object = {}): Promise<TaskDto> {
  const res = await taskRes(owner, boardId, columnId, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const patchTask = (id: string, body: object, who: Account = owner) => t.http.patch(`/api/tasks/${id}`).set(who.auth).send(body);
const moveTask = (id: string, columnId: string, body: object = {}, who: Account = owner) =>
  t.http.post(`/api/tasks/${id}/move`).set(who.auth).send({ columnId, position: nextPos(), ...body });
const getTask = async (id: string): Promise<TaskDetailDto> => (await t.http.get(`/api/tasks/${id}`).set(owner.auth)).body;
const labelsOf = async (id: string): Promise<string[]> => (await t.prisma.taskLabel.findMany({ where: { taskId: id } })).map((l) => l.labelId).sort();
const columnOf = async (id: string): Promise<string> => (await t.prisma.task.findUniqueOrThrow({ where: { id } })).columnId;
const batch = async (ops: object[], who: Account = owner): Promise<SyncOpResult[]> => {
  const res = await t.http.post('/api/sync/batch').set(who.auth).send({ ops });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.results;
};
const activity = async (id: string) => (await getTask(id)).activity;

/** A team with a board that has To do / Doing / Done and a `QA` column linked to the label `qa` (between Doing and Done). */
async function setup() {
  const team = await newTeam();
  const board = await newBoard(owner, team.spaceId);
  const qa = await newLabel(team.spaceId, 'qa');
  const bug = await newLabel(team.spaceId, 'bug');
  const cols = await columnsOf(board.id);
  const todo = cols.find((c) => c.kind === 'todo')!;
  const doing = cols.find((c) => c.kind === 'doing')!;
  const done = cols.find((c) => c.kind === 'done')!;
  const qaCol = await newColumn(board.id, { name: 'QA', labelId: qa.id, position: positionBetween(doing.position, done.position) });
  return { team, board, qa, bug, todo, doing, done, qaCol };
}

// ------------------------------------------------------------------ label columns

describe('linking a column to a label', () => {
  it('a new column linked to a label takes the cards that wear it; the labels of the other label columns come off', async () => {
    const team = await newTeam();
    const board = await newBoard(owner, team.spaceId);
    const qa = await newLabel(team.spaceId, 'qa');
    const rev = await newLabel(team.spaceId, 'rev');
    const todo = await kindCol(board.id, 'todo');
    const a = await newTask(board.id, todo.id, { labelIds: [qa.id] });
    const b = await newTask(board.id, todo.id, { labelIds: [qa.id] });
    const c = await newTask(board.id, todo.id);
    const col = await newColumn(board.id, { name: 'QA', labelId: qa.id });
    expect(col.labelId).toBe(qa.id);
    expect(await columnOf(a.id)).toBe(col.id);
    expect(await columnOf(b.id)).toBe(col.id);
    expect(await columnOf(c.id)).toBe(todo.id);
    // in the order they had, after what was already there
    const tasks = (await detail(board.id)).tasks.filter((x) => x.columnId === col.id).sort((x, y) => (x.position < y.position ? -1 : 1));
    expect(tasks.map((x) => x.id)).toEqual([a.id, b.id]);
    // a card in the QA column that also wears "rev" loses it when "rev" gets a column and the card goes there... check rule 1 through a move
    const revCol = await newColumn(board.id, { name: 'Review', labelId: rev.id });
    expect((await moveTask(a.id, revCol.id)).status).toBe(200);
    expect(await labelsOf(a.id)).toEqual([rev.id]);
  });

  it('PATCH links an existing column: cards that wear the label move in, cards already in it get the label, unlinking changes nothing', async () => {
    const { board, qa, doing, todo } = await setup();
    const label = await newLabel((await t.prisma.board.findUniqueOrThrow({ where: { id: board.id } })).spaceId, 'blocked');
    const wearing = await newTask(board.id, todo.id, { labelIds: [label.id] });
    const inside = await newTask(board.id, doing.id);
    const res = await patchColumn(doing.id, { labelId: label.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.labelId).toBe(label.id);
    expect(await columnOf(wearing.id)).toBe(doing.id);
    expect(await labelsOf(inside.id)).toEqual([label.id]); // the card that was already there wears the label now
    const log = await activity(inside.id);
    expect(log.find((a) => a.kind === 'labeled')?.data).toMatchObject({ viaColumn: true });
    // unlinking changes nothing
    expect((await patchColumn(doing.id, { labelId: null })).body.labelId).toBeNull();
    expect(await columnOf(wearing.id)).toBe(doing.id);
    expect(await labelsOf(wearing.id)).toEqual([label.id]);
    expect(qa.id).toBeTruthy();
  });

  it('a label links to at most one column of a board: 409 column_label_exists (create and patch)', async () => {
    const { board, qa, todo } = await setup();
    const again = await addColumn(owner, board.id, { name: 'Again', labelId: qa.id });
    expect(again.status).toBe(409);
    expect(again.body.message).toBe('column_label_exists');
    expect((await patchColumn(todo.id, { labelId: qa.id })).status).toBe(409);
    // linking the same label to the same column again is fine
    const qaCol = (await columnsOf(board.id)).find((c) => c.labelId === qa.id)!;
    expect((await patchColumn(qaCol.id, { labelId: qa.id, name: 'QA!' })).status).toBe(200);
  });

  it('the label must be usable in the board space (and a sub-label can be linked)', async () => {
    const team = await newTeam();
    const other = await newTeam([]);
    const board = await newBoard(owner, team.spaceId);
    const foreign = await newLabel(other.spaceId, 'foreign');
    const res = await addColumn(owner, board.id, { labelId: foreign.id });
    expect(res.status).toBe(422);
    const parent = await newLabel(team.spaceId, 'sprint');
    const kid = await newLabel(team.spaceId, '01', { parentId: parent.id });
    expect((await addColumn(owner, board.id, { name: 'S1', labelId: kid.id })).status).toBe(201);
  });

  it('needs MANAGE_BOARDS (403) and a board the person sees (404)', async () => {
    const { board, qa, todo } = await setup();
    const spare = await newLabel((await t.prisma.board.findUniqueOrThrow({ where: { id: board.id } })).spaceId, 'spare');
    expect((await addColumn(member, board.id, { labelId: spare.id })).status).toBe(403);
    expect((await patchColumn(todo.id, { labelId: spare.id }, member)).status).toBe(403);
    expect((await addColumn(outsider, board.id, { labelId: spare.id })).status).toBe(404);
    expect((await patchColumn(todo.id, { labelId: qa.id }, outsider)).status).toBe(404);
  });
});

describe('cards and label columns (REST)', () => {
  it('rule 1/2: moving into a label column adds its label, moving out takes it off; labels outside any column stay', async () => {
    const { board, qa, bug, todo, qaCol } = await setup();
    const task = await newTask(board.id, todo.id, { labelIds: [bug.id] });
    expect((await moveTask(task.id, qaCol.id)).status).toBe(200);
    expect(await labelsOf(task.id)).toEqual([bug.id, qa.id].sort());
    expect((await moveTask(task.id, todo.id)).status).toBe(200);
    expect(await labelsOf(task.id)).toEqual([bug.id]);
    const log = await activity(task.id);
    const viaColumn = log.filter((a) => (a.kind === 'labeled' || a.kind === 'unlabeled') && (a.data as { viaColumn?: boolean }).viaColumn);
    expect(viaColumn.map((a) => a.kind).sort()).toEqual(['labeled', 'unlabeled']);
  });

  it('rule 3: giving a card the label (PATCH, and PUT tasks/:id/labels/:labelId) moves it into the column, at the end', async () => {
    const { board, qa, todo, qaCol } = await setup();
    const first = await newTask(board.id, qaCol.id);
    const task = await newTask(board.id, todo.id);
    const res = await patchTask(task.id, { labelIds: [qa.id], title: 'Kept' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.columnId).toBe(qaCol.id);
    expect(res.body.title).toBe('Kept');
    expect(res.body.position > first.position).toBe(true);
    const other = await newTask(board.id, todo.id);
    const put = await t.http.put(`/api/tasks/${other.id}/labels/${qa.id}`).set(owner.auth);
    expect(put.status, JSON.stringify(put.body)).toBeLessThan(300);
    expect(await columnOf(other.id)).toBe(qaCol.id);
    const log = await activity(task.id);
    expect(log.find((a) => a.kind === 'moved' && (a.data as { viaLabel?: boolean }).viaLabel)).toBeTruthy();
  });

  it('rule 4: losing the label while in its column moves the card to the nearest plain column on the left', async () => {
    const { board, qa, doing, qaCol } = await setup();
    const task = await newTask(board.id, qaCol.id);
    expect(await labelsOf(task.id)).toEqual([qa.id]);
    const res = await t.http.delete(`/api/tasks/${task.id}/labels/${qa.id}`).set(owner.auth);
    expect(res.status).toBeLessThan(300);
    expect(await columnOf(task.id)).toBe(doing.id);
    expect(await labelsOf(task.id)).toEqual([]);
  });

  it('a card created in a label column wears its label; one created with a label-column label starts in that column; the last label-column label wins', async () => {
    const { team, board, qa, todo, qaCol } = await setup();
    const rev = await newLabel(team.spaceId, 'rev');
    const revCol = await newColumn(board.id, { name: 'Review', labelId: rev.id });
    const inQa = await newTask(board.id, qaCol.id);
    expect(await labelsOf(inQa.id)).toEqual([qa.id]);
    const labelled = await newTask(board.id, todo.id, { labelIds: [qa.id] });
    expect(labelled.columnId).toBe(qaCol.id);
    const both = await newTask(board.id, todo.id, { labelIds: [qa.id, rev.id] });
    expect(both.columnId).toBe(revCol.id);
    expect(await labelsOf(both.id)).toEqual([rev.id]);
  });

  it('rule 6: completedAt follows the destination column (a label column of kind done completes the card)', async () => {
    const { board, qa, todo } = await setup();
    const col = (await columnsOf(board.id)).find((c) => c.labelId === qa.id)!;
    expect((await patchColumn(col.id, { kind: 'done' })).status).toBe(200);
    const task = await newTask(board.id, todo.id);
    const res = await patchTask(task.id, { labelIds: [qa.id] });
    expect(res.body.columnId).toBe(col.id);
    expect(res.body.completedAt).toBeTruthy();
    expect((await patchTask(task.id, { labelIds: [] })).body.completedAt).toBeNull();
  });

  it('completing a card sends it to the done column and takes the label-column labels off', async () => {
    const { board, qa, done, qaCol } = await setup();
    const task = await newTask(board.id, qaCol.id);
    const res = await patchTask(task.id, { completed: true });
    expect(res.status).toBe(200);
    expect(res.body.columnId).toBe(done.id);
    expect(await labelsOf(task.id)).toEqual([]);
    expect(qa.id).toBeTruthy();
  });

  it('deleting a column takes the label of the deleted column off the cards that move and gives them the label of the target', async () => {
    const { team, board, qa, todo, qaCol } = await setup();
    const rev = await newLabel(team.spaceId, 'rev');
    const revCol = await newColumn(board.id, { name: 'Review', labelId: rev.id });
    const task = await newTask(board.id, qaCol.id);
    const res = await t.http.delete(`/api/columns/${qaCol.id}`).set(owner.auth).send({ moveTo: revCol.id });
    expect(res.status).toBe(204);
    expect(await labelsOf(task.id)).toEqual([rev.id]);
    const plain = await newTask(board.id, revCol.id);
    expect((await t.http.delete(`/api/columns/${revCol.id}`).set(owner.auth).send({ moveTo: todo.id })).status).toBe(204);
    expect(await labelsOf(plain.id)).toEqual([]);
    expect(await columnOf(plain.id)).toBe(todo.id);
    expect(qa.id).toBeTruthy();
  });

  it('moving a card to another board follows the rules of the board it lands on', async () => {
    const { team, board, qa, qaCol } = await setup();
    const other = await newBoard(owner, team.spaceId);
    const otherTodo = await kindCol(other.id, 'todo');
    const task = await newTask(board.id, qaCol.id);
    expect((await moveTask(task.id, otherTodo.id, { boardId: other.id })).status).toBe(200);
    // the other board has no column for the label: the label is just a label there
    expect(await labelsOf(task.id)).toEqual([qa.id]);
    expect(await columnOf(task.id)).toBe(otherTodo.id);
  });

  it('subtasks have no column of their own: a label-column label does not move them', async () => {
    const { board, qa, qaCol, todo } = await setup();
    const parent = await newTask(board.id, todo.id);
    const sub = await newTask(board.id, todo.id, { parentTaskId: parent.id });
    expect((await patchTask(sub.id, { labelIds: [qa.id] })).status).toBe(200);
    expect(await columnOf(sub.id)).toBe(todo.id);
    expect(await columnOf(parent.id)).toBe(todo.id);
    expect(qaCol.id).toBeTruthy();
  });

  it('a column that is full refuses a card that arrives by label (409 wip_limit)', async () => {
    const { board, qa, qaCol, todo } = await setup();
    expect((await patchColumn(qaCol.id, { wipLimit: 1 })).status).toBe(200);
    await newTask(board.id, qaCol.id);
    const task = await newTask(board.id, todo.id);
    expect((await patchTask(task.id, { labelIds: [qa.id] })).status).toBe(409);
    expect(await columnOf(task.id)).toBe(todo.id);
    expect(await labelsOf(task.id)).toEqual([]);
  });

  it('duplicating a board copies the link, and the copied cards agree with it', async () => {
    const { board, qa, qaCol } = await setup();
    const task = await newTask(board.id, qaCol.id);
    const res = await t.http.post(`/api/boards/${board.id}/duplicate`).set(owner.auth).send({ id: uuid(), withTasks: true });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const copy = await detail(res.body.id);
    const copied = copy.columns.find((c) => c.labelId === qa.id)!;
    expect(copied).toBeTruthy();
    expect(copied.id).not.toBe(qaCol.id);
    expect(copy.tasks.find((x) => x.title === task.title)!.columnId).toBe(copied.id);
  });
});

describe('cards and label columns (sync ops)', () => {
  it('task.create, task.update and task.move reconcile, with and without base; an old client that sends the label ends consistent', async () => {
    const { board, qa, bug, todo, doing, qaCol } = await setup();
    const id = uuid();
    const [created] = await batch([{ opId: uuid(), type: 'task.create', id, boardId: board.id, columnId: todo.id, position: nextPos(), title: 'Offline', labelIds: [qa.id] }]);
    expect(created).toMatchObject({ ok: true });
    expect(await columnOf(id)).toBe(qaCol.id);

    const other = await newTask(board.id, todo.id, { labelIds: [bug.id] });
    const [noBase] = await batch([{ opId: uuid(), type: 'task.update', id: other.id, labelIds: [bug.id, qa.id] }]);
    expect(noBase).toMatchObject({ ok: true });
    expect(await columnOf(other.id)).toBe(qaCol.id);

    const saw = (await getTask(other.id)).task;
    const [withBase] = await batch([{ opId: uuid(), type: 'task.update', id: other.id, labelIds: [bug.id], base: baseOf('task', saw.fieldSeq, ['labelIds']) }]);
    expect(withBase).toMatchObject({ ok: true });
    expect(await columnOf(other.id)).toBe(doing.id); // the nearest plain column on the left of QA
    expect(await labelsOf(other.id)).toEqual([bug.id]);

    const [moved] = await batch([{ opId: uuid(), type: 'task.move', id: other.id, columnId: qaCol.id, position: nextPos() }]);
    expect(moved).toMatchObject({ ok: true });
    expect(await labelsOf(other.id)).toEqual([bug.id, qa.id].sort());
  });

  it("merge: a move that loses to the server's newer move is rejected whole; labels of a rejected move are not touched", async () => {
    const { board, qa, todo, doing, qaCol } = await setup();
    const task = await newTask(board.id, todo.id);
    const saw = (await getTask(task.id)).task;
    expect((await moveTask(task.id, doing.id)).status).toBe(200); // somebody else moved it
    const [res] = await batch([{ opId: uuid(), type: 'task.move', id: task.id, columnId: qaCol.id, position: nextPos(), base: baseOf('task', saw.fieldSeq, ['columnId', 'position'], 'move') }]);
    expect(res).toMatchObject({ ok: false, error: 'conflict' });
    expect(await columnOf(task.id)).toBe(doing.id);
    expect(await labelsOf(task.id)).toEqual([]);
    expect(qa.id).toBeTruthy();
  });

  it('merge: a label change that moves the card makes a later offline move conflict (the place changed)', async () => {
    const { board, qa, todo, doing, qaCol } = await setup();
    const task = await newTask(board.id, todo.id);
    const saw = (await getTask(task.id)).task;
    expect((await patchTask(task.id, { labelIds: [qa.id] })).status).toBe(200); // moved by label
    expect(await columnOf(task.id)).toBe(qaCol.id);
    const [res] = await batch([{ opId: uuid(), type: 'task.move', id: task.id, columnId: doing.id, position: nextPos(), base: baseOf('task', saw.fieldSeq, ['columnId', 'position'], 'move') }]);
    expect(res).toMatchObject({ ok: false, error: 'conflict' });
    expect(await columnOf(task.id)).toBe(qaCol.id);
  });
});

describe('label lifecycle', () => {
  it('deleting a label unlinks its columns (also on other boards and in other spaces) and its statuses; columns and cards stay', async () => {
    const team = await newTeam();
    const project = await newProject(team.id);
    const label = await newLabel(team.spaceId, 'qa');
    const teamBoard = await newBoard(owner, team.spaceId);
    const projBoard = await newBoard(owner, project.spaceId);
    const a = await newColumn(teamBoard.id, { labelId: label.id });
    const b = await newColumn(projBoard.id, { labelId: label.id });
    const task = await newTask(projBoard.id, b.id);
    const st = await t.http.post(`/api/spaces/${team.spaceId}/statuses`).set(owner.auth).send({ id: uuid(), name: 'QA', labelId: label.id });
    expect(st.status, JSON.stringify(st.body)).toBe(201);
    expect((await t.http.delete(`/api/labels/${label.id}`).set(owner.auth)).status).toBe(204);
    for (const id of [a.id, b.id]) expect((await t.prisma.boardColumn.findUniqueOrThrow({ where: { id } })).labelId).toBeNull();
    expect((await t.prisma.spaceStatus.findUniqueOrThrow({ where: { id: st.body.id } })).labelId).toBeNull();
    expect(await columnOf(task.id)).toBe(b.id);
    expect(await labelsOf(task.id)).toEqual([]);
    // devices hear of it: the columns carry a newer seq with no label
    const changes = (await t.http.get('/api/sync/changes').set(owner.auth).query({ cursors: JSON.stringify({ [project.spaceId]: 0 }) })).body as SyncChangesDto;
    expect(changes.spaces[project.spaceId]!.columns!.find((c) => c.id === b.id)!.labelId).toBeNull();
  });

  it('switching inheritable off unlinks the columns of other spaces, not of the label own space', async () => {
    const team = await newTeam();
    const project = await newProject(team.id);
    const label = await newLabel(team.spaceId, 'qa', { inheritable: true });
    const teamBoard = await newBoard(owner, team.spaceId);
    const projBoard = await newBoard(owner, project.spaceId);
    const own = await newColumn(teamBoard.id, { labelId: label.id });
    const inherited = await newColumn(projBoard.id, { labelId: label.id });
    expect((await t.http.patch(`/api/labels/${label.id}`).set(owner.auth).send({ inheritable: false })).status).toBe(200);
    expect((await t.prisma.boardColumn.findUniqueOrThrow({ where: { id: own.id } })).labelId).toBe(label.id);
    expect((await t.prisma.boardColumn.findUniqueOrThrow({ where: { id: inherited.id } })).labelId).toBeNull();
  });
});

describe('PUT boards/:id/columns/order', () => {
  it('puts the columns in the given order and the new order is what the board and sync show', async () => {
    const { board, todo, doing, done, qaCol } = await setup();
    const want = [done.id, qaCol.id, todo.id, doing.id];
    const res = await t.http.put(`/api/boards/${board.id}/columns/order`).set(owner.auth).send({ ids: want });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.map((c: ColumnDto) => c.id)).toEqual(want);
    expect((await columnsOf(board.id)).map((c) => c.id)).toEqual(want);
  });

  it('422 bad_order unless every live column is listed exactly once', async () => {
    const { board, todo, doing, done, qaCol } = await setup();
    const put = (ids: string[]) => t.http.put(`/api/boards/${board.id}/columns/order`).set(owner.auth).send({ ids });
    for (const ids of [[todo.id, doing.id, done.id], [todo.id, doing.id, done.id, qaCol.id, qaCol.id], [todo.id, doing.id, done.id, qaCol.id, uuid()], [todo.id, doing.id, qaCol.id, uuid()]]) {
      const res = await put(ids);
      expect(res.status, JSON.stringify(ids)).toBe(422);
      expect(res.body.message).toBe('bad_order');
    }
    // a column of another board is not accepted either
    const other = await newBoard(owner, (await t.prisma.board.findUniqueOrThrow({ where: { id: board.id } })).spaceId);
    const foreign = await kindCol(other.id, 'todo');
    expect((await put([foreign.id, doing.id, done.id, qaCol.id])).status).toBe(422);
  });

  it('403 without MANAGE_BOARDS, 404 for a board the person cannot see', async () => {
    const { board, todo, doing, done, qaCol } = await setup();
    const ids = [todo.id, doing.id, qaCol.id, done.id];
    expect((await t.http.put(`/api/boards/${board.id}/columns/order`).set(member.auth).send({ ids })).status).toBe(403);
    expect((await t.http.put(`/api/boards/${board.id}/columns/order`).set(outsider.auth).send({ ids })).status).toBe(404);
  });
});

// ------------------------------------------------------------------ statuses

const statusRes = (who: Account, spaceId: string, body: object) => t.http.post(`/api/spaces/${spaceId}/statuses`).set(who.auth).send({ id: uuid(), name: 'S', ...body });
async function newStatus(spaceId: string, body: object = {}): Promise<SpaceStatusDto> {
  const res = await statusRes(owner, spaceId, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const statusesOf = async (spaceId: string, who: Account = owner): Promise<SpaceStatusDto[]> => (await t.http.get(`/api/spaces/${spaceId}/statuses`).set(who.auth)).body;
const applyRes = (who: Account, spaceId: string, dryRun: boolean) => t.http.post(`/api/spaces/${spaceId}/statuses/apply`).set(who.auth).send({ dryRun });

describe('statuses per space', () => {
  it('create, list in order, edit, reorder and delete (a tombstone) with MANAGE_BOARDS; everyone who sees boards can read', async () => {
    const team = await newTeam();
    const a = await newStatus(team.spaceId, { name: 'Backlog', kind: 'todo' });
    const b = await newStatus(team.spaceId, { name: 'Doing', kind: 'doing', color: '#112233', wipLimit: 3 });
    const c = await newStatus(team.spaceId, { name: 'Done', kind: 'done' });
    expect((await statusesOf(team.spaceId, member)).map((s) => s.name)).toEqual(['Backlog', 'Doing', 'Done']);
    expect(b).toMatchObject({ kind: 'doing', color: '#112233', wipLimit: 3, labelId: null });
    expect((await t.http.patch(`/api/statuses/${b.id}`).set(owner.auth).send({ name: 'In progress', wipLimit: null })).body).toMatchObject({ name: 'In progress', wipLimit: null });
    const order = await t.http.put(`/api/spaces/${team.spaceId}/statuses/order`).set(owner.auth).send({ ids: [c.id, a.id, b.id] });
    expect(order.status).toBe(200);
    expect((await statusesOf(team.spaceId)).map((s) => s.id)).toEqual([c.id, a.id, b.id]);
    expect((await t.http.put(`/api/spaces/${team.spaceId}/statuses/order`).set(owner.auth).send({ ids: [c.id, a.id] })).status).toBe(422);
    expect((await t.http.delete(`/api/statuses/${a.id}`).set(owner.auth)).status).toBe(204);
    expect((await t.http.delete(`/api/statuses/${a.id}`).set(owner.auth)).status).toBe(204); // idempotent
    expect((await statusesOf(team.spaceId)).map((s) => s.id)).toEqual([c.id, b.id]);
    const tomb = await t.prisma.spaceStatus.findUniqueOrThrow({ where: { id: a.id } });
    expect(tomb.deletedAt).not.toBeNull();
    // writing needs MANAGE_BOARDS; a person who cannot see the space gets 404
    expect((await statusRes(member, team.spaceId, {})).status).toBe(403);
    expect((await t.http.patch(`/api/statuses/${b.id}`).set(member.auth).send({ name: 'x' })).status).toBe(403);
    expect((await statusRes(outsider, team.spaceId, {})).status).toBe(404);
    expect((await t.http.get(`/api/spaces/${team.spaceId}/statuses`).set(outsider.auth)).status).toBe(404);
    expect((await t.http.patch(`/api/statuses/${b.id}`).set(outsider.auth).send({ name: 'x' })).status).toBe(404);
  });

  it('a personal space has no statuses; the limit is statusesPerSpace; a label is linked once and must be usable', async () => {
    const team = await newTeam();
    const personal = (await t.prisma.space.findFirstOrThrow({ where: { userId: owner.id } })).id;
    expect((await statusRes(owner, personal, {})).status).toBe(422);
    const label = await newLabel(team.spaceId, 'qa');
    await newStatus(team.spaceId, { name: 'QA', labelId: label.id });
    expect((await statusRes(owner, team.spaceId, { name: 'QA 2', labelId: label.id })).status).toBe(409);
    const other = await newTeam([]);
    const foreign = await newLabel(other.spaceId, 'foreign');
    expect((await statusRes(owner, team.spaceId, { name: 'X', labelId: foreign.id })).status).toBe(422);
    const rows = Array.from({ length: BOARD_LIMITS.statusesPerSpace - 1 }, (_, i) => ({ id: uuid(), spaceId: team.spaceId, name: `s${i}`, kind: 'custom', position: `a${String(i).padStart(2, '0')}`, seq: 1n }));
    await t.prisma.spaceStatus.createMany({ data: rows });
    const over = await statusRes(owner, team.spaceId, { name: 'over' });
    expect(over.status).toBe(409);
    expect(over.body.message).toBe('status_limit_reached');
  });

  it('a new board takes a copy of the nearest set: the project own, else the team, else To do / Doing / Done', async () => {
    const team = await newTeam();
    const project = await newProject(team.id);
    const sub = await newProject(team.id, project.id);
    // no set anywhere: the built-in three
    expect((await columnsOf((await newBoard(owner, team.spaceId)).id)).map((c) => c.name)).toEqual(['To do', 'Doing', 'Done']);
    const label = await newLabel(team.spaceId, 'qa');
    await newStatus(team.spaceId, { name: 'Backlog', kind: 'todo' });
    await newStatus(team.spaceId, { name: 'QA', labelId: label.id, color: '#445566', wipLimit: 4 });
    await newStatus(team.spaceId, { name: 'Shipped', kind: 'done' });
    const fromTeam = await columnsOf((await newBoard(owner, team.spaceId)).id);
    expect(fromTeam.map((c) => c.name)).toEqual(['Backlog', 'QA', 'Shipped']);
    expect(fromTeam[1]).toMatchObject({ labelId: label.id, color: '#445566', wipLimit: 4, kind: 'custom' });
    expect(fromTeam[2]!.kind).toBe('done');
    // the project and its sub-project inherit the team set (the label is inheritable)
    const inherited = await columnsOf((await newBoard(owner, sub.spaceId)).id);
    expect(inherited.map((c) => c.name)).toEqual(['Backlog', 'QA', 'Shipped']);
    expect(inherited[1]!.labelId).toBe(label.id);
    // a project set overrides the team's, and its sub-project takes it
    await newStatus(project.spaceId, { name: 'Ideas' });
    await newStatus(project.spaceId, { name: 'Built', kind: 'done' });
    expect((await columnsOf((await newBoard(owner, project.spaceId)).id)).map((c) => c.name)).toEqual(['Ideas', 'Built']);
    expect((await columnsOf((await newBoard(owner, sub.spaceId)).id)).map((c) => c.name)).toEqual(['Ideas', 'Built']);
    // columns sent in the request win over any set
    const own = await newBoard(owner, team.spaceId, { columns: [{ id: uuid(), name: 'Only', position: 'a0' }] });
    expect((await columnsOf(own.id)).map((c) => c.name)).toEqual(['Only']);
  });

  it('a label the board space cannot use is left out of the copy', async () => {
    const team = await newTeam();
    const project = await newProject(team.id);
    const hidden = await newLabel(team.spaceId, 'internal', { inheritable: false });
    await newStatus(team.spaceId, { name: 'Todo', kind: 'todo' });
    await newStatus(team.spaceId, { name: 'Internal', labelId: hidden.id });
    const teamCols = await columnsOf((await newBoard(owner, team.spaceId)).id);
    expect(teamCols.find((c) => c.name === 'Internal')!.labelId).toBe(hidden.id);
    const projCols = await columnsOf((await newBoard(owner, project.spaceId)).id);
    expect(projCols.map((c) => c.name)).toEqual(['Todo', 'Internal']);
    expect(projCols.find((c) => c.name === 'Internal')!.labelId).toBeNull();
  });

  it('apply: the dry run equals the real run; it adds the missing statuses (ignoring case and accents), never removes, renames or reorders', async () => {
    const team = await newTeam();
    const project = await newProject(team.id);
    const plain = await newBoard(owner, team.spaceId); // To do / Doing / Done
    const custom = await newBoard(owner, team.spaceId, {
      columns: [
        { id: uuid(), name: 'Backlog', position: 'a0', kind: 'todo' },
        { id: uuid(), name: 'IN PROGRESS', position: 'a1', kind: 'doing' },
        { id: uuid(), name: 'Mine', position: 'a2' },
      ],
    });
    const projBoard = await newBoard(owner, project.spaceId);
    const label = await newLabel(team.spaceId, 'qa');
    const waiting = await newTask(plain.id, (await kindCol(plain.id, 'todo')).id, { labelIds: [label.id] });
    await newStatus(team.spaceId, { name: 'Backlog', kind: 'todo' });
    await newStatus(team.spaceId, { name: 'in progréss', kind: 'doing' }); // the same as "IN PROGRESS" once case and accents are ignored
    await newStatus(team.spaceId, { name: 'QA', labelId: label.id });
    await newStatus(team.spaceId, { name: 'Shipped', kind: 'done' });

    const before = await Promise.all([plain.id, custom.id, projBoard.id].map(async (id) => (await columnsOf(id)).map((c) => c.name)));
    const dry = await applyRes(owner, team.spaceId, true);
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(await Promise.all([plain.id, custom.id, projBoard.id].map(async (id) => (await columnsOf(id)).map((c) => c.name)))).toEqual(before); // nothing written
    const real = await applyRes(owner, team.spaceId, false);
    expect(real.body as ApplyStatusesResultDto).toEqual(dry.body);
    // only this space's boards: the plain and the custom one, not the project's
    expect(real.body.boards).toBe(2);
    expect((await columnsOf(projBoard.id)).map((c) => c.name)).toEqual(before[2]);
    // plain gets Backlog, in progréss, QA, Shipped (after its own columns); custom already has Backlog and IN PROGRESS, so it gets QA and Shipped
    const plainNames = (await columnsOf(plain.id)).map((c) => c.name);
    expect(plainNames).toEqual(expect.arrayContaining(['To do', 'Doing', 'Done', 'Backlog', 'in progréss', 'QA', 'Shipped']));
    for (const name of before[0]!) expect(plainNames).toContain(name); // never removes or renames
    expect(plainNames.slice(0, 3)).toEqual(['To do', 'Doing', 'Done']); // existing order untouched, new ones after
    const customNames = (await columnsOf(custom.id)).map((c) => c.name);
    // the new ones go right after the last column that came from the set, and the old ones keep their order
    expect(customNames).toEqual(['Backlog', 'IN PROGRESS', 'QA', 'Shipped', 'Mine']);
    expect(real.body.columnsAdded).toBe(4 + 2);
    // a linked status makes a linked column, and the card that wore the label moves in
    const qa = (await columnsOf(plain.id)).find((c) => c.name === 'QA')!;
    expect(qa.labelId).toBe(label.id);
    expect(await columnOf(waiting.id)).toBe(qa.id);
    // a second run has nothing left to do
    expect((await applyRes(owner, team.spaceId, false)).body).toEqual({ boards: 0, columnsAdded: 0, skipped: 0 });
  });

  it('apply skips a board that would pass the columns limit and counts it', async () => {
    const team = await newTeam();
    const full = await newBoard(owner, team.spaceId, {
      columns: Array.from({ length: BOARD_LIMITS.columnsPerBoard }, (_, i) => ({ id: uuid(), name: `c${i}`, position: evenPositions(BOARD_LIMITS.columnsPerBoard)[i]! })),
    });
    const small = await newBoard(owner, team.spaceId);
    await newStatus(team.spaceId, { name: 'Extra' });
    const res = await applyRes(owner, team.spaceId, false);
    expect(res.body).toEqual({ boards: 1, columnsAdded: 1, skipped: 1 });
    expect((await columnsOf(full.id)).length).toBe(BOARD_LIMITS.columnsPerBoard);
    expect((await columnsOf(small.id)).map((c) => c.name)).toContain('Extra');
  });

  it('apply needs MANAGE_BOARDS (403) and a space the person sees (404)', async () => {
    const team = await newTeam();
    await newStatus(team.spaceId);
    expect((await applyRes(member, team.spaceId, true)).status).toBe(403);
    expect((await applyRes(outsider, team.spaceId, true)).status).toBe(404);
  });

  it('statuses are in sync for people who see the boards of the space and tombstones reach devices', async () => {
    const team = await newTeam();
    const a = await newStatus(team.spaceId, { name: 'One' });
    const pull = async (who: Account, cursor = 0) => (await t.http.get('/api/sync/changes').set(who.auth).query({ cursors: JSON.stringify({ [team.spaceId]: cursor }) })).body as SyncChangesDto;
    const first = await pull(member);
    expect(first.spaces[team.spaceId]!.statuses!.map((s) => s.id)).toEqual([a.id]);
    expect((await t.http.delete(`/api/statuses/${a.id}`).set(owner.auth)).status).toBe(204);
    const next = await pull(member, first.spaces[team.spaceId]!.cursor);
    expect(next.spaces[team.spaceId]!.statuses!.map((s) => [s.id, !!s.deletedAt])).toEqual([[a.id, true]]);
    // a person who cannot see the space is told it is revoked and gets nothing
    const out = await pull(outsider);
    expect(out.revokedSpaces).toContain(team.spaceId);
    expect(out.spaces[team.spaceId]).toBeUndefined();
  });
});
