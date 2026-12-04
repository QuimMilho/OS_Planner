import { ConflictException, Injectable } from '@nestjs/common';
import {
  BOARD_EVENTS,
  comparePositions,
  evenPositions,
  Permission,
  positionBetween,
  type BoardTabDto,
  type CreateBoardTabInput,
  type OrderBoardTabsInput,
  type UpdateBoardTabInput,
} from '@os-planner/shared';
import { BOARD_LIMITS } from '@os-planner/shared/boards';
import { newId } from '../common/crypto.js';
import type { BoardTab } from '../generated/prisma/client.js';
import { ChangeSeqService } from '../prisma/change-seq.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PermissionService } from '../spaces/permission.service.js';
import { idTaken, invalid, notFound } from '../tree/tree.error.js';
import { BoardEvents } from './board-events.js';
import { toBoardTabDto } from './board-views.js';
import { LabelsService } from './labels.service.js';

const byPosition = (a: BoardTab, b: BoardTab) => comparePositions(a, b);

/**
 * The shared tabs of a board (phase 19): each is a saved label filter, the same for everyone who sees the board. Reading is for
 * whoever sees the board, writing needs MANAGE_BOARDS. The label must be usable in the board's space, so a tab cannot point at a
 * label of a team the viewer is not in.
 */
@Injectable()
export class BoardTabsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly seq: ChangeSeqService,
    private readonly perms: PermissionService,
    private readonly labels: LabelsService,
    private readonly events: BoardEvents,
  ) {}

  async list(userId: string, boardId: string): Promise<BoardTabDto[]> {
    const access = await this.perms.requireBoard(userId, boardId);
    if (access.board.deletedAt) throw notFound();
    const rows = await this.prisma.boardTab.findMany({ where: { boardId, deletedAt: null } });
    return rows.sort(byPosition).map(toBoardTabDto);
  }

  /** Idempotent: a repeat with the same id returns the tab that exists. The new tab goes last. */
  async create(userId: string, boardId: string, input: CreateBoardTabInput): Promise<BoardTabDto> {
    const access = await this.perms.requireBoard(userId, boardId, Permission.MANAGE_BOARDS);
    if (access.board.deletedAt) throw notFound();
    const spaceId = access.board.spaceId;
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, spaceId);
      const id = input.id ?? newId();
      const existing = await tx.boardTab.findUnique({ where: { id } });
      if (existing) {
        if (existing.boardId !== boardId) throw idTaken();
        return toBoardTabDto(existing);
      }
      const board = await tx.board.findFirst({ where: { id: boardId, deletedAt: null } });
      if (!board) throw notFound();
      await this.labels.assertUsable(tx, spaceId, [input.labelId]);
      const live = await tx.boardTab.findMany({ where: { boardId, deletedAt: null } });
      if (live.length >= BOARD_LIMITS.tabsPerBoard)
        throw new ConflictException('tab_limit_reached');
      if (live.some((t) => t.labelId === input.labelId)) throw new ConflictException('tab_exists');
      const row = await tx.boardTab.create({
        data: {
          id,
          boardId,
          spaceId,
          labelId: input.labelId,
          position: positionBetween([...live].sort(byPosition).at(-1)?.position ?? null, null),
          seq,
        },
      });
      this.events.emit(tx, BOARD_EVENTS.tabCreated, {
        spaceId,
        boardId,
        id,
        payload: toBoardTabDto(row),
      });
      return toBoardTabDto(row);
    });
  }

  async update(userId: string, id: string, patch: UpdateBoardTabInput): Promise<BoardTabDto> {
    const tab = await this.findTab(id);
    const access = await this.perms.requireBoard(userId, tab.boardId, Permission.MANAGE_BOARDS);
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, access.board.spaceId);
      const current = await tx.boardTab.findFirst({ where: { id, deletedAt: null } });
      if (!current) throw notFound();
      this.assertPosition(patch.position);
      // A concurrent move is last-writer-wins on the position: there is nothing else on a tab to conflict.
      const row = await tx.boardTab.update({
        where: { id },
        data: { position: patch.position, seq },
      });
      this.events.emit(tx, BOARD_EVENTS.tabUpdated, {
        spaceId: row.spaceId,
        boardId: row.boardId,
        id,
        payload: toBoardTabDto(row),
      });
      return toBoardTabDto(row);
    });
  }

  async remove(userId: string, id: string): Promise<void> {
    const tab = await this.findTab(id, true);
    const access = await this.perms.requireBoard(userId, tab.boardId, Permission.MANAGE_BOARDS);
    await this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, access.board.spaceId);
      const current = await tx.boardTab.findUnique({ where: { id } });
      if (!current || current.deletedAt) return;
      const row = await tx.boardTab.update({ where: { id }, data: { deletedAt: new Date(), seq } });
      this.events.emit(tx, BOARD_EVENTS.tabDeleted, {
        spaceId: row.spaceId,
        boardId: row.boardId,
        id,
        payload: toBoardTabDto(row),
      });
    });
  }

  /** Puts the tabs in the given order: every live tab of the board exactly once. */
  async order(userId: string, boardId: string, input: OrderBoardTabsInput): Promise<BoardTabDto[]> {
    const access = await this.perms.requireBoard(userId, boardId, Permission.MANAGE_BOARDS);
    if (access.board.deletedAt) throw notFound();
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, access.board.spaceId);
      const live = await tx.boardTab.findMany({ where: { boardId, deletedAt: null } });
      const ids = [...new Set(input.ids)];
      if (
        ids.length !== input.ids.length ||
        ids.length !== live.length ||
        live.some((t) => !ids.includes(t.id))
      )
        throw invalid('bad_order');
      const keys = evenPositions(ids.length);
      const out: BoardTab[] = [];
      for (const [i, id] of ids.entries()) {
        const row = await tx.boardTab.update({ where: { id }, data: { position: keys[i]!, seq } });
        out.push(row);
        this.events.emit(tx, BOARD_EVENTS.tabUpdated, {
          spaceId: row.spaceId,
          boardId,
          id,
          payload: toBoardTabDto(row),
        });
      }
      return out.sort(byPosition).map(toBoardTabDto);
    });
  }

  /** Copies the live tabs of a board onto another (a duplicate); the labels are the same ones. */
  async copy(
    tx: Tx,
    fromBoardId: string,
    toBoardId: string,
    spaceId: string,
    seq: bigint,
  ): Promise<void> {
    const tabs = (
      await tx.boardTab.findMany({ where: { boardId: fromBoardId, deletedAt: null } })
    ).sort(byPosition);
    for (const t of tabs)
      await tx.boardTab.create({
        data: {
          id: newId(),
          boardId: toBoardId,
          spaceId,
          labelId: t.labelId,
          position: t.position,
          seq,
        },
      });
  }

  private async findTab(id: string, allowDeleted = false): Promise<BoardTab> {
    const tab = await this.prisma.boardTab.findUnique({ where: { id } });
    if (!tab || (!allowDeleted && tab.deletedAt)) throw notFound();
    return tab;
  }

  private assertPosition(position: string): void {
    try {
      positionBetween(position, null);
    } catch {
      throw invalid('bad_position');
    }
  }
}
