import { Injectable } from '@nestjs/common';
import { BOARD_EVENTS, comparePositions, SPACE_STATUS_EVENTS } from '@os-planner/shared';
import { EventBus } from '../events/event-bus.js';
import type { Tx } from '../prisma/prisma.service.js';
import { toBoardDto, toColumnDto } from './board-views.js';

type BoardEventName = (typeof BOARD_EVENTS)[keyof typeof BOARD_EVENTS];
type StatusEventName = (typeof SPACE_STATUS_EVENTS)[keyof typeof SPACE_STATUS_EVENTS];

/**
 * What the boards feature announces. The row itself goes to the room of its board (`board:<id>`, which only people who may see
 * the board can be in); the room of the space (`space:<id>`, everybody who sees the space) hears only that something changed
 * and where, never what, so a board that is hidden from somebody stays hidden.
 */
@Injectable()
export class BoardEvents {
  constructor(private readonly bus: EventBus) {}

  /** Announces after the transaction commits. `id` is the row that changed (a task, a column, a label or a comment). */
  emit(tx: Tx, name: BoardEventName, args: { spaceId: string; boardId: string | null; id: string; payload: unknown }): void {
    const { spaceId, boardId, id, payload } = args;
    if (boardId) this.bus.publishAfterCommit(tx, 'room.event', { rooms: [`board:${boardId}`], name, payload });
    this.bus.publishAfterCommit(tx, 'room.event', { rooms: [`space:${spaceId}`], name, payload: { spaceId, boardId, id } });
  }

  /** Tells the board's room its board and columns (what a viewer needs to redraw the frame). */
  async announceBoard(tx: Tx, boardId: string): Promise<void> {
    const board = await tx.board.findUniqueOrThrow({ where: { id: boardId } });
    const columns = await tx.boardColumn.findMany({ where: { boardId } });
    this.emit(tx, BOARD_EVENTS.boardUpdated, {
      spaceId: board.spaceId,
      boardId,
      id: boardId,
      payload: { board: toBoardDto(board), columns: columns.sort((a, b) => comparePositions(a, b)).map(toColumnDto) },
    });
  }

  /** The default statuses of a space changed (phase 26): the space room hears only where and what, like every space event. */
  emitStatus(tx: Tx, name: StatusEventName, spaceId: string, id: string): void {
    this.bus.publishAfterCommit(tx, 'room.event', { rooms: [`space:${spaceId}`], name, payload: { spaceId, id } });
  }
}
