import { ConflictException, Injectable } from '@nestjs/common';
import {
  comparePositions,
  evenPositions,
  Permission,
  positionBetween,
  SPACE_STATUS_EVENTS,
  type ApplyStatusesResultDto,
  type ColumnKind,
  type CreateColumnInput,
  type CreateStatusInput,
  type OrderStatusesInput,
  type SpaceStatusDto,
  type UpdateStatusInput,
} from '@os-planner/shared';
import { BOARD_LIMITS } from '@os-planner/shared/boards';
import { newId } from '../common/crypto.js';
import type { BoardColumn, SpaceStatus } from '../generated/prisma/client.js';
import { ChangeSeqService } from '../prisma/change-seq.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PermissionService } from '../spaces/permission.service.js';
import { idTaken, invalid, notFound } from '../tree/tree.error.js';
import { BoardEvents } from './board-events.js';
import { toStatusDto } from './board-views.js';
import { ColumnLabelsService } from './column-labels.service.js';
import { LabelsService } from './labels.service.js';

type Db = PrismaService | Tx;

const byPosition = <T extends { position: string; id: string }>(a: T, b: T) => comparePositions(a, b);

/** Names are compared ignoring case and accents, like the database does. */
const norm = (s: string): string => s.trim().normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

interface BoardPlan {
  boardId: string;
  adds: { status: SpaceStatus; position: string; labelId: string | null }[];
}

interface ApplyPlan {
  boards: BoardPlan[];
  skipped: number;
}

/**
 * The default columns ("statuses") of a team or project space (phase 26). A status set is a template: a board that is made takes a
 * copy of the first non-empty set found walking up from its own space (its project chain, then its team), and "Apply to existing
 * boards" adds what the boards of that one space are missing. Nothing is a live link: boards keep their own columns.
 */
@Injectable()
export class StatusesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly seq: ChangeSeqService,
    private readonly perms: PermissionService,
    private readonly labels: LabelsService,
    private readonly columnLabels: ColumnLabelsService,
    private readonly events: BoardEvents,
  ) {}

  // ---------------------------------------------------------------- reading

  async list(userId: string, spaceId: string): Promise<SpaceStatusDto[]> {
    await this.perms.requireBoardSpace(userId, spaceId);
    const rows = await this.prisma.spaceStatus.findMany({ where: { spaceId, deletedAt: null } });
    return rows.sort(byPosition).map(toStatusDto);
  }

  /**
   * The columns a new board of the space starts with: a copy of the nearest non-empty status set (the space's own, then its
   * ancestors'), or null when there is none (the caller then uses the built-in To do / Doing / Done). A label that the board's
   * space cannot use, or that an earlier status already took, is left out of the copy.
   */
  async defaultColumns(db: Db, spaceId: string): Promise<CreateColumnInput[] | null> {
    const chain = [spaceId, ...(await this.labels.ancestorSpaces(db, spaceId))];
    for (const id of chain) {
      const rows = (await db.spaceStatus.findMany({ where: { spaceId: id, deletedAt: null } })).sort(byPosition);
      if (!rows.length) continue;
      const usable = new Set((await this.labels.usable(spaceId, db)).map((l) => l.id));
      const taken = new Set<string>();
      return rows.map((s) => {
        const labelId = s.labelId && usable.has(s.labelId) && !taken.has(s.labelId) ? s.labelId : null;
        if (labelId) taken.add(labelId);
        return { id: newId(), name: s.name, position: s.position, kind: s.kind as ColumnKind, color: s.color ?? undefined, wipLimit: s.wipLimit, labelId };
      });
    }
    return null;
  }

  // ---------------------------------------------------------------- writing

  /** A status set belongs to a team or a project: a personal space has none. */
  private async assertStatusSpace(userId: string, spaceId: string): Promise<void> {
    const access = await this.perms.requireBoardSpace(userId, spaceId, Permission.MANAGE_BOARDS);
    if (access.space.kind === 'personal') throw invalid('statuses_not_for_personal');
  }

  /** `409 status_label_exists` when another live status of the space is already linked to the label. */
  private async assertFreeLabel(tx: Tx, spaceId: string, labelId: string, exceptId?: string): Promise<void> {
    const n = await tx.spaceStatus.count({ where: { spaceId, deletedAt: null, labelId, ...(exceptId && { id: { not: exceptId } }) } });
    if (n) throw new ConflictException('status_label_exists');
  }

  /** Idempotent: a repeat with the same id returns the status that exists. */
  async create(userId: string, spaceId: string, input: CreateStatusInput): Promise<SpaceStatusDto> {
    await this.assertStatusSpace(userId, spaceId);
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, spaceId);
      const existing = await tx.spaceStatus.findUnique({ where: { id: input.id } });
      if (existing) {
        if (existing.spaceId !== spaceId) throw idTaken();
        return toStatusDto(existing);
      }
      const live = await tx.spaceStatus.findMany({ where: { spaceId, deletedAt: null } });
      if (live.length >= BOARD_LIMITS.statusesPerSpace) throw new ConflictException('status_limit_reached');
      if (input.labelId) {
        await this.labels.assertUsable(tx, spaceId, [input.labelId]);
        await this.assertFreeLabel(tx, spaceId, input.labelId);
      }
      const position = input.position ?? positionBetween([...live].sort(byPosition).at(-1)?.position ?? null, null);
      const row = await tx.spaceStatus.create({
        data: { id: input.id, spaceId, name: input.name, kind: input.kind ?? 'custom', color: input.color ?? null, labelId: input.labelId ?? null, wipLimit: input.wipLimit ?? null, position, seq },
      });
      this.events.emitStatus(tx, SPACE_STATUS_EVENTS.created, spaceId, row.id);
      return toStatusDto(row);
    });
  }

  async update(userId: string, id: string, patch: UpdateStatusInput): Promise<SpaceStatusDto> {
    const status = await this.prisma.spaceStatus.findUnique({ where: { id } });
    if (!status || status.deletedAt) throw notFound();
    await this.assertStatusSpace(userId, status.spaceId);
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, status.spaceId);
      const current = await tx.spaceStatus.findFirst({ where: { id, deletedAt: null } });
      if (!current) throw notFound();
      if (patch.labelId) {
        await this.labels.assertUsable(tx, current.spaceId, [patch.labelId]);
        await this.assertFreeLabel(tx, current.spaceId, patch.labelId, id);
      }
      if (patch.position !== undefined) {
        try {
          positionBetween(patch.position, null);
        } catch {
          throw invalid('bad_position');
        }
      }
      const row = await tx.spaceStatus.update({
        where: { id },
        data: {
          ...(patch.name !== undefined && { name: patch.name }),
          ...(patch.kind !== undefined && { kind: patch.kind }),
          ...(patch.color !== undefined && { color: patch.color }),
          ...(patch.labelId !== undefined && { labelId: patch.labelId }),
          ...(patch.wipLimit !== undefined && { wipLimit: patch.wipLimit }),
          ...(patch.position !== undefined && { position: patch.position }),
          seq,
        },
      });
      this.events.emitStatus(tx, SPACE_STATUS_EVENTS.updated, row.spaceId, id);
      return toStatusDto(row);
    });
  }

  async remove(userId: string, id: string): Promise<void> {
    const status = await this.prisma.spaceStatus.findUnique({ where: { id } });
    if (!status) throw notFound();
    await this.assertStatusSpace(userId, status.spaceId);
    await this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, status.spaceId);
      const current = await tx.spaceStatus.findUnique({ where: { id } });
      if (!current || current.deletedAt) return;
      await tx.spaceStatus.update({ where: { id }, data: { deletedAt: new Date(), seq } });
      this.events.emitStatus(tx, SPACE_STATUS_EVENTS.deleted, status.spaceId, id);
    });
  }

  /** Puts the statuses in the given order: every live status of the space exactly once (`422 bad_order` otherwise). */
  async order(userId: string, spaceId: string, input: OrderStatusesInput): Promise<SpaceStatusDto[]> {
    await this.assertStatusSpace(userId, spaceId);
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, spaceId);
      const live = await tx.spaceStatus.findMany({ where: { spaceId, deletedAt: null } });
      const ids = [...new Set(input.ids)];
      if (ids.length !== input.ids.length || ids.length !== live.length || live.some((s) => !ids.includes(s.id))) throw invalid('bad_order');
      const keys = evenPositions(ids.length);
      const out: SpaceStatus[] = [];
      for (const [i, id] of ids.entries()) {
        const row = await tx.spaceStatus.update({ where: { id }, data: { position: keys[i]!, seq } });
        out.push(row);
        this.events.emitStatus(tx, SPACE_STATUS_EVENTS.updated, spaceId, id);
      }
      return out.sort(byPosition).map(toStatusDto);
    });
  }

  // ---------------------------------------------------------------- apply to the existing boards

  /**
   * Adds the statuses a board is missing (by name, ignoring case and accents) to every board of **this space**, in the order of the
   * set and right after the last column of the board that came from the set (else at the end). It never removes, renames or
   * reorders a column; a board that would pass the columns limit is skipped and counted. The dry run and the real run share
   * `plan`, so they report the same numbers.
   */
  async apply(userId: string, spaceId: string, dryRun: boolean): Promise<ApplyStatusesResultDto> {
    await this.assertStatusSpace(userId, spaceId);
    return this.prisma.fresh(async (tx) => {
      if (dryRun) return this.counts(await this.plan(tx, spaceId));
      const seq = await this.seq.next(tx, spaceId);
      const plan = await this.plan(tx, spaceId);
      for (const b of plan.boards) {
        for (const add of b.adds) {
          const column = await tx.boardColumn.create({
            data: { id: newId(), boardId: b.boardId, spaceId, name: add.status.name, position: add.position, kind: add.status.kind, wipLimit: add.status.wipLimit, color: add.status.color, labelId: add.labelId, seq },
          });
          if (column.labelId) await this.columnLabels.linkTasks(tx, column, seq, userId);
        }
        await this.events.announceBoard(tx, b.boardId);
      }
      return this.counts(plan);
    });
  }

  private counts(plan: ApplyPlan): ApplyStatusesResultDto {
    return { boards: plan.boards.length, columnsAdded: plan.boards.reduce((n, b) => n + b.adds.length, 0), skipped: plan.skipped };
  }

  private async plan(tx: Tx, spaceId: string): Promise<ApplyPlan> {
    const statuses = (await tx.spaceStatus.findMany({ where: { spaceId, deletedAt: null } })).sort(byPosition);
    if (!statuses.length) return { boards: [], skipped: 0 };
    const usable = new Set((await this.labels.usable(spaceId, tx)).map((l) => l.id));
    const setNames = new Set(statuses.map((s) => norm(s.name)));
    const boards = (await tx.board.findMany({ where: { spaceId, deletedAt: null, archivedAt: null } })).sort(byPosition);
    const out: BoardPlan[] = [];
    let skipped = 0;
    for (const board of boards) {
      const columns: BoardColumn[] = (await tx.boardColumn.findMany({ where: { boardId: board.id, deletedAt: null } })).sort(byPosition);
      const have = new Set(columns.map((c) => norm(c.name)));
      const missing: SpaceStatus[] = [];
      for (const s of statuses) {
        const key = norm(s.name);
        if (have.has(key)) continue;
        have.add(key);
        missing.push(s);
      }
      if (!missing.length) continue;
      if (columns.length + missing.length > BOARD_LIMITS.columnsPerBoard) {
        skipped++;
        continue;
      }
      let anchor = -1;
      columns.forEach((c, i) => {
        if (setNames.has(norm(c.name))) anchor = i;
      });
      if (anchor < 0) anchor = columns.length - 1;
      let prev: string | null = columns[anchor]?.position ?? null;
      const next: string | null = columns[anchor + 1]?.position ?? null;
      const used = new Set(columns.map((c) => c.labelId).filter((l): l is string => !!l));
      const adds: BoardPlan['adds'] = [];
      for (const status of missing) {
        const position = positionBetween(prev, next);
        prev = position;
        const labelId = status.labelId && usable.has(status.labelId) && !used.has(status.labelId) ? status.labelId : null;
        if (labelId) used.add(labelId);
        adds.push({ status, position, labelId });
      }
      out.push({ boardId: board.id, adds });
    }
    return { boards: out, skipped };
  }
}
