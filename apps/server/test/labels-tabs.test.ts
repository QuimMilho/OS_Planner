import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  baseOf,
  permissionsToString,
  Permission,
  positionBetween,
  type BoardDetailDto,
  type BoardTabDto,
  type GroupLabelsResultDto,
  type LabelDto,
  type SyncChangesDto,
  type SyncOpResult,
  type TaskDetailDto,
  type TaskDto,
} from '@os-planner/shared';
import { BOARD_LIMITS } from '@os-planner/shared/boards';
import { createTestApp, type TestApp } from './app.js';
import { personalSpaceId, signup, uuid, type Account } from './helpers.js';

// Phase 19: sub-labels (one level, exclusive per family) and the shared label tabs of a board.

const ADMIN_EMAIL = `labels-admin${Date.now()}@example.com`;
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
  const res = await t.http
    .post('/api/admin/teams')
    .set(admin.auth)
    .send({ name: 'Planners', ownerEmail: owner.email });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  for (const m of members)
    await t.prisma.teamMember.create({ data: { teamId: res.body.id, userId: m.id } });
  const row = await t.prisma.team.findUniqueOrThrow({ where: { id: res.body.id } });
  return { id: row.id, spaceId: row.spaceId };
}
async function newProject(teamId: string): Promise<{ id: string; spaceId: string }> {
  const res = await t.http
    .post(`/api/teams/${teamId}/projects`)
    .set(owner.auth)
    .send({ name: 'Project', parentId: null, position: nextPos() });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
async function newBoard(who: Account, spaceId: string): Promise<{ id: string; spaceId: string }> {
  const res = await t.http
    .post(`/api/spaces/${spaceId}/boards`)
    .set(who.auth)
    .send({ id: uuid(), name: 'Board', position: nextPos() });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const detail = async (who: Account, boardId: string): Promise<BoardDetailDto> => {
  const res = await t.http.get(`/api/boards/${boardId}`).set(who.auth);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const todoOf = async (boardId: string) =>
  (await detail(owner, boardId)).columns.find((c) => c.kind === 'todo')!.id;

const labelRes = (who: Account, spaceId: string, body: object) =>
  t.http
    .post(`/api/spaces/${spaceId}/labels`)
    .set(who.auth)
    .send({ id: uuid(), color: '#3366ff', ...body });
async function newLabel(
  spaceId: string,
  name: string,
  extra: object = {},
  who: Account = owner,
): Promise<LabelDto> {
  const res = await labelRes(who, spaceId, { name, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const child = (spaceId: string, parent: LabelDto, name: string, extra: object = {}) =>
  newLabel(spaceId, name, { parentId: parent.id, ...extra });

const taskRes = (who: Account, boardId: string, columnId: string, body: object = {}) =>
  t.http
    .post(`/api/boards/${boardId}/tasks`)
    .set(who.auth)
    .send({ id: uuid(), columnId, position: nextPos(), title: 'Task', ...body });
async function newTask(boardId: string, body: object = {}, who: Account = owner): Promise<TaskDto> {
  const res = await taskRes(who, boardId, await todoOf(boardId), body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const patchTask = (id: string, body: object, who: Account = owner) =>
  t.http.patch(`/api/tasks/${id}`).set(who.auth).send(body);
const getTask = async (id: string): Promise<TaskDetailDto> =>
  (await t.http.get(`/api/tasks/${id}`).set(owner.auth)).body;
const labelsOf = async (id: string): Promise<string[]> =>
  (await t.prisma.taskLabel.findMany({ where: { taskId: id } })).map((l) => l.labelId).sort();

const batch = async (ops: object[], who: Account = owner): Promise<SyncOpResult[]> => {
  const res = await t.http.post('/api/sync/batch').set(who.auth).send({ ops });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.results;
};

const tabRes = (who: Account, boardId: string, body: object) =>
  t.http.post(`/api/boards/${boardId}/tabs`).set(who.auth).send(body);
async function newTab(
  boardId: string,
  labelId: string,
  who: Account = owner,
): Promise<BoardTabDto> {
  const res = await tabRes(who, boardId, { id: uuid(), labelId });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const tabsOf = async (who: Account, boardId: string): Promise<BoardTabDto[]> =>
  (await t.http.get(`/api/boards/${boardId}/tabs`).set(who.auth)).body;

// ------------------------------------------------------------------ label rules

describe('sub-labels', () => {
  it("a child lives in its parent's space, follows its inheritable, and shows as a child in the list and the board", async () => {
    const team = await newTeam();
    const project = await newProject(team.id);
    const sprint = await newLabel(team.spaceId, 'sprint', { inheritable: true });
    const one = await child(team.spaceId, sprint, '01', { inheritable: false }); // asked for false: follows the parent
    expect(one).toMatchObject({
      spaceId: team.spaceId,
      parentId: sprint.id,
      name: '01',
      inheritable: true,
    });

    const board = await newBoard(owner, project.spaceId);
    const d = await detail(owner, board.id);
    expect(d.labels.find((l) => l.id === one.id)?.parentId).toBe(sprint.id); // a project sees the team's children
    const list = (await t.http.get(`/api/spaces/${team.spaceId}/labels`).set(owner.auth))
      .body as LabelDto[];
    expect(list.map((l) => l.parentId).filter(Boolean)).toEqual([sprint.id]);

    // switching the parent off makes its children private too, and takes them off the tasks of the projects below
    const task = await newTask(board.id, { labelIds: [one.id] });
    expect(await labelsOf(task.id)).toEqual([one.id]);
    expect(
      (await t.http.patch(`/api/labels/${sprint.id}`).set(owner.auth).send({ inheritable: false }))
        .status,
    ).toBe(200);
    expect((await t.prisma.label.findUniqueOrThrow({ where: { id: one.id } })).inheritable).toBe(
      false,
    );
    expect(await labelsOf(task.id)).toEqual([]);
    // a child cannot be switched on its own
    expect(
      (await t.http.patch(`/api/labels/${one.id}`).set(owner.auth).send({ inheritable: true }))
        .status,
    ).toBe(200);
    expect((await t.prisma.label.findUniqueOrThrow({ where: { id: one.id } })).inheritable).toBe(
      false,
    );
  });

  it('depth is one level: 422 label_depth; the parent must be a live label of the same space', async () => {
    const space = await personalSpaceId(t, owner.id);
    const sprint = await newLabel(space, 'sprint');
    const one = await child(space, sprint, '01');
    const deep = await labelRes(owner, space, { name: 'deep', parentId: one.id });
    expect(deep.status).toBe(422);
    expect(deep.body.message).toBe('label_depth');
    expect((await labelRes(owner, space, { name: 'x', parentId: uuid() })).status).toBe(422);
    const team = await newTeam();
    const teamParent = await newLabel(team.spaceId, 'team-sprint');
    expect((await labelRes(owner, space, { name: 'x', parentId: teamParent.id })).status).toBe(422); // another space
    await t.http.delete(`/api/labels/${sprint.id}`).set(owner.auth);
    expect((await labelRes(owner, space, { name: 'late', parentId: sprint.id })).status).toBe(422); // deleted
  });

  it('cannot be re-parented: parentId is not accepted by an update', async () => {
    const space = await personalSpaceId(t, owner.id);
    const sprint = await newLabel(space, 'sprint');
    const other = await newLabel(space, 'other');
    const res = await t.http
      .patch(`/api/labels/${other.id}`)
      .set(owner.auth)
      .send({ parentId: sprint.id });
    expect(res.status).toBe(400);
    expect(
      (await t.prisma.label.findUniqueOrThrow({ where: { id: other.id } })).parentId,
    ).toBeNull();
  });

  it('sibling names are unique ignoring case and accents: 409 label_exists; other families may reuse a value', async () => {
    const space = await personalSpaceId(t, owner.id);
    const sprint = await newLabel(space, 'sprint');
    const version = await newLabel(space, 'version');
    const a = await child(space, sprint, 'Café');
    const dup = await labelRes(owner, space, { name: 'cafe', parentId: sprint.id });
    expect(dup.status).toBe(409);
    expect(dup.body.message).toBe('label_exists');
    await child(space, version, 'Café'); // another family
    const b = await child(space, sprint, 'B');
    const rename = await t.http.patch(`/api/labels/${b.id}`).set(owner.auth).send({ name: 'CAFÉ' });
    expect(rename.status).toBe(409);
    expect(
      (await t.http.patch(`/api/labels/${a.id}`).set(owner.auth).send({ name: 'cafÉ' })).status,
    ).toBe(200); // itself is no clash
    // a deleted sibling frees the name
    await t.http.delete(`/api/labels/${b.id}`).set(owner.auth);
    expect((await labelRes(owner, space, { name: 'b', parentId: sprint.id })).status).toBe(201);
  });

  it('refuses a colon in a new name (create and rename)', async () => {
    const space = await personalSpaceId(t, owner.id);
    expect((await labelRes(owner, space, { name: 'sprint:01' })).status).toBe(400);
    const l = await newLabel(space, 'plain');
    expect(
      (await t.http.patch(`/api/labels/${l.id}`).set(owner.auth).send({ name: 'a:b' })).status,
    ).toBe(400);
  });

  it('children are counted apart from labelsPerSpace; each parent has its own limit', async () => {
    const space = await personalSpaceId(t, owner.id);
    const sprint = await newLabel(space, 'sprint');
    // fill the space with top-level labels up to the limit (one is the parent already)
    await t.prisma.label.createMany({
      data: Array.from({ length: BOARD_LIMITS.labelsPerSpace - 1 }, (_, i) => ({
        id: uuid(),
        spaceId: space,
        name: `fill${i}`,
        color: '#112233',
        seq: 1n,
      })),
    });
    expect((await labelRes(owner, space, { name: 'one-too-many' })).status).toBe(409);
    expect((await labelRes(owner, space, { name: '01', parentId: sprint.id })).status).toBe(201); // children do not count here
    await t.prisma.label.createMany({
      data: Array.from({ length: BOARD_LIMITS.childrenPerLabel - 1 }, (_, i) => ({
        id: uuid(),
        spaceId: space,
        name: `c${i}`,
        color: '#112233',
        parentId: sprint.id,
        seq: 1n,
      })),
    });
    expect(
      (await labelRes(owner, space, { name: 'child-too-many', parentId: sprint.id })).status,
    ).toBe(409);
  });

  it('deleting a parent deletes its children and takes them off the tasks, in every space (tombstones reach devices)', async () => {
    const team = await newTeam();
    const project = await newProject(team.id);
    const sprint = await newLabel(team.spaceId, 'sprint');
    const one = await child(team.spaceId, sprint, '01');
    const two = await child(team.spaceId, sprint, '02');
    const teamBoard = await newBoard(owner, team.spaceId);
    const projBoard = await newBoard(owner, project.spaceId);
    const a = await newTask(teamBoard.id, { labelIds: [one.id] });
    const b = await newTask(projBoard.id, { labelIds: [two.id] });
    const before = (
      await t.http
        .get('/api/sync/changes')
        .set(owner.auth)
        .query({ cursors: JSON.stringify({ [team.spaceId]: 0 }) })
    ).body as SyncChangesDto;
    const cursor = before.spaces[team.spaceId]!.cursor;

    expect((await t.http.delete(`/api/labels/${sprint.id}`).set(owner.auth)).status).toBe(204);
    expect(await labelsOf(a.id)).toEqual([]);
    expect(await labelsOf(b.id)).toEqual([]);
    const live = await t.prisma.label.findMany({
      where: { id: { in: [sprint.id, one.id, two.id] } },
    });
    expect(live.every((l) => l.deletedAt)).toBe(true);
    const after = (
      await t.http
        .get('/api/sync/changes')
        .set(owner.auth)
        .query({ cursors: JSON.stringify({ [team.spaceId]: cursor }) })
    ).body as SyncChangesDto;
    expect(
      after.spaces[team.spaceId]!.labels!.filter((l) => l.deletedAt)
        .map((l) => l.id)
        .sort(),
    ).toEqual([sprint.id, one.id, two.id].sort());
    expect(after.spaces[team.spaceId]!.tasks!.map((x) => x.id)).toContain(a.id);
  });
});

// ------------------------------------------------------------------ exclusivity

describe('one label per family', () => {
  async function setup() {
    const space = await personalSpaceId(t, owner.id);
    const board = await newBoard(owner, space);
    const sprint = await newLabel(space, 'sprint');
    const s1 = await child(space, sprint, '01');
    const s2 = await child(space, sprint, '02');
    const s3 = await child(space, sprint, '03');
    const bug = await newLabel(space, 'bug');
    return { space, board, sprint, s1, s2, s3, bug };
  }
  const names = async (taskId: string) =>
    (await getTask(taskId)).activity
      .filter((a) => a.kind === 'unlabeled' || a.kind === 'labeled')
      .map((a) => `${a.kind}:${(a.data as { name: string }).name}`);

  it('REST create: the last of several labels of a family wins, the others are logged as unlabeled', async () => {
    const { board, s1, s2, bug } = await setup();
    const task = await newTask(board.id, { labelIds: [s1.id, bug.id, s2.id] });
    expect(task.labelIds.sort()).toEqual([bug.id, s2.id].sort());
    expect(await names(task.id)).toContain('unlabeled:sprint:01');
  });

  it('PATCH: the label that is new replaces the old one, whatever its place in the list; other fields are kept', async () => {
    const { board, s1, s2, s3, bug } = await setup();
    const task = await newTask(board.id, { labelIds: [s1.id, bug.id] });
    const res = await patchTask(task.id, { labelIds: [s2.id, s1.id, bug.id], priority: 'high' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.labelIds.sort()).toEqual([bug.id, s2.id].sort());
    expect(res.body.priority).toBe('high');
    const last = await patchTask(task.id, { labelIds: [s3.id, s2.id, bug.id] }); // both... s3 is new, s2 is old: s3 wins
    expect(last.body.labelIds.sort()).toEqual([bug.id, s3.id].sort());
    expect(await names(task.id)).toEqual(
      expect.arrayContaining([
        'labeled:sprint:02',
        'unlabeled:sprint:01',
        'unlabeled:sprint:02',
        'labeled:sprint:03',
      ]),
    );
  });

  it('a parent label and its child are one family', async () => {
    const { board, sprint, s1 } = await setup();
    const task = await newTask(board.id, { labelIds: [sprint.id] });
    expect((await patchTask(task.id, { labelIds: [sprint.id, s1.id] })).body.labelIds).toEqual([
      s1.id,
    ]);
  });

  it('PUT tasks/:id/labels/:labelId swaps within the family', async () => {
    const { board, s1, s2 } = await setup();
    const task = await newTask(board.id, { labelIds: [s1.id] });
    const res = await t.http.put(`/api/tasks/${task.id}/labels/${s2.id}`).set(owner.auth);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.labelIds).toEqual([s2.id]);
    expect(
      (await t.http.delete(`/api/tasks/${task.id}/labels/${s2.id}`).set(owner.auth)).body.labelIds,
    ).toEqual([]);
  });

  it('sync task.create and task.update (with and without base) normalize and keep the rest of the op', async () => {
    const { board, s1, s2, bug } = await setup();
    const col = await todoOf(board.id);
    const id = uuid();
    const [created] = await batch([
      {
        opId: uuid(),
        type: 'task.create',
        id,
        boardId: board.id,
        columnId: col,
        position: nextPos(),
        title: 'Offline',
        labelIds: [s1.id, s2.id],
      },
    ]);
    expect(created).toMatchObject({ ok: true });
    expect(await labelsOf(id)).toEqual([s2.id]);

    const task = (await getTask(id)).task;
    // an old cached client sends two members of one family together with another field
    const [noBase] = await batch([
      {
        opId: uuid(),
        type: 'task.update',
        id,
        labelIds: [s1.id, s2.id, bug.id],
        priority: 'urgent',
      },
    ]);
    expect(noBase).toMatchObject({ ok: true });
    expect(await labelsOf(id)).toEqual([bug.id, s1.id].sort());
    expect((await getTask(id)).task.priority).toBe('urgent');

    const fresh = (await getTask(id)).task;
    const [withBase] = await batch([
      {
        opId: uuid(),
        type: 'task.update',
        id,
        labelIds: [s2.id, s1.id, bug.id],
        title: 'Renamed',
        base: baseOf('task', fresh.fieldSeq, ['labelIds', 'title']),
      },
    ]);
    expect(withBase).toMatchObject({ ok: true });
    expect(await labelsOf(id)).toEqual([bug.id, s2.id].sort());
    expect((await getTask(id)).task.title).toBe('Renamed');
    expect(task.id).toBe(id);
  });

  it("merge: a device that added sprint:02 while the server moved to sprint:03 conflicts like any field and the server's set stays", async () => {
    const { board, s1, s2, s3 } = await setup();
    const task = await newTask(board.id, { labelIds: [s1.id] });
    const saw = (await getTask(task.id)).task; // the device saw sprint:01
    expect((await patchTask(task.id, { labelIds: [s3.id] })).status).toBe(200); // somebody else moved it to 03
    const [res] = await batch([
      {
        opId: uuid(),
        type: 'task.update',
        id: task.id,
        labelIds: [s2.id],
        base: baseOf('task', saw.fieldSeq, ['labelIds']),
      },
    ]);
    expect(res).toMatchObject({ ok: false, status: 'rejected', error: 'conflict' });
    expect(await labelsOf(task.id)).toEqual([s3.id]);
  });

  it('merge: the same set in another order is not a conflict', async () => {
    const { board, s1, bug } = await setup();
    const task = await newTask(board.id, { labelIds: [s1.id, bug.id] });
    const saw = (await getTask(task.id)).task;
    expect((await patchTask(task.id, { priority: 'low' })).status).toBe(200);
    expect((await patchTask(task.id, { labelIds: [bug.id] })).status).toBe(200); // server changes the labels...
    expect((await patchTask(task.id, { labelIds: [s1.id, bug.id] })).status).toBe(200); // ...and back
    const [res] = await batch([
      {
        opId: uuid(),
        type: 'task.update',
        id: task.id,
        labelIds: [bug.id, s1.id],
        base: baseOf('task', saw.fieldSeq, ['labelIds']),
      },
    ]);
    expect(res).toMatchObject({ ok: true });
  });
});

// ------------------------------------------------------------------ grouping

describe('grouping labels named parent:value', () => {
  /** Names with a colon can only exist from before: write them straight into the table. */
  async function legacy(
    spaceId: string,
    name: string,
    color = '#112233',
    inheritable = true,
  ): Promise<string> {
    const id = uuid();
    await t.prisma.label.create({ data: { id, spaceId, name, color, inheritable, seq: 1n } });
    return id;
  }
  const group = (spaceId: string, dryRun: boolean, who: Account = owner) =>
    t.http.post(`/api/spaces/${spaceId}/labels/group`).set(who.auth).send({ dryRun });

  it("dry run counts equal the real run; a missing parent is created with its first child's colour; names become values", async () => {
    const space = await personalSpaceId(t, owner.id);
    const board = await newBoard(owner, space);
    const a = await legacy(space, 'sprint:2', '#aa0000');
    const b = await legacy(space, 'sprint:10', '#00aa00');
    const c = await legacy(space, 'sprint:1', '#0000aa');
    const plain = (await newLabel(space, 'bug')).id;
    // one task holds all three, another holds one, another is untouched
    const t1 = await newTask(board.id);
    await t.prisma.taskLabel.createMany({
      data: [a, b, c, plain].map((labelId) => ({ taskId: t1.id, labelId })),
    });
    const t2 = await newTask(board.id);
    await t.prisma.taskLabel.create({ data: { taskId: t2.id, labelId: a } });

    const dry = await group(space, true);
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body).toEqual({ parents: 1, children: 3, tasksAffected: 1, detached: 2 });
    expect(await t.prisma.label.count({ where: { parentId: { not: null } } })).toBe(0); // nothing written
    expect(await labelsOf(t1.id)).toHaveLength(4);

    const real = await group(space, false);
    expect(real.body).toEqual(dry.body);
    const parent = await t.prisma.label.findFirstOrThrow({
      where: { spaceId: space, name: 'sprint', parentId: null },
    });
    expect(parent.color).toBe('#0000aa'); // first in natural order: sprint:1
    const kids = await t.prisma.label.findMany({ where: { parentId: parent.id } });
    expect(kids.map((k) => k.name).sort()).toEqual(['1', '10', '2']);
    // natural order, last wins: sprint:10 is kept
    expect(await labelsOf(t1.id)).toEqual([b, plain].sort());
    expect(await labelsOf(t2.id)).toEqual([a]);
    const log = (await getTask(t1.id)).activity
      .filter((x) => x.kind === 'unlabeled')
      .map((x) => (x.data as { name: string }).name)
      .sort();
    expect(log).toEqual(['sprint:1', 'sprint:2']);
    // nothing left to do
    expect((await group(space, true)).body).toEqual({
      parents: 0,
      children: 0,
      tasksAffected: 0,
      detached: 0,
    });
  });

  it('uses an existing parent (any case), skips a value that would clash and leaves a label with children alone', async () => {
    const space = await personalSpaceId(t, owner.id);
    const sprint = await newLabel(space, 'Sprint');
    await child(space, sprint, '01');
    const dup = await legacy(space, 'sprint:01'); // clashes with the existing child
    const fresh = await legacy(space, 'SPRINT:02');
    const res = await group(space, false);
    expect(res.body).toMatchObject({ parents: 0, children: 1 });
    expect((await t.prisma.label.findUniqueOrThrow({ where: { id: fresh } })).parentId).toBe(
      sprint.id,
    );
    expect((await t.prisma.label.findUniqueOrThrow({ where: { id: dup } })).parentId).toBeNull();
    expect(
      await t.prisma.label.count({
        where: { spaceId: space, name: { in: ['sprint', 'Sprint'] }, parentId: null },
      }),
    ).toBe(1);
  });

  it('needs MANAGE_LABELS (403) and a space the person sees (404)', async () => {
    const team = await newTeam();
    expect((await group(team.spaceId, true, member)).status).toBe(403);
    expect((await group(team.spaceId, true, outsider)).status).toBe(404);
    const role = await t.http
      .post(`/api/teams/${team.id}/roles`)
      .set(owner.auth)
      .send({ name: 'labeler', permissions: permissionsToString(Permission.MANAGE_LABELS) });
    await t.http
      .put(`/api/teams/${team.id}/members/${member.id}/roles/${role.body.id}`)
      .set(owner.auth);
    expect((await group(team.spaceId, true, member)).status).toBe(200);
  });
});

// ------------------------------------------------------------------ tabs

describe('board tabs', () => {
  it('create, list, order, move and remove for MANAGE_BOARDS; everyone who sees the board sees them in the detail', async () => {
    const team = await newTeam();
    const board = await newBoard(owner, team.spaceId);
    const a = await newLabel(team.spaceId, 'a');
    const b = await newLabel(team.spaceId, 'b');
    const c = await newLabel(team.spaceId, 'c');
    const ta = await newTab(board.id, a.id);
    const tb = await newTab(board.id, b.id);
    const tc = await newTab(board.id, c.id);
    expect((await tabsOf(member, board.id)).map((x) => x.labelId)).toEqual([a.id, b.id, c.id]);
    expect((await detail(member, board.id)).tabs.map((x) => x.id)).toEqual([ta.id, tb.id, tc.id]);

    const order = await t.http
      .put(`/api/boards/${board.id}/tabs/order`)
      .set(owner.auth)
      .send({ ids: [tc.id, ta.id, tb.id] });
    expect(order.status, JSON.stringify(order.body)).toBe(200);
    expect((await tabsOf(member, board.id)).map((x) => x.id)).toEqual([tc.id, ta.id, tb.id]);
    expect(
      (
        await t.http
          .put(`/api/boards/${board.id}/tabs/order`)
          .set(owner.auth)
          .send({ ids: [ta.id, tb.id] })
      ).status,
    ).toBe(422); // a tab missing
    expect(
      (
        await t.http
          .put(`/api/boards/${board.id}/tabs/order`)
          .set(owner.auth)
          .send({ ids: [ta.id, ta.id, tb.id] })
      ).status,
    ).toBe(422);

    const moved = await t.http
      .patch(`/api/board-tabs/${tc.id}`)
      .set(owner.auth)
      .send({ position: positionBetween((await tabsOf(owner, board.id)).at(-1)!.position, null) });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect((await tabsOf(owner, board.id)).at(-1)!.id).toBe(tc.id);

    expect((await t.http.delete(`/api/board-tabs/${ta.id}`).set(owner.auth)).status).toBe(204);
    expect((await tabsOf(member, board.id)).map((x) => x.id)).toEqual([tb.id, tc.id]);
    expect((await t.http.delete(`/api/board-tabs/${ta.id}`).set(owner.auth)).status).toBe(204); // idempotent
    const tomb = await t.prisma.boardTab.findUniqueOrThrow({ where: { id: ta.id } });
    expect(tomb.deletedAt).not.toBeNull();
  });

  it('a member without MANAGE_BOARDS sees the tabs but cannot change them (403); a person who cannot see the board gets 404', async () => {
    const team = await newTeam();
    const board = await newBoard(owner, team.spaceId);
    const a = await newLabel(team.spaceId, 'a');
    const tab = await newTab(board.id, a.id);
    expect((await tabsOf(member, board.id)).length).toBe(1);
    expect((await tabRes(member, board.id, { labelId: a.id })).status).toBe(403);
    expect(
      (
        await t.http
          .patch(`/api/board-tabs/${tab.id}`)
          .set(member.auth)
          .send({ position: nextPos() })
      ).status,
    ).toBe(403);
    expect((await t.http.delete(`/api/board-tabs/${tab.id}`).set(member.auth)).status).toBe(403);
    expect(
      (
        await t.http
          .put(`/api/boards/${board.id}/tabs/order`)
          .set(member.auth)
          .send({ ids: [tab.id] })
      ).status,
    ).toBe(403);
    expect((await t.http.get(`/api/boards/${board.id}/tabs`).set(outsider.auth)).status).toBe(404);
    expect((await tabRes(outsider, board.id, { labelId: a.id })).status).toBe(404);
    expect(
      (
        await t.http
          .patch(`/api/board-tabs/${tab.id}`)
          .set(outsider.auth)
          .send({ position: nextPos() })
      ).status,
    ).toBe(404);
    expect((await t.http.delete(`/api/board-tabs/${tab.id}`).set(outsider.auth)).status).toBe(404);
  });

  it("the label must be usable in the board's space, a label has one tab per board, and a board has at most tabsPerBoard", async () => {
    const team = await newTeam();
    const project = await newProject(team.id);
    const board = await newBoard(owner, project.spaceId);
    const inherited = await newLabel(team.spaceId, 'team-wide'); // from the team above: fine
    const projectOnly = await newLabel(project.spaceId, 'project');
    const teamBoard = await newBoard(owner, team.spaceId);
    expect((await tabRes(owner, board.id, { labelId: inherited.id })).status).toBe(201);
    expect((await tabRes(owner, board.id, { labelId: inherited.id })).status).toBe(409); // already a tab
    expect((await tabRes(owner, teamBoard.id, { labelId: projectOnly.id })).status).toBe(422); // never from below
    expect((await tabRes(owner, board.id, { labelId: uuid() })).status).toBe(422);
    const mine = await personalSpaceId(t, owner.id);
    const foreign = await newLabel(mine, 'private');
    expect((await tabRes(owner, board.id, { labelId: foreign.id })).status).toBe(422); // a label of an unrelated space
    // idempotent by id
    const id = uuid();
    const other = await newLabel(project.spaceId, 'other');
    expect((await tabRes(owner, board.id, { id, labelId: other.id })).status).toBe(201);
    expect((await tabRes(owner, board.id, { id, labelId: other.id })).body.id).toBe(id);
    // the limit
    const rows = Array.from({ length: BOARD_LIMITS.tabsPerBoard - 2 }, () => ({
      id: uuid(),
      spaceId: project.spaceId,
      name: `x${uuid().slice(0, 8)}`,
      color: '#112233',
      seq: 1n,
    }));
    await t.prisma.label.createMany({ data: rows });
    for (const r of rows)
      await t.prisma.boardTab.create({
        data: {
          id: uuid(),
          boardId: board.id,
          spaceId: project.spaceId,
          labelId: r.id,
          position: nextPos(),
          seq: 1n,
        },
      });
    const last = await newLabel(project.spaceId, 'last');
    expect((await tabRes(owner, board.id, { labelId: last.id })).status).toBe(409);
  });

  it('deleting a label, or switching inheritable off, tombstones the tabs on it (also in other spaces); a child that goes takes its tab', async () => {
    const team = await newTeam();
    const project = await newProject(team.id);
    const teamBoard = await newBoard(owner, team.spaceId);
    const projBoard = await newBoard(owner, project.spaceId);
    const wide = await newLabel(team.spaceId, 'wide');
    const gone = await newLabel(team.spaceId, 'gone');
    const sprint = await newLabel(team.spaceId, 'sprint');
    const s1 = await child(team.spaceId, sprint, '01');
    const tWideTeam = await newTab(teamBoard.id, wide.id);
    const tWideProj = await newTab(projBoard.id, wide.id);
    const tGoneProj = await newTab(projBoard.id, gone.id);
    const tS1 = await newTab(projBoard.id, s1.id);
    const live = async (id: string) =>
      (await t.prisma.boardTab.findUniqueOrThrow({ where: { id } })).deletedAt === null;

    expect(
      (await t.http.patch(`/api/labels/${wide.id}`).set(owner.auth).send({ inheritable: false }))
        .status,
    ).toBe(200);
    expect(await live(tWideProj.id)).toBe(false); // the project can no longer use it
    expect(await live(tWideTeam.id)).toBe(true); // the team's own board still can

    expect((await t.http.delete(`/api/labels/${gone.id}`).set(owner.auth)).status).toBe(204);
    expect(await live(tGoneProj.id)).toBe(false);

    // deleting the parent takes the tab on its child
    expect(await live(tS1.id)).toBe(true);
    expect((await t.http.delete(`/api/labels/${sprint.id}`).set(owner.auth)).status).toBe(204);
    expect(await live(tS1.id)).toBe(false);
    expect((await tabsOf(owner, projBoard.id)).length).toBe(0);
    // a device hears of the tombstones through the project's cursor
    const sync = (
      await t.http
        .get('/api/sync/changes')
        .set(owner.auth)
        .query({ cursors: JSON.stringify({ [project.spaceId]: 0 }) })
    ).body as SyncChangesDto;
    expect(
      sync.spaces[project.spaceId]!.tabs!.filter((x) => x.deletedAt)
        .map((x) => x.id)
        .sort(),
    ).toEqual([tWideProj.id, tGoneProj.id, tS1.id].sort());
  });

  it('duplicating a board copies its tabs', async () => {
    const team = await newTeam();
    const board = await newBoard(owner, team.spaceId);
    const a = await newLabel(team.spaceId, 'a');
    const b = await newLabel(team.spaceId, 'b');
    await newTab(board.id, a.id);
    await newTab(board.id, b.id);
    const copy = await t.http
      .post(`/api/boards/${board.id}/duplicate`)
      .set(owner.auth)
      .send({ id: uuid(), name: 'Copy' });
    expect(copy.status, JSON.stringify(copy.body)).toBe(201);
    const tabs = await tabsOf(owner, copy.body.id);
    expect(tabs.map((x) => x.labelId)).toEqual([a.id, b.id]);
    expect(tabs.every((x) => x.boardId === copy.body.id)).toBe(true);
  });

  it('tabs are in sync for people who see the board and left out for people who may not', async () => {
    const team = await newTeam();
    const board = await newBoard(owner, team.spaceId);
    const hidden = await newBoard(owner, team.spaceId);
    const a = await newLabel(team.spaceId, 'a');
    const tab = await newTab(board.id, a.id);
    const hiddenTab = await newTab(hidden.id, a.id);
    // hide the second board from members with an overwrite
    const hide = await t.http
      .put('/api/overwrites')
      .set(owner.auth)
      .send({
        targetKind: 'board',
        targetId: hidden.id,
        subjectKind: 'member',
        subjectId: member.id,
        allow: '0',
        deny: permissionsToString(Permission.VIEW_BOARDS),
      });
    expect(hide.status, JSON.stringify(hide.body)).toBe(200);
    const fetch = async (who: Account) =>
      (
        (
          await t.http
            .get('/api/sync/changes')
            .set(who.auth)
            .query({ cursors: JSON.stringify({ [team.spaceId]: 0 }) })
        ).body as SyncChangesDto
      ).spaces[team.spaceId]!;
    const mine = await fetch(owner);
    expect(mine.tabs!.map((x) => x.id).sort()).toEqual([tab.id, hiddenTab.id].sort());
    const theirs = await fetch(member);
    expect(theirs.hiddenBoards).toEqual([hidden.id]);
    expect(theirs.tabs!.map((x) => x.id)).toEqual([tab.id]);
    expect((await t.http.get(`/api/boards/${hidden.id}/tabs`).set(member.auth)).status).toBe(404);
    expect(await fetchEmpty(owner, team.spaceId, mine.cursor)).toEqual([]);
  });
});

async function fetchEmpty(who: Account, spaceId: string, cursor: number): Promise<BoardTabDto[]> {
  const res = (
    await t.http
      .get('/api/sync/changes')
      .set(who.auth)
      .query({ cursors: JSON.stringify({ [spaceId]: cursor }) })
  ).body as SyncChangesDto;
  return res.spaces[spaceId]!.tabs ?? [];
}
