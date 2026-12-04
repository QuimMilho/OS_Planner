import { ConflictException, Injectable } from '@nestjs/common';
import { BOARD_EVENTS, comparePositions, nextFieldSeq, positionBetween, type FieldSeq } from '@os-planner/shared';
import { reconcileLabelColumn } from '@os-planner/shared/boards';
import type { BoardColumn } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { BoardEvents } from './board-events.js';
import { TASK_INCLUDE, toTaskDto } from './board-views.js';
import { LabelsService } from './labels.service.js';
import { TaskAccess } from './task-access.js';

type Db = PrismaService | Tx;

/**
 * Label columns (phase 26): a column linked to a label holds exactly the cards that wear it. The pure rules are
 * `reconcileLabelColumn` in the shared package; this is what the server needs around them: the board's columns, the checks when a
 * column is linked, and the one-time move of the cards that already wear the label.
 */
@Injectable()
export class ColumnLabelsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly labels: LabelsService,
    private readonly events: BoardEvents,
    private readonly access: TaskAccess,
  ) {}

  /** The live columns of a board, in order. */
  async columns(db: Db, boardId: string): Promise<BoardColumn[]> {
    return (await db.boardColumn.findMany({ where: { boardId, deletedAt: null } })).sort((a, b) => comparePositions(a, b));
  }

  /**
   * A column may be linked to a label that is usable in the board's space and that no other live column of the board is linked to
   * (`409 column_label_exists`). Checked in code under the space lock, like the other limits.
   */
  async assertLinkable(tx: Tx, spaceId: string, boardId: string, labelId: string, exceptColumnId?: string): Promise<void> {
    await this.labels.assertUsable(tx, spaceId, [labelId]);
    const taken = await tx.boardColumn.count({ where: { boardId, deletedAt: null, labelId, ...(exceptColumnId && { id: { not: exceptColumnId } }) } });
    if (taken) throw new ConflictException('column_label_exists');
  }

  /**
   * Makes the cards of the board agree with a column that was just linked: every card that wears the label moves into the column
   * (at the end, in the order it had) and the cards already in the column get the label. The labels of the other label columns come
   * off the cards that moved (rule 1). Called inside the transaction, after the space lock, with the column already linked.
   */
  async linkTasks(tx: Tx, column: BoardColumn, seq: bigint, actorId: string | null): Promise<number> {
    const labelId = column.labelId;
    if (!labelId) return 0;
    const columns = await this.columns(tx, column.boardId);
    const positionOf = new Map(columns.map((c) => [c.id, c]));
    const wearing = await tx.task.findMany({ where: { boardId: column.boardId, deletedAt: null, parentTaskId: null, labels: { some: { labelId } } }, include: TASK_INCLUDE });
    const wearingIds = new Set(wearing.map((t) => t.id));
    const inside = (await tx.task.findMany({ where: { columnId: column.id, deletedAt: null, parentTaskId: null }, include: TASK_INCLUDE })).filter((t) => !wearingIds.has(t.id));
    const arriving = wearing.filter((t) => t.columnId !== column.id).sort((a, b) => comparePositions(positionOf.get(a.columnId) ?? { id: a.columnId, position: '' }, positionOf.get(b.columnId) ?? { id: b.columnId, position: '' }) || comparePositions(a, b));

    const stay = [...wearing.filter((t) => t.columnId === column.id), ...inside];
    let last = (await tx.task.findMany({ where: { columnId: column.id, deletedAt: null, parentTaskId: null, id: { notIn: arriving.map((t) => t.id) } }, select: { position: true, id: true } })).sort((a, b) => comparePositions(a, b)).at(-1)?.position ?? null;
    const names = new Map((await tx.label.findMany({ where: { id: { in: [...new Set([...columns.map((c) => c.labelId).filter((l): l is string => !!l)])] } } })).map((l) => [l.id, l.name]));
    let touched = 0;

    for (const task of [...arriving, ...stay]) {
      const result = reconcileLabelColumn({ columnId: task.columnId, labelIds: task.labels.map((l) => l.labelId) }, { columnId: column.id }, columns);
      const oldLabels = task.labels.map((l) => l.labelId);
      const added = result.labelIds.filter((l) => !oldLabels.includes(l));
      const removed = oldLabels.filter((l) => !result.labelIds.includes(l));
      if (!result.columnChanged && !added.length && !removed.length) continue;
      const fields = ['labelIds'];
      const data: Record<string, unknown> = { seq };
      if (result.columnChanged) {
        last = positionBetween(last, null);
        data.columnId = column.id;
        data.position = last;
        fields.push('place');
        if (column.kind === 'done' && !task.completedAt) {
          data.completedAt = new Date();
          fields.push('completed');
        } else if (column.kind !== 'done' && task.completedAt && positionOf.get(task.columnId)?.kind === 'done') {
          data.completedAt = null;
          fields.push('completed');
        }
        await tx.task.updateMany({ where: { parentTaskId: task.id, deletedAt: null }, data: { columnId: column.id, seq } });
      }
      data.fieldSeq = nextFieldSeq((task.fieldSeq as FieldSeq | null) ?? null, fields, Number(seq));
      if (added.length) await tx.taskLabel.createMany({ data: added.map((l) => ({ taskId: task.id, labelId: l })) });
      if (removed.length) await tx.taskLabel.deleteMany({ where: { taskId: task.id, labelId: { in: removed } } });
      await tx.task.update({ where: { id: task.id }, data });
      if (result.columnChanged) await this.access.log(tx, task.id, actorId, 'moved', { from: positionOf.get(task.columnId)?.name ?? null, to: column.name, viaLink: true });
      for (const l of added) await this.access.log(tx, task.id, actorId, 'labeled', { labelId: l, name: names.get(l) ?? null, viaColumn: true });
      for (const l of removed) await this.access.log(tx, task.id, actorId, 'unlabeled', { labelId: l, name: names.get(l) ?? null, viaColumn: true });
      const fresh = await tx.task.findUniqueOrThrow({ where: { id: task.id }, include: TASK_INCLUDE });
      this.events.emit(tx, BOARD_EVENTS.taskUpdated, { spaceId: fresh.spaceId, boardId: fresh.boardId, id: fresh.id, payload: toTaskDto(fresh) });
      touched++;
    }
    return touched;
  }
}
