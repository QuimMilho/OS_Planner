import { ConflictException, Injectable } from '@nestjs/common';
import {
  BOARD_EVENTS,
  nextFieldSeq,
  SPACE_STATUS_EVENTS,
  Permission,
  type CreateLabelInput,
  type FieldSeq,
  type GroupLabelsResultDto,
  type LabelDto,
  type UpdateLabelInput,
} from '@os-planner/shared';
import { BOARD_LIMITS, naturalCompare, splitLabelName } from '@os-planner/shared/boards';
import { newId } from '../common/crypto.js';
import type { Label } from '../generated/prisma/client.js';
import { ChangeSeqService } from '../prisma/change-seq.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PermissionService, chainIdsOf } from '../spaces/permission.service.js';
import { idTaken, invalid, notFound } from '../tree/tree.error.js';
import { BoardEvents } from './board-events.js';
import { TASK_INCLUDE, toLabelDto, toTaskDto } from './board-views.js';
import { TaskAccess } from './task-access.js';

type Db = PrismaService | Tx;

/** Names are compared the way the database does: ignoring case and accents. */
const norm = (s: string): string => s.trim().normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/**
 * Labels of a team, a project or a personal space. A team's inheritable labels are also usable in its projects, and a project's in
 * its sub-projects (never the other way up). Deleting a label takes it off every task that wears it, in whichever space that task is.
 *
 * Phase 19: a label can have children (`sprint` → `sprint:01`). A child lives in its parent's space and follows its `inheritable`;
 * deleting a parent deletes its children; and when a label goes (or stops being inheritable) the columns and statuses linked to it
 * (phase 26) are unlinked: the column and its cards stay.
 */
@Injectable()
export class LabelsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly seq: ChangeSeqService,
    private readonly perms: PermissionService,
    private readonly events: BoardEvents,
    private readonly access: TaskAccess,
  ) {}

  /** The spaces above this one (a project's parents, then its team), nearest first: where inheritable labels come from. */
  async ancestorSpaces(db: Db, spaceId: string): Promise<string[]> {
    const space = await db.space.findUnique({ where: { id: spaceId }, select: { kind: true, projectId: true } });
    if (space?.kind !== 'project' || !space.projectId) return [];
    const project = await db.project.findUnique({ where: { id: space.projectId }, select: { path: true, teamId: true } });
    if (!project) return [];
    const above = chainIdsOf(project.path).slice(0, -1).reverse();
    const parents = above.length ? await db.project.findMany({ where: { id: { in: above } }, select: { id: true, spaceId: true } }) : [];
    const bySpace = new Map(parents.map((p) => [p.id, p.spaceId]));
    const team = await db.space.findUnique({ where: { teamId: project.teamId }, select: { id: true } });
    return [...above.map((id) => bySpace.get(id)).filter((s): s is string => !!s), ...(team ? [team.id] : [])];
  }

  /** The labels a board of this space may use: the space's own and the inheritable ones above it. */
  async usable(spaceId: string, db: Db = this.prisma): Promise<Label[]> {
    const above = await this.ancestorSpaces(db, spaceId);
    return db.label.findMany({
      where: { deletedAt: null, OR: [{ spaceId }, ...(above.length ? [{ spaceId: { in: above }, inheritable: true }] : [])] },
    });
  }

  /** Throws unless every id is a live label usable in the space. */
  async assertUsable(db: Db, spaceId: string, ids: readonly string[], known?: readonly Label[]): Promise<void> {
    if (!ids.length) return;
    const ok = new Set((known ?? (await this.usable(spaceId, db))).map((l) => l.id));
    if (ids.some((id) => !ok.has(id))) throw invalid('unknown_label');
  }

  async list(userId: string, spaceId: string): Promise<LabelDto[]> {
    await this.perms.requireBoardSpace(userId, spaceId);
    const rows = await this.usable(spaceId);
    return rows.map(toLabelDto).sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : a.id < b.id ? -1 : 1));
  }

  // ---------------------------------------------------------------- create, change, delete

  async create(userId: string, spaceId: string, input: CreateLabelInput): Promise<LabelDto> {
    await this.perms.requireBoardSpace(userId, spaceId, Permission.MANAGE_LABELS);
    return this.prisma.fresh(async (tx) => {
      const seq = await this.seq.next(tx, spaceId);
      const existing = await tx.label.findUnique({ where: { id: input.id } });
      if (existing) {
        if (existing.spaceId !== spaceId) throw idTaken();
        return toLabelDto(existing);
      }
      let inheritable = input.inheritable ?? true;
      if (input.parentId) {
        // A child lives in its parent's space, one level deep, and follows the parent's `inheritable`.
        const parent = await tx.label.findFirst({ where: { id: input.parentId, spaceId, deletedAt: null } });
        if (!parent) throw invalid('unknown_label');
        if (parent.parentId) throw invalid('label_depth');
        await this.assertFreeSibling(tx, parent.id, input.name);
        if ((await tx.label.count({ where: { parentId: parent.id, deletedAt: null } })) >= BOARD_LIMITS.childrenPerLabel) throw new ConflictException('label_limit_reached');
        inheritable = parent.inheritable;
      } else if ((await tx.label.count({ where: { spaceId, parentId: null, deletedAt: null } })) >= BOARD_LIMITS.labelsPerSpace) throw new ConflictException('label_limit_reached');
      const row = await tx.label.create({
        data: {
          id: input.id,
          spaceId,
          name: input.name,
          color: input.color.toLowerCase(),
          description: input.description ?? '',
          inheritable,
          parentId: input.parentId ?? null,
          seq,
        },
      });
      this.events.emit(tx, BOARD_EVENTS.labelCreated, { spaceId, boardId: null, id: row.id, payload: toLabelDto(row) });
      return toLabelDto(row);
    });
  }

  /** `409 label_exists` when a sibling already has the name (case and accents ignored). Checked in code: a NULL parent defeats a unique index. */
  private async assertFreeSibling(tx: Tx, parentId: string, name: string, exceptId?: string): Promise<void> {
    const siblings = await tx.label.findMany({ where: { parentId, deletedAt: null, ...(exceptId && { id: { not: exceptId } }) }, select: { name: true } });
    if (siblings.some((s) => norm(s.name) === norm(name))) throw new ConflictException('label_exists');
  }

  async update(userId: string, id: string, patch: UpdateLabelInput): Promise<LabelDto> {
    const label = await this.prisma.label.findUnique({ where: { id } });
    if (!label || label.deletedAt) throw notFound();
    await this.perms.requireBoardSpace(userId, label.spaceId, Permission.MANAGE_LABELS);
    return this.prisma.fresh(async (tx) => {
      // A child follows its parent's `inheritable`: asking to change it does nothing.
      const turnsOff = patch.inheritable === false && label.inheritable && !label.parentId;
      const family = turnsOff ? [id, ...(await tx.label.findMany({ where: { parentId: id, deletedAt: null }, select: { id: true } })).map((c) => c.id)] : [];
      const spaces = await this.lockSpaces(tx, label.spaceId, turnsOff ? await this.impactedSpaces(tx, family, label.spaceId) : []);
      const seq = spaces.get(label.spaceId)!;
      const current = await tx.label.findUnique({ where: { id } });
      if (!current || current.deletedAt) throw notFound();
      if (current.parentId && patch.name !== undefined && norm(patch.name) !== norm(current.name)) await this.assertFreeSibling(tx, current.parentId, patch.name, id);
      if (turnsOff && current.inheritable) {
        await this.detachFromOtherSpaces(tx, family, label.spaceId, spaces);
        await this.unlinkColumns(tx, family, spaces, label.spaceId);
      }
      const row = await tx.label.update({
        where: { id },
        data: {
          ...(patch.name !== undefined && { name: patch.name }),
          ...(patch.color !== undefined && { color: patch.color.toLowerCase() }),
          ...(patch.description !== undefined && { description: patch.description }),
          ...(patch.inheritable !== undefined && !current.parentId && { inheritable: patch.inheritable }),
          seq,
        },
      });
      // The children follow a parent that turns inheritable on or off.
      if (patch.inheritable !== undefined && !current.parentId && patch.inheritable !== current.inheritable) {
        const kids = await tx.label.findMany({ where: { parentId: id, deletedAt: null } });
        for (const kid of kids) {
          const updated = await tx.label.update({ where: { id: kid.id }, data: { inheritable: patch.inheritable, seq } });
          this.events.emit(tx, BOARD_EVENTS.labelUpdated, { spaceId: updated.spaceId, boardId: null, id: updated.id, payload: toLabelDto(updated) });
        }
      }
      this.events.emit(tx, BOARD_EVENTS.labelUpdated, { spaceId: row.spaceId, boardId: null, id, payload: toLabelDto(row) });
      return toLabelDto(row);
    });
  }

  /** Deleting leaves a tombstone (so devices drop it), takes the label (and its children) off every task and unlinks the columns and statuses on it. */
  async remove(userId: string, id: string): Promise<void> {
    const label = await this.prisma.label.findUnique({ where: { id } });
    if (!label) throw notFound();
    await this.perms.requireBoardSpace(userId, label.spaceId, Permission.MANAGE_LABELS);
    if (label.deletedAt) return;
    await this.prisma.fresh(async (tx) => {
      const kids = await tx.label.findMany({ where: { parentId: id, deletedAt: null }, select: { id: true } });
      const ids = [id, ...kids.map((k) => k.id)];
      const spaces = await this.lockSpaces(tx, label.spaceId, await this.impactedSpaces(tx, ids, label.spaceId));
      const current = await tx.label.findUnique({ where: { id } });
      if (!current || current.deletedAt) return;
      const seq = spaces.get(label.spaceId)!;
      await this.detachFromOtherSpaces(tx, ids, label.spaceId, spaces);
      const own = await tx.taskLabel.findMany({ where: { labelId: { in: ids }, task: { spaceId: label.spaceId } }, select: { taskId: true } });
      if (own.length) await tx.task.updateMany({ where: { id: { in: [...new Set(own.map((o) => o.taskId))] } }, data: { seq } });
      await tx.taskLabel.deleteMany({ where: { labelId: { in: ids } } });
      await this.unlinkColumns(tx, ids, spaces, null);
      await tx.label.updateMany({ where: { id: { in: ids }, deletedAt: null }, data: { deletedAt: new Date(), seq } });
      for (const gone of ids) this.events.emit(tx, BOARD_EVENTS.labelDeleted, { spaceId: label.spaceId, boardId: null, id: gone, payload: { id: gone } });
    });
  }

  /** The spaces (other than the labels' own) of the tasks that wear one of the labels and of the columns and statuses linked to one. */
  private async impactedSpaces(tx: Tx, labelIds: readonly string[], own: string): Promise<string[]> {
    const ids = [...labelIds];
    const [tasks, columns, statuses] = await Promise.all([
      tx.task.findMany({ where: { spaceId: { not: own }, labels: { some: { labelId: { in: ids } } } }, select: { spaceId: true }, distinct: ['spaceId'] }),
      tx.boardColumn.findMany({ where: { spaceId: { not: own }, labelId: { in: ids } }, select: { spaceId: true }, distinct: ['spaceId'] }),
      tx.spaceStatus.findMany({ where: { spaceId: { not: own }, labelId: { in: ids } }, select: { spaceId: true }, distinct: ['spaceId'] }),
    ]);
    return [...new Set([...tasks, ...columns, ...statuses].map((r) => r.spaceId))];
  }

  /** Takes the next sequence number of every space involved, always in the same order so two writers cannot deadlock. */
  private async lockSpaces(tx: Tx, own: string, others: readonly string[]): Promise<Map<string, bigint>> {
    const out = new Map<string, bigint>();
    for (const id of [...new Set([own, ...others])].sort()) out.set(id, await this.seq.next(tx, id));
    return out;
  }

  /** Removes the labels from tasks in other spaces (a project below), bumping those tasks so their devices hear of it. */
  private async detachFromOtherSpaces(tx: Tx, labelIds: readonly string[], own: string, seqs: ReadonlyMap<string, bigint>): Promise<void> {
    for (const [spaceId, seq] of seqs) {
      if (spaceId === own) continue;
      const tasks = await tx.taskLabel.findMany({ where: { labelId: { in: [...labelIds] }, task: { spaceId } }, select: { taskId: true } });
      if (!tasks.length) continue;
      const taskIds = [...new Set(tasks.map((t) => t.taskId))];
      await tx.task.updateMany({ where: { id: { in: taskIds } }, data: { seq } });
      await tx.taskLabel.deleteMany({ where: { labelId: { in: [...labelIds] }, taskId: { in: taskIds } } });
    }
  }

  /**
   * Unlinks the columns and statuses that point at the labels (they can be in other spaces: the caller locked them). The column and
   * its cards stay, the column just becomes a plain one. `onlyOutside` keeps the ones in that space (a label that stops being
   * inheritable is still fine for its own boards).
   */
  private async unlinkColumns(tx: Tx, labelIds: readonly string[], seqs: ReadonlyMap<string, bigint>, onlyOutside: string | null): Promise<void> {
    const ids = [...labelIds];
    for (const [spaceId, seq] of seqs) {
      if (onlyOutside && spaceId === onlyOutside) continue;
      const columns = await tx.boardColumn.findMany({ where: { spaceId, labelId: { in: ids } }, select: { id: true, boardId: true } });
      if (columns.length) {
        await tx.boardColumn.updateMany({ where: { id: { in: columns.map((c) => c.id) } }, data: { labelId: null, seq } });
        for (const boardId of new Set(columns.map((c) => c.boardId))) await this.events.announceBoard(tx, boardId);
      }
      const statuses = await tx.spaceStatus.findMany({ where: { spaceId, labelId: { in: ids } }, select: { id: true } });
      if (statuses.length) {
        await tx.spaceStatus.updateMany({ where: { id: { in: statuses.map((st) => st.id) } }, data: { labelId: null, seq } });
        for (const st of statuses) this.events.emitStatus(tx, SPACE_STATUS_EVENTS.updated, spaceId, st.id);
      }
    }
  }

  // ---------------------------------------------------------------- grouping `parent:value` labels

  /**
   * Turns the labels of the space that are named `parent:value` into sub-labels (creating a missing parent with the colour of its first
   * child), and makes every task keep one label per family: the last in natural order, the others are detached and logged. With
   * `dryRun` nothing is written and the answer is what a real run would do.
   */
  async group(userId: string, spaceId: string, dryRun: boolean): Promise<GroupLabelsResultDto> {
    await this.perms.requireBoardSpace(userId, spaceId, Permission.MANAGE_LABELS);
    return this.prisma.fresh(async (tx) => {
      let plan = await this.planGroup(tx, spaceId);
      if (dryRun || !plan.moves.length) return this.groupCounts(plan);
      // Lock the space and every space that has a task of an affected family, then plan again under the lock.
      const spaces = await this.lockSpaces(tx, spaceId, [...new Set(plan.taskSpaces.filter((s) => s !== spaceId))]);
      plan = await this.planGroup(tx, spaceId);
      const seq = spaces.get(spaceId)!;
      for (const s of plan.taskSpaces) if (!spaces.has(s)) throw new ConflictException('try_again');

      const parentIds = new Map<string, string>(); // family key → parent id
      for (const f of plan.families) {
        let parent = f.parent;
        if (!parent) {
          const created = await tx.label.create({ data: { id: newId(), spaceId, name: f.parentName, color: f.color, description: '', inheritable: f.inheritable, parentId: null, seq } });
          parent = created;
          this.events.emit(tx, BOARD_EVENTS.labelCreated, { spaceId, boardId: null, id: created.id, payload: toLabelDto(created) });
        }
        parentIds.set(f.key, parent.id);
        for (const m of f.moves) {
          const moved = await tx.label.update({ where: { id: m.label.id }, data: { name: m.value, parentId: parent.id, inheritable: parent.inheritable, seq } });
          this.events.emit(tx, BOARD_EVENTS.labelUpdated, { spaceId, boardId: null, id: moved.id, payload: toLabelDto(moved) });
          // A child that stops being inheritable leaves the tasks of the projects below.
          if (m.label.inheritable && !parent.inheritable) {
            await this.detachFromOtherSpaces(tx, [moved.id], spaceId, spaces);
            await this.unlinkColumns(tx, [moved.id], spaces, spaceId);
          }
        }
      }
      for (const d of plan.detach) {
        const task = await tx.task.findUnique({ where: { id: d.taskId }, include: TASK_INCLUDE });
        if (!task) continue;
        const taskSeq = spaces.get(task.spaceId)!;
        await tx.taskLabel.deleteMany({ where: { taskId: d.taskId, labelId: { in: d.labelIds } } });
        await tx.task.update({ where: { id: d.taskId }, data: { seq: taskSeq, fieldSeq: nextFieldSeq((task.fieldSeq as FieldSeq | null) ?? null, ['labelIds'], Number(taskSeq)) } });
        for (const labelId of d.labelIds) await this.access.log(tx, d.taskId, userId, 'unlabeled', { labelId, name: plan.fullNames.get(labelId) ?? null });
        const fresh = await tx.task.findUniqueOrThrow({ where: { id: d.taskId }, include: TASK_INCLUDE });
        this.events.emit(tx, BOARD_EVENTS.taskUpdated, { spaceId: fresh.spaceId, boardId: fresh.boardId, id: fresh.id, payload: toTaskDto(fresh) });
      }
      return this.groupCounts(plan);
    });
  }

  private groupCounts(plan: GroupPlan): GroupLabelsResultDto {
    return {
      parents: plan.families.filter((f) => !f.parent).length,
      children: plan.moves.length,
      tasksAffected: plan.detach.length,
      detached: plan.detach.reduce((n, d) => n + d.labelIds.length, 0),
    };
  }

  /** What a grouping run would do, from the labels as they are now. Pure reading: the dry run and the real run share it. */
  private async planGroup(tx: Tx, spaceId: string): Promise<GroupPlan> {
    const rows = await tx.label.findMany({ where: { spaceId, deletedAt: null } });
    const top = rows.filter((l) => !l.parentId).sort((a, b) => (a.id < b.id ? -1 : 1));
    const hasKids = new Set(rows.filter((l) => l.parentId).map((l) => l.parentId!));
    const candidates = top
      .filter((l) => !hasKids.has(l.id))
      .map((l) => ({ label: l, split: splitLabelName(l.name) }))
      .filter((c): c is { label: Label; split: { parent: string; value: string } } => !!c.split);

    const byFamily = new Map<string, typeof candidates>();
    for (const c of candidates) {
      const key = norm(c.split.parent);
      byFamily.set(key, [...(byFamily.get(key) ?? []), c]);
    }
    const plain = top.filter((l) => !splitLabelName(l.name));
    const families: GroupFamily[] = [];
    const moves: { label: Label; value: string }[] = [];
    const fullNames = new Map<string, string>();
    for (const [key, members] of [...byFamily].sort(([a], [b]) => naturalCompare(a, b))) {
      members.sort((a, b) => naturalCompare(a.label.name, b.label.name) || (a.label.id < b.label.id ? -1 : 1));
      const parent = plain.find((l) => norm(l.name) === key) ?? null;
      const taken = new Set(parent ? rows.filter((l) => l.parentId === parent.id).map((l) => norm(l.name)) : []);
      let room = BOARD_LIMITS.childrenPerLabel - taken.size;
      const accepted: { label: Label; value: string }[] = [];
      for (const m of members) {
        if (room <= 0 || taken.has(norm(m.split.value))) continue;
        taken.add(norm(m.split.value));
        room--;
        accepted.push({ label: m.label, value: m.split.value });
      }
      if (!accepted.length) continue;
      const parentName = parent?.name ?? members[0]!.split.parent;
      families.push({ key, parent, parentName, color: members[0]!.label.color, inheritable: parent?.inheritable ?? members[0]!.label.inheritable, moves: accepted });
      moves.push(...accepted);
      if (parent) fullNames.set(parent.id, parent.name);
      for (const k of rows.filter((l) => parent && l.parentId === parent.id)) fullNames.set(k.id, `${parent!.name}:${k.name}`);
      for (const m of accepted) fullNames.set(m.label.id, `${parentName}:${m.value}`);
    }

    // Tasks that hold several labels of one family keep the last one in natural order of the new names.
    const detach: { taskId: string; labelIds: string[] }[] = [];
    const taskSpaces = new Set<string>();
    for (const f of families) {
      const memberIds = [...(f.parent ? [f.parent.id, ...rows.filter((l) => l.parentId === f.parent!.id).map((l) => l.id)] : []), ...f.moves.map((m) => m.label.id)];
      const tasks = await tx.task.findMany({ where: { labels: { some: { labelId: { in: memberIds } } } }, select: { id: true, spaceId: true, labels: { select: { labelId: true } } }, orderBy: { id: 'asc' } });
      for (const t of tasks) {
        taskSpaces.add(t.spaceId);
        const held = t.labels.map((l) => l.labelId).filter((id) => memberIds.includes(id));
        if (held.length < 2) continue;
        const ordered = [...held].sort((a, b) => naturalCompare(fullNames.get(a) ?? '', fullNames.get(b) ?? '') || (a < b ? -1 : 1));
        const lost = ordered.slice(0, -1);
        const entry = detach.find((d) => d.taskId === t.id);
        if (entry) entry.labelIds.push(...lost);
        else detach.push({ taskId: t.id, labelIds: lost });
      }
    }
    return { families, moves, detach, fullNames, taskSpaces: [...taskSpaces] };
  }
}

interface GroupFamily {
  key: string;
  /** The existing parent, or null when the run creates it. */
  parent: Label | null;
  parentName: string;
  color: string;
  inheritable: boolean;
  moves: { label: Label; value: string }[];
}

interface GroupPlan {
  families: GroupFamily[];
  moves: { label: Label; value: string }[];
  detach: { taskId: string; labelIds: string[] }[];
  fullNames: Map<string, string>;
  taskSpaces: string[];
}
