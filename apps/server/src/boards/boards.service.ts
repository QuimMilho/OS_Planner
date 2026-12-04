import { ConflictException, Injectable } from '@nestjs/common';
import {
  comparePositions,
  evenPositions,
  Permission,
  permissionsToString,
  positionBetween,
  type BoardDetailDto,
  type BoardDto,
  type BoardMemberDto,
  type ColumnDto,
  type CreateBoardInput,
  type CreateColumnInput,
  type DeleteColumnInput,
  type DuplicateBoardInput,
  type OrderColumnsInput,
  type UpdateBoardInput,
  type UpdateColumnInput,
} from '@os-planner/shared';
import { BOARD_LIMITS, reconcileLabelColumn } from '@os-planner/shared/boards';
import { newId } from '../common/crypto.js';
import { ChangeSeqService } from '../prisma/change-seq.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { QuotaService } from '../quota/quota.service.js';
import { PermissionService } from '../spaces/permission.service.js';
import { idTaken, invalid, notFound } from '../tree/tree.error.js';
import { BoardEvents } from './board-events.js';
import { TASK_INCLUDE, toBoardDto, toColumnDto, toLabelDto, toTaskDto, taskBytes } from './board-views.js';
import { ColumnLabelsService } from './column-labels.service.js';
import { LabelsService } from './labels.service.js';
import { StatusesService } from './statuses.service.js';

const DEFAULT_COLUMNS = [
  { name: 'To do', kind: 'todo' },
  { name: 'Doing', kind: 'doing' },
  { name: 'Done', kind: 'done' },
] as const;

const byPosition = <T extends { position: string; id: string }>(a: T, b: T) => comparePositions(a, b);

/** Boards and their columns. Tasks live in TasksService. */
@Injectable()
export class BoardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly seq: ChangeSeqService,
    private readonly perms: PermissionService,
    private readonly quota: QuotaService,
    private readonly labels: LabelsService,
    private readonly events: BoardEvents,
    private readonly columnLabels: ColumnLabelsService,
    private readonly statuses: StatusesService,
  ) {}

  // ---------------------------------------------------------------- reading

  /** The boards of a space the person may see (archived ones included: the client decides how to show them). */
  async list(userId: string, spaceId: string): Promise<BoardDto[]> {
    await this.perms.requireBoardSpace(userId, spaceId);
    const hidden = await this.perms.hiddenBoards(userId, spaceId);
    const rows = await this.prisma.board.findMany({ where: { spaceId, deletedAt: null, ...(hidden.size && { id: { notIn: [...hidden] } }) } });
    return rows.sort(byPosition).map(toBoardDto);
  }

  /** The board with its columns, tasks (subtasks too), usable labels and the people who can be assigned. */
  async detail(userId: string, id: string): Promise<BoardDetailDto> {
    const access = await this.perms.requireBoard(userId, id);
    if (access.board.deletedAt) throw notFound();
    const [columns, tasks, labels, members] = await Promise.all([
      this.prisma.boardColumn.findMany({ where: { boardId: id, deletedAt: null } }),
      this.prisma.task.findMany({ where: { boardId: id, deletedAt: null }, include: TASK_INCLUDE }),
      this.labels.usable(access.board.spaceId),
      this.membersOf(access.board, access.chat?.teamId ?? null, userId),
    ]);
    return {
      board: toBoardDto(access.board),
      columns: columns.sort(byPosition).map(toColumnDto),
      tasks: tasks.map(toTaskDto).sort(byPosition),
      labels: labels.map(toLabelDto),
      members,
      permissions: permissionsToString(access.perms),
    };
  }

  /** Who can see the board and so may be assigned its tasks (the owner alone, for a personal board). */
  async membersOf(board: { id: string; spaceId: string }, teamId: string | null, ownerCandidate: string): Promise<BoardMemberDto[]> {
    let candidates: string[];
    if (teamId) candidates = (await this.prisma.teamMember.findMany({ where: { teamId }, select: { userId: true } })).map((m) => m.userId);
    else candidates = [ownerCandidate];
    const viewers = await this.perms.boardViewers(board, candidates);
    const ids = [...viewers];
    if (!ids.length) return [];
    const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true } });
    const nick = teamId ? new Map((await this.prisma.teamMember.findMany({ where: { teamId, userId: { in: ids } }, select: { userId: true, nickname: true } })).map((m) => [m.userId, m.nickname])) : new Map<string, string | null>();
    return users
      .map((u) => ({ userId: u.id, displayName: nick.get(u.id) || u.displayName }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName) || (a.userId < b.userId ? -1 : 1));
  }

  // ---------------------------------------------------------------- boards

  /** Idempotent: a repeat with the same id returns the board that exists. */
  async create(userId: string, spaceId: string, input: CreateBoardInput): Promise<BoardDto> {
    await this.perms.requireBoardSpace(userId, spaceId, Permission.MANAGE_BOARDS);
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, spaceId);
      const existing = await tx.board.findUnique({ where: { id: input.id } });
      if (existing) {
        if (existing.spaceId !== spaceId) throw idTaken();
        return toBoardDto(existing);
      }
      if ((await tx.board.count({ where: { spaceId, deletedAt: null } })) >= BOARD_LIMITS.boardsPerSpace) throw new ConflictException('board_limit_reached');
      const board = await tx.board.create({
        data: { id: input.id, spaceId, name: input.name, description: input.description ?? '', icon: input.icon ?? null, color: input.color ?? null, position: input.position, createdBy: userId, seq },
      });
      // Columns: the ones asked for, else a copy of the nearest status set (project, then team), else To do / Doing / Done.
      const columns = input.columns?.length ? input.columns : ((await this.statuses.defaultColumns(tx, spaceId)) ?? this.defaultColumns());
      if (new Set(columns.map((c) => c.id)).size !== columns.length) throw invalid('duplicate_column');
      const linked = columns.map((c) => c.labelId).filter((l): l is string => !!l);
      if (new Set(linked).size !== linked.length) throw new ConflictException('column_label_exists');
      await this.labels.assertUsable(tx, spaceId, linked);
      for (const c of columns) {
        if (await tx.boardColumn.findUnique({ where: { id: c.id }, select: { id: true } })) throw idTaken();
        await tx.boardColumn.create({
          data: { id: c.id, boardId: board.id, spaceId, name: c.name, position: c.position, kind: c.kind ?? 'custom', wipLimit: c.wipLimit ?? null, color: c.color ?? null, labelId: c.labelId ?? null, seq },
        });
      }
      await this.events.announceBoard(tx, board.id);
      return toBoardDto(board);
    });
  }

  private defaultColumns(): CreateColumnInput[] {
    const keys: string[] = [];
    let prev: string | null = null;
    for (let i = 0; i < DEFAULT_COLUMNS.length; i++) keys.push((prev = positionBetween(prev, null)));
    return DEFAULT_COLUMNS.map((c, i) => ({ id: newId(), name: c.name, position: keys[i]!, kind: c.kind }));
  }

  async update(userId: string, id: string, patch: UpdateBoardInput): Promise<BoardDto> {
    const access = await this.perms.requireBoard(userId, id, Permission.MANAGE_BOARDS);
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, access.board.spaceId);
      const current = await tx.board.findFirst({ where: { id, deletedAt: null } });
      if (!current) throw notFound();
      const row = await tx.board.update({
        where: { id },
        data: {
          ...(patch.name !== undefined && { name: patch.name }),
          ...(patch.description !== undefined && { description: patch.description }),
          ...(patch.icon !== undefined && { icon: patch.icon }),
          ...(patch.color !== undefined && { color: patch.color }),
          ...(patch.position !== undefined && { position: patch.position }),
          ...(patch.archived !== undefined && { archivedAt: patch.archived ? (current.archivedAt ?? new Date()) : null }),
          seq,
        },
      });
      await this.events.announceBoard(tx, id);
      return toBoardDto(row);
    });
  }

  /** Moves the board, its columns and its tasks to the trash under one timestamp (restore undoes exactly that). */
  async remove(userId: string, id: string): Promise<void> {
    const access = await this.perms.requireBoard(userId, id, Permission.MANAGE_BOARDS);
    await this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, access.board.spaceId);
      const current = await tx.board.findUnique({ where: { id } });
      if (!current || current.deletedAt) return;
      const deletedAt = new Date();
      await tx.board.update({ where: { id }, data: { deletedAt, seq } });
      await tx.boardColumn.updateMany({ where: { boardId: id, deletedAt: null }, data: { deletedAt, seq } });
      await tx.task.updateMany({ where: { boardId: id, deletedAt: null }, data: { deletedAt, seq } });
      await this.events.announceBoard(tx, id);
    });
  }

  async restore(userId: string, id: string): Promise<BoardDto> {
    const access = await this.perms.requireBoard(userId, id, Permission.MANAGE_BOARDS);
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, access.board.spaceId);
      const current = await tx.board.findUnique({ where: { id } });
      if (!current) throw notFound();
      if (!current.deletedAt) return toBoardDto(current);
      const stamp = current.deletedAt;
      const row = await tx.board.update({ where: { id }, data: { deletedAt: null, seq } });
      await tx.boardColumn.updateMany({ where: { boardId: id, deletedAt: stamp }, data: { deletedAt: null, seq } });
      await tx.task.updateMany({ where: { boardId: id, deletedAt: stamp }, data: { deletedAt: null, seq } });
      await this.events.announceBoard(tx, id);
      return toBoardDto(row);
    });
  }

  /** A copy in the same space: the same columns, and (with `withTasks`) the tasks with their labels, dates and an unticked checklist. */
  async duplicate(userId: string, id: string, input: DuplicateBoardInput): Promise<BoardDto> {
    const access = await this.perms.requireBoard(userId, id, Permission.MANAGE_BOARDS);
    if (access.board.deletedAt) throw notFound();
    const spaceId = access.board.spaceId;
    const canTasks = input.withTasks && (await this.perms.requireBoardSpace(userId, spaceId, Permission.CREATE_TASKS).then(() => true, () => false));
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, spaceId);
      const existing = await tx.board.findUnique({ where: { id: input.id } });
      if (existing) {
        if (existing.spaceId !== spaceId) throw idTaken();
        return toBoardDto(existing);
      }
      if ((await tx.board.count({ where: { spaceId, deletedAt: null } })) >= BOARD_LIMITS.boardsPerSpace) throw new ConflictException('board_limit_reached');
      const source = await tx.board.findUnique({ where: { id } });
      if (!source || source.deletedAt) throw notFound();
      const siblings = await tx.board.findMany({ where: { spaceId, deletedAt: null }, select: { id: true, position: true } });
      const last = siblings.sort(byPosition).at(-1)?.position ?? null;
      const copy = await tx.board.create({
        data: { id: input.id, spaceId, name: input.name ?? `${source.name} (copy)`.slice(0, BOARD_LIMITS.nameMax), description: source.description, icon: source.icon, color: source.color, position: positionBetween(last, null), createdBy: userId, seq },
      });
      const columns = (await tx.boardColumn.findMany({ where: { boardId: id, deletedAt: null } })).sort(byPosition);
      const columnMap = new Map<string, string>();
      for (const c of columns) {
        const cid = newId();
        columnMap.set(c.id, cid);
        await tx.boardColumn.create({ data: { id: cid, boardId: copy.id, spaceId, name: c.name, position: c.position, kind: c.kind, wipLimit: c.wipLimit, color: c.color, labelId: c.labelId, seq } });
      }
      if (canTasks) {
        const tasks = await tx.task.findMany({ where: { boardId: id, deletedAt: null }, include: TASK_INCLUDE });
        const idMap = new Map(tasks.map((t) => [t.id, newId()]));
        let bytes = 0;
        for (const t of tasks) bytes += taskBytes(t.title, t.description);
        await this.quota.chargeSpace(tx, spaceId, bytes);
        // parents first, so a subtask's parent exists when it is written
        for (const t of [...tasks].sort((a, b) => Number(!!a.parentTaskId) - Number(!!b.parentTaskId))) {
          const nid = idMap.get(t.id)!;
          await tx.task.create({
            data: {
              id: nid,
              boardId: copy.id,
              columnId: columnMap.get(t.columnId) ?? [...columnMap.values()][0]!,
              spaceId,
              parentTaskId: t.parentTaskId ? (idMap.get(t.parentTaskId) ?? null) : null,
              title: t.title,
              description: t.description ?? undefined,
              position: t.position,
              priority: t.priority,
              startAt: t.startAt,
              dueAt: t.dueAt,
              allDay: t.allDay,
              completedAt: t.completedAt,
              sizeBytes: taskBytes(t.title, t.description),
              createdBy: userId,
              seq,
              labels: { create: t.labels.map((l) => ({ labelId: l.labelId })) },
              checklist: { create: t.checklist.map((c) => ({ id: newId(), text: c.text, done: false, position: c.position })) },
            },
          });
          await tx.taskActivity.create({ data: { id: newId(), taskId: nid, actorId: userId, kind: 'created', data: { from: id } } });
        }
      }
      await this.events.announceBoard(tx, copy.id);
      return toBoardDto(copy);
    });
  }

  // ---------------------------------------------------------------- columns

  async createColumn(userId: string, boardId: string, input: CreateColumnInput): Promise<ColumnDto> {
    const access = await this.perms.requireBoard(userId, boardId, Permission.MANAGE_BOARDS);
    const spaceId = access.board.spaceId;
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, spaceId);
      const existing = await tx.boardColumn.findUnique({ where: { id: input.id } });
      if (existing) {
        if (existing.boardId !== boardId) throw idTaken();
        return toColumnDto(existing);
      }
      const board = await tx.board.findFirst({ where: { id: boardId, deletedAt: null } });
      if (!board) throw notFound();
      if ((await tx.boardColumn.count({ where: { boardId, deletedAt: null } })) >= BOARD_LIMITS.columnsPerBoard) throw new ConflictException('column_limit_reached');
      if (input.labelId) await this.columnLabels.assertLinkable(tx, spaceId, boardId, input.labelId);
      const row = await tx.boardColumn.create({
        data: { id: input.id, boardId, spaceId, name: input.name, position: input.position, kind: input.kind ?? 'custom', wipLimit: input.wipLimit ?? null, color: input.color ?? null, labelId: input.labelId ?? null, seq },
      });
      // The cards that already wear the label move in.
      if (row.labelId) await this.columnLabels.linkTasks(tx, row, seq, userId);
      await this.events.announceBoard(tx, boardId);
      return toColumnDto(row);
    });
  }

  async updateColumn(userId: string, id: string, patch: UpdateColumnInput): Promise<ColumnDto> {
    const column = await this.prisma.boardColumn.findUnique({ where: { id } });
    if (!column || column.deletedAt) throw notFound();
    const access = await this.perms.requireBoard(userId, column.boardId, Permission.MANAGE_BOARDS);
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, access.board.spaceId);
      const current = await tx.boardColumn.findFirst({ where: { id, deletedAt: null } });
      if (!current) throw notFound();
      const linking = patch.labelId !== undefined && patch.labelId !== null && patch.labelId !== current.labelId;
      if (linking) await this.columnLabels.assertLinkable(tx, access.board.spaceId, current.boardId, patch.labelId!, id);
      const row = await tx.boardColumn.update({
        where: { id },
        data: {
          ...(patch.name !== undefined && { name: patch.name }),
          ...(patch.position !== undefined && { position: patch.position }),
          ...(patch.kind !== undefined && { kind: patch.kind }),
          ...(patch.wipLimit !== undefined && { wipLimit: patch.wipLimit }),
          ...(patch.color !== undefined && { color: patch.color }),
          ...(patch.labelId !== undefined && { labelId: patch.labelId }),
          seq,
        },
      });
      // A task in a "done" column is complete: turning a column into one (or out of it) changes the tasks in it.
      if (patch.kind !== undefined && patch.kind !== current.kind) {
        if (patch.kind === 'done') await tx.task.updateMany({ where: { columnId: id, deletedAt: null, completedAt: null }, data: { completedAt: new Date(), seq } });
        else if (current.kind === 'done') await tx.task.updateMany({ where: { columnId: id, deletedAt: null, completedAt: { not: null } }, data: { completedAt: null, seq } });
      }
      // Linking moves every card of the board that wears the label into the column (unlinking changes nothing).
      if (linking) await this.columnLabels.linkTasks(tx, row, seq, userId);
      await this.events.announceBoard(tx, current.boardId);
      return toColumnDto(row);
    });
  }

  /** Puts the columns in the given order: every live column of the board exactly once (`422 bad_order` otherwise). */
  async orderColumns(userId: string, boardId: string, input: OrderColumnsInput): Promise<ColumnDto[]> {
    const access = await this.perms.requireBoard(userId, boardId, Permission.MANAGE_BOARDS);
    if (access.board.deletedAt) throw notFound();
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, access.board.spaceId);
      const live = await tx.boardColumn.findMany({ where: { boardId, deletedAt: null } });
      const ids = [...new Set(input.ids)];
      if (ids.length !== input.ids.length || ids.length !== live.length || live.some((c) => !ids.includes(c.id))) throw invalid('bad_order');
      const keys = evenPositions(ids.length);
      for (const [i, id] of ids.entries()) await tx.boardColumn.update({ where: { id }, data: { position: keys[i]!, seq } });
      await this.events.announceBoard(tx, boardId);
      return (await tx.boardColumn.findMany({ where: { boardId, deletedAt: null } })).sort(byPosition).map(toColumnDto);
    });
  }

  /** Deleting a column moves its tasks (and gives the column a tombstone). The board always keeps at least one column. */
  async removeColumn(userId: string, id: string, input: DeleteColumnInput): Promise<void> {
    const column = await this.prisma.boardColumn.findUnique({ where: { id } });
    if (!column) throw notFound();
    const access = await this.perms.requireBoard(userId, column.boardId, Permission.MANAGE_BOARDS);
    await this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, access.board.spaceId);
      const current = await tx.boardColumn.findUnique({ where: { id } });
      if (!current || current.deletedAt) return;
      const others = await tx.boardColumn.findMany({ where: { boardId: current.boardId, deletedAt: null, id: { not: id } } });
      if (!others.length) throw invalid('last_column');
      const tasks = await tx.task.findMany({ where: { columnId: id, deletedAt: null }, select: { id: true, parentTaskId: true, position: true, labels: { select: { labelId: true } } } });
      if (tasks.length) {
        const target = others.find((c) => c.id === input.moveTo);
        if (!target) throw invalid('move_to_required');
        const inTarget = await tx.task.findMany({ where: { columnId: target.id, deletedAt: null, parentTaskId: null }, select: { id: true, position: true } });
        let last = inTarget.sort(byPosition).at(-1)?.position ?? null;
        // The moved cards lose the label of the deleted column and gain the one of the target (the deleted column still counts for the rules).
        const ruleColumns = [...others, current];
        for (const t of [...tasks].filter((x) => !x.parentTaskId).sort(byPosition)) {
          last = positionBetween(last, null);
          const have = t.labels.map((l) => l.labelId);
          const moved = reconcileLabelColumn({ columnId: id, labelIds: have }, { columnId: target.id }, ruleColumns);
          const added = moved.labelIds.filter((l) => !have.includes(l));
          const removed = have.filter((l) => !moved.labelIds.includes(l));
          if (added.length) await tx.taskLabel.createMany({ data: added.map((labelId) => ({ taskId: t.id, labelId })) });
          if (removed.length) await tx.taskLabel.deleteMany({ where: { taskId: t.id, labelId: { in: removed } } });
          await tx.task.update({ where: { id: t.id }, data: { columnId: target.id, position: last, seq, ...(target.kind === 'done' ? { completedAt: new Date() } : column.kind === 'done' ? { completedAt: null } : {}) } });
        }
        await tx.task.updateMany({ where: { columnId: id, deletedAt: null, parentTaskId: { not: null } }, data: { columnId: target.id, seq } });
      }
      await tx.boardColumn.update({ where: { id }, data: { deletedAt: new Date(), seq } });
      await this.events.announceBoard(tx, current.boardId);
    });
  }
}
