// Label columns (phase 26). A board column can be linked to a label: the card sits in the column exactly while it wears the
// label. The rules below keep a task's column and its labels consistent; they are pure, they normalise and never reject (an
// offline update must not fail on them), and every writer (server and web) calls them in the same place as `normalizeLabelIds`.

/** What the rules need to know about a column. */
export interface LabelColumnRef {
  id: string;
  /** The label this column is linked to, if any. */
  labelId?: string | null;
  /** Fractional-index key among the board's columns. */
  position: string;
}

/** Where the task is now: its column and the labels it wears. */
export interface LabelColumnTask {
  columnId: string;
  labelIds: readonly string[];
}

/** What is being asked: a move into a column, a new label set, or both (a task being created). */
export interface LabelColumnChange {
  /** Move into this column. */
  columnId?: string;
  /** The label set that will be stored (already normalised for families). */
  labelIds?: readonly string[];
  /**
   * Only with both given (a task being created): the label-column labels decide the column, so a card created with the `QA` label
   * starts in the QA column whatever column the form said. Without it the column decides.
   */
  labelsWin?: boolean;
}

export interface LabelColumnResult {
  columnId: string;
  labelIds: string[];
  /** The task ends up in another column than it is in now. */
  columnChanged: boolean;
  /** The column changed because of a label (rules 3 and 4): the task goes to the end of the column it lands in. */
  byLabel: boolean;
  /** Labels the rules added / removed on top of what was asked (for the activity feed: "via column"). */
  added: string[];
  removed: string[];
}

const cmp = (a: LabelColumnRef, b: LabelColumnRef): number => (a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : 1);

/** The labels that link to a column of the board. */
export function columnLabelIds(columns: Iterable<LabelColumnRef>): Set<string> {
  const out = new Set<string>();
  for (const c of columns) if (c.labelId) out.add(c.labelId);
  return out;
}

/**
 * The column and the label set to store.
 *
 * 1. Move into a label column → add its label, remove the labels of the board's other label columns.
 * 2. Move into a plain column → remove every label that links to a column of this board.
 * 3. Gaining a label-column label → the task moves to that column, at the end.
 * 4. Losing the label while in its column → the nearest plain column to the left, else the first plain column.
 * 5. Several label-column labels arriving at once → the last in the patch wins.
 * 6. (completedAt follows the destination column's kind: the caller does that.)
 *
 * Labels that link to no column are untouched. A column id the board does not have is ignored.
 */
export function reconcileLabelColumn(
  task: LabelColumnTask,
  change: LabelColumnChange,
  columns: readonly LabelColumnRef[],
): LabelColumnResult {
  const ordered = [...columns].sort(cmp);
  const byId = new Map(ordered.map((c) => [c.id, c]));
  const colLabels = columnLabelIds(ordered);
  const columnOfLabel = new Map<string, string>();
  for (const c of ordered) if (c.labelId && !columnOfLabel.has(c.labelId)) columnOfLabel.set(c.labelId, c.id);

  const have = new Set(task.labelIds);
  const asked = change.labelIds ? [...new Set(change.labelIds)] : [...have];
  const current = byId.get(task.columnId);

  const gained = asked.filter((id) => colLabels.has(id) && !have.has(id));
  let target = task.columnId;
  let byLabel = false;

  const wanted = change.columnId && byId.has(change.columnId) ? change.columnId : null;
  if (wanted && change.labelIds && change.labelsWin) {
    // a creation: any label-column label asked for decides the column (the last one wins)
    const labelled = asked.filter((id) => columnOfLabel.has(id));
    target = labelled.length ? columnOfLabel.get(labelled.at(-1)!)! : wanted;
  } else if (wanted) {
    target = wanted;
  } else if (change.labelIds) {
    const winner = gained.at(-1);
    if (winner) {
      target = columnOfLabel.get(winner)!;
      byLabel = target !== task.columnId;
    } else if (current?.labelId && !asked.includes(current.labelId)) {
      // lost the label of the column the task sits in: back to the nearest plain column on the left
      const plain = ordered.filter((c) => !c.labelId);
      const index = ordered.indexOf(current);
      const left = ordered.slice(0, index).reverse().find((c) => !c.labelId);
      const back = left ?? plain[0];
      if (back) {
        target = back.id;
        byLabel = true;
      }
    }
  }

  // the invariant: a label column holds exactly its own label among the label-column labels, a plain column none of them
  const own = byId.get(target)?.labelId ?? null;
  const labelIds = asked.filter((id) => !colLabels.has(id) || id === own);
  if (own && !labelIds.includes(own)) labelIds.push(own);

  const before = new Set(asked);
  const after = new Set(labelIds);
  return {
    columnId: target,
    labelIds,
    columnChanged: target !== task.columnId,
    byLabel: byLabel && target !== task.columnId,
    added: labelIds.filter((id) => !before.has(id)),
    removed: asked.filter((id) => !after.has(id)),
  };
}
