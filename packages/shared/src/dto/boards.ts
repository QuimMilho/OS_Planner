import { z } from 'zod';
import type { MentionsDto } from '../chat/mentions';
import { colorSchema, iconSchema, idSchema, positionSchema } from './common';

// Boards and tasks (phase 12). The runtime part (schemas, limits) is the separate entry `@os-planner/shared/boards`; the main
// entry only exports the types, so the website's first load does not carry them.

// ---------------------------------------------------------------- limits and enums

export const BOARD_LIMITS = {
  nameMax: 80,
  descriptionMax: 2000,
  titleMax: 200,
  /** Boards (archived ones included, trashed ones not) per space. */
  boardsPerSpace: 100,
  columnsPerBoard: 30,
  /** Tasks and subtasks per board that are not in the trash. */
  tasksPerBoard: 5000,
  subtasksPerTask: 50,
  checklistItems: 100,
  checklistTextMax: 300,
  assigneesPerTask: 20,
  labelsPerTask: 20,
  labelsPerSpace: 200,
  labelNameMax: 40,
  /** Sub-labels one label can have (phase 19). `labelsPerSpace` counts top-level labels only. */
  childrenPerLabel: 100,
  /** Statuses (default columns) one team or project space can define (phase 26). */
  statusesPerSpace: 30,
  /** UTF-8 size of a task description (JSON). */
  descriptionBytes: 20_000,
  commentMax: 4000,
  attachmentsPerTask: 20,
  wipMax: 999,
  /** Rows one list request returns. */
  listMax: 500,
  activityPage: 100,
} as const;

export const TASK_PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export const taskPrioritySchema = z.enum(TASK_PRIORITIES);

/** `done` columns mark the tasks in them as complete. */
export const COLUMN_KINDS = ['todo', 'doing', 'done', 'custom'] as const;
export type ColumnKind = (typeof COLUMN_KINDS)[number];
export const columnKindSchema = z.enum(COLUMN_KINDS);

/** One `TaskActivity.kind` per thing that can happen to a task (the i18n keys are `activity.<kind>`). */
export const ACTIVITY_KINDS = [
  'created',
  'renamed',
  'described',
  'moved',
  'completed',
  'reopened',
  'priority',
  'dates',
  'assigned',
  'unassigned',
  'labeled',
  'unlabeled',
  'checklist_added',
  'checklist_done',
  'checklist_removed',
  'subtask_added',
  'comment',
  'attachment_added',
  'attachment_removed',
  'deleted',
  'restored',
] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

// ---------------------------------------------------------------- responses

export interface BoardDto {
  id: string;
  spaceId: string;
  name: string;
  description: string;
  icon: string | null;
  color: string | null;
  position: string;
  /** Set while the board is archived (hidden from the list, still readable). */
  archivedAt: string | null;
  seq: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface ColumnDto {
  id: string;
  boardId: string;
  spaceId: string;
  name: string;
  position: string;
  /** At most this many tasks (subtasks do not count); null = no limit. */
  wipLimit: number | null;
  kind: ColumnKind;
  color: string | null;
  /** Phase 26: the label this column is linked to (a card is in the column exactly while it wears the label); null = a plain column. */
  labelId: string | null;
  seq: number;
  deletedAt: string | null;
}

/** A default column of a team or project space (phase 26): new boards of the space start with these. */
export interface SpaceStatusDto {
  id: string;
  spaceId: string;
  name: string;
  kind: ColumnKind;
  color: string | null;
  labelId: string | null;
  wipLimit: number | null;
  position: string;
  seq: number;
  deletedAt: string | null;
}

export interface ChecklistItemDto {
  id: string;
  text: string;
  done: boolean;
  position: string;
}

/** A task description: the reduced document of `validateTaskDescription`. */
export interface TaskDocDto {
  type: 'doc';
  content?: unknown[];
}

export interface TaskDto {
  id: string;
  boardId: string;
  columnId: string;
  spaceId: string;
  parentTaskId: string | null;
  title: string;
  description: TaskDocDto | null;
  position: string;
  priority: TaskPriority;
  /** An instant (ISO). For an all-day task the date part is the calendar day and the time is 00:00 UTC. */
  startAt: string | null;
  dueAt: string | null;
  allDay: boolean;
  completedAt: string | null;
  assigneeIds: string[];
  labelIds: string[];
  checklist: ChecklistItemDto[];
  commentCount: number;
  attachmentCount: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  seq: number;
  /** Merge field → seq at which it last changed (phase 15); absent for an entity nobody changed since it was made. */
  fieldSeq?: Record<string, number>;
  deletedAt: string | null;
}

export interface LabelDto {
  id: string;
  spaceId: string;
  name: string;
  color: string;
  description: string;
  /** A team's label is also seen by its projects (and their sub-projects). */
  inheritable: boolean;
  /** Set on a sub-label: its parent (one level only). A child stores just its value (`01`), shown as `sprint:01`. */
  parentId: string | null;
  seq: number;
  deletedAt: string | null;
}

export interface TaskCommentDto {
  id: string;
  taskId: string;
  authorId: string | null;
  authorName: string | null;
  content: string;
  mentions: MentionsDto;
  editedAt: string | null;
  createdAt: string;
}

export interface TaskAttachmentDto {
  id: string;
  taskId: string;
  mediaId: string;
  name: string;
  size: number;
  mime: string;
  kind: 'image' | 'video';
  width: number | null;
  height: number | null;
  createdAt: string;
}

export interface TaskActivityDto {
  id: string;
  taskId: string;
  actorId: string | null;
  actorName: string | null;
  kind: ActivityKind;
  /** What the entry needs to be shown: names, from/to values. */
  data: Record<string, unknown>;
  createdAt: string;
}

/** A person who can see a board, so may be assigned to its tasks. */
export interface BoardMemberDto {
  userId: string;
  displayName: string;
}

/** `GET /api/boards/:id`: the board and everything on it. */
export interface BoardDetailDto {
  board: BoardDto;
  columns: ColumnDto[];
  tasks: TaskDto[];
  /** The labels usable on this board: the space's own and the inheritable ones above it. */
  labels: LabelDto[];
  members: BoardMemberDto[];
  /** What the person may do on the board (decimal string of the permission bit field). */
  permissions: string;
}

/** `GET /api/tasks/:id`: what the drawer shows besides the task itself (not synced: fetched on open). */
export interface TaskDetailDto {
  task: TaskDto;
  subtasks: TaskDto[];
  comments: TaskCommentDto[];
  attachments: TaskAttachmentDto[];
  activity: TaskActivityDto[];
  boardName: string;
}

/** A task as `GET /api/me/tasks` lists it. */
export interface MyTaskDto {
  task: TaskDto;
  boardName: string;
}

/** `GET /api/board-permissions`: what the person may do on each board and in each space (for the boards they can see). */
export interface BoardPermissionsDto {
  boards: Record<string, string>;
  spaces: Record<string, string>;
}

// ---------------------------------------------------------------- bodies

const boardName = z.string().trim().min(1).max(BOARD_LIMITS.nameMax);
const taskTitle = z.string().trim().min(1).max(BOARD_LIMITS.titleMax);
const isoSchema = z.iso.datetime({ offset: true });

export const createColumnSchema = z.object({
  id: idSchema,
  name: boardName,
  position: positionSchema,
  kind: columnKindSchema.optional(),
  wipLimit: z.number().int().min(1).max(BOARD_LIMITS.wipMax).nullable().optional(),
  color: colorSchema.optional(),
  /** Link the column to a label (phase 26). */
  labelId: idSchema.nullable().optional(),
});
export type CreateColumnInput = z.infer<typeof createColumnSchema>;

export const updateColumnSchema = z
  .object({
    name: boardName,
    position: positionSchema,
    kind: columnKindSchema,
    wipLimit: z.number().int().min(1).max(BOARD_LIMITS.wipMax).nullable(),
    color: colorSchema,
    /** Link the column to a label, or unlink it with null (phase 26). */
    labelId: idSchema.nullable(),
  })
  .partial();
export type UpdateColumnInput = z.infer<typeof updateColumnSchema>;

/** The columns of a board in their new order: every live column id exactly once (phase 26). */
export const orderColumnsSchema = z.object({ ids: z.array(idSchema).min(1).max(BOARD_LIMITS.columnsPerBoard) });
export type OrderColumnsInput = z.infer<typeof orderColumnsSchema>;

/** Deleting a column moves its tasks to another one of the board (required when it has tasks). */
export const deleteColumnSchema = z.object({ moveTo: idSchema.optional() });
export type DeleteColumnInput = z.infer<typeof deleteColumnSchema>;

export const createBoardSchema = z.object({
  id: idSchema,
  name: boardName,
  description: z.string().max(BOARD_LIMITS.descriptionMax).optional(),
  icon: iconSchema.optional(),
  color: colorSchema.optional(),
  position: positionSchema,
  /** The columns to start with; when left out the server makes To do, Doing and Done. */
  columns: z.array(createColumnSchema).min(1).max(BOARD_LIMITS.columnsPerBoard).optional(),
});
export type CreateBoardInput = z.infer<typeof createBoardSchema>;

export const updateBoardSchema = z
  .object({
    name: boardName,
    description: z.string().max(BOARD_LIMITS.descriptionMax),
    icon: iconSchema,
    color: colorSchema,
    position: positionSchema,
    archived: z.boolean(),
  })
  .partial();
export type UpdateBoardInput = z.infer<typeof updateBoardSchema>;

export const duplicateBoardSchema = z.object({
  id: idSchema,
  name: boardName.optional(),
  /** Copy the tasks too (and not only the columns). */
  withTasks: z.boolean().default(false),
});
export type DuplicateBoardInput = z.infer<typeof duplicateBoardSchema>;

export const checklistItemSchema = z.object({
  id: idSchema,
  text: z.string().trim().min(1).max(BOARD_LIMITS.checklistTextMax),
  done: z.boolean(),
  position: positionSchema,
});

export const addChecklistItemSchema = checklistItemSchema.omit({ done: true }).extend({ done: z.boolean().optional() });
export type AddChecklistItemInput = z.infer<typeof addChecklistItemSchema>;
export const editChecklistItemSchema = z.object({ text: checklistItemSchema.shape.text, done: z.boolean(), position: positionSchema }).partial();
export type EditChecklistItemInput = z.infer<typeof editChecklistItemSchema>;

/** The fields a task can be created with and changed by; an update sends only what changed. */
const taskFields = {
  title: taskTitle,
  description: z.unknown().nullable(),
  priority: taskPrioritySchema,
  startAt: isoSchema.nullable(),
  dueAt: isoSchema.nullable(),
  allDay: z.boolean(),
  /** Mark done or open again, apart from the column (a subtask has no column of its own to be done in). */
  completed: z.boolean(),
  assigneeIds: z.array(idSchema).max(BOARD_LIMITS.assigneesPerTask),
  labelIds: z.array(idSchema).max(BOARD_LIMITS.labelsPerTask),
  /** The whole checklist: items missing from it are removed, new ids are added. */
  checklist: z.array(checklistItemSchema).max(BOARD_LIMITS.checklistItems),
};

export const createTaskSchema = z.object({
  id: idSchema,
  columnId: idSchema,
  parentTaskId: idSchema.nullable().optional(),
  position: positionSchema,
  ...z.object(taskFields).partial().required({ title: true }).shape,
});
export type CreateTaskInput = z.infer<typeof createTaskSchema>;

export const updateTaskSchema = z.object(taskFields).partial();
export type UpdateTaskInput = z.infer<typeof updateTaskSchema>;

export const moveTaskSchema = z.object({
  columnId: idSchema,
  position: positionSchema,
  /** Another board (the person must be allowed to create tasks there). */
  boardId: idSchema.optional(),
});
export type MoveTaskInput = z.infer<typeof moveTaskSchema>;

/** A new label name cannot contain `:` (that is how `parent:value` is told apart; the dialog splits it before sending). */
const labelName = z
  .string()
  .trim()
  .min(1)
  .max(BOARD_LIMITS.labelNameMax)
  .refine((n) => !n.includes(':'), { message: 'label_name_colon' });

const labelFields = {
  name: labelName,
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  description: z.string().max(200).optional(),
  inheritable: z.boolean().optional(),
};

export const createLabelSchema = z.object({
  id: idSchema,
  ...labelFields,
  /** Makes this a sub-label of that label. Create only: a label cannot be re-parented. */
  parentId: idSchema.optional(),
});
export type CreateLabelInput = z.infer<typeof createLabelSchema>;

export const updateLabelSchema = z.object(labelFields).partial();
export type UpdateLabelInput = z.infer<typeof updateLabelSchema>;

/** `POST /api/spaces/:id/labels/group`: turn labels named `parent:value` into sub-labels (a dry run reports what would happen). */
export const groupLabelsSchema = z.object({ dryRun: z.boolean() });
export type GroupLabelsInput = z.infer<typeof groupLabelsSchema>;

export interface GroupLabelsResultDto {
  /** Parents the run creates (the labels that already exist and get children are not counted). */
  parents: number;
  /** Labels turned into children. */
  children: number;
  /** Tasks that lose a label because they held several of one family. */
  tasksAffected: number;
  /** Label attachments removed from those tasks. */
  detached: number;
}

// ---------------------------------------------------------------- statuses per space (phase 26)

export const createStatusSchema = z.object({
  id: idSchema,
  name: boardName,
  kind: columnKindSchema.optional(),
  color: colorSchema.optional(),
  labelId: idSchema.nullable().optional(),
  wipLimit: z.number().int().min(1).max(BOARD_LIMITS.wipMax).nullable().optional(),
  /** Left out = the end of the list. */
  position: positionSchema.optional(),
});
export type CreateStatusInput = z.infer<typeof createStatusSchema>;

export const updateStatusSchema = z
  .object({
    name: boardName,
    kind: columnKindSchema,
    color: colorSchema,
    labelId: idSchema.nullable(),
    wipLimit: z.number().int().min(1).max(BOARD_LIMITS.wipMax).nullable(),
    position: positionSchema,
  })
  .partial();
export type UpdateStatusInput = z.infer<typeof updateStatusSchema>;

/** The statuses of a space in their new order (every live status id exactly once). */
export const orderStatusesSchema = z.object({ ids: z.array(idSchema).min(1).max(BOARD_LIMITS.statusesPerSpace) });
export type OrderStatusesInput = z.infer<typeof orderStatusesSchema>;

/** `POST /api/spaces/:id/statuses/apply`: add the missing statuses to the boards of the space (a dry run only counts). */
export const applyStatusesSchema = z.object({ dryRun: z.boolean() });
export type ApplyStatusesInput = z.infer<typeof applyStatusesSchema>;

export interface ApplyStatusesResultDto {
  /** Boards that get at least one column. */
  boards: number;
  columnsAdded: number;
  /** Boards left alone because they would exceed the columns-per-board limit. */
  skipped: number;
}

export const commentContentSchema = z.string().trim().min(1).max(BOARD_LIMITS.commentMax);
export const createCommentSchema = z.object({ id: idSchema, content: commentContentSchema });
export type CreateCommentInput = z.infer<typeof createCommentSchema>;
export const updateCommentSchema = z.object({ content: commentContentSchema });
export type UpdateCommentInput = z.infer<typeof updateCommentSchema>;

/** Multipart fields of a task attachment upload (the file is the `file` part). */
export const taskAttachmentFieldsSchema = z.object({
  id: idSchema,
  name: z.string().max(200).optional(),
  width: z.coerce.number().int().positive().max(100_000).optional(),
  height: z.coerce.number().int().positive().max(100_000).optional(),
  durationSec: z.coerce.number().positive().max(86_400).optional(),
});
export type TaskAttachmentFields = z.infer<typeof taskAttachmentFieldsSchema>;

// ---------------------------------------------------------------- views

export const DUE_FILTERS = ['overdue', 'today', 'upcoming', 'none'] as const;
export type DueFilter = (typeof DUE_FILTERS)[number];

export const taskQuerySchema = z.object({
  /** `me`: only the caller's tasks (the default of /api/me/tasks). */
  assigned: z.enum(['me', 'any']).optional(),
  status: z.enum(['open', 'done', 'all']).default('open'),
  due: z.enum(DUE_FILTERS).optional(),
  spaceId: idSchema.optional(),
  boardId: idSchema.optional(),
  labelId: idSchema.optional(),
  priority: taskPrioritySchema.optional(),
  q: z.string().trim().max(100).optional(),
  /** The caller's offset from UTC in minutes (east positive), so "today" means their day. */
  tz: z.coerce.number().int().min(-840).max(840).default(0),
  limit: z.coerce.number().int().min(1).max(BOARD_LIMITS.listMax).default(200),
});
export type TaskQuery = z.infer<typeof taskQuerySchema>;

export const activityQuerySchema = z.object({
  before: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(BOARD_LIMITS.activityPage).default(50),
});
