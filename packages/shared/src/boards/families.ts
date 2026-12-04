// Label families (phase 19). A label can have children (one level): `sprint` is the parent of `sprint:01` and `sprint:02`. A
// parent and its children are a *family*, and a task holds at most one label of each family (GitLab's scoped labels).

/** What the family rules need to know about a label. */
export interface LabelRef {
  id: string;
  parentId?: string | null;
  name?: string;
}

/** The family a label belongs to: the id of its parent, or its own id when it has no parent. */
export function familyOf(label: LabelRef): string {
  return label.parentId ?? label.id;
}

const byId = (labels: Iterable<LabelRef>): Map<string, LabelRef> => {
  const out = new Map<string, LabelRef>();
  for (const l of labels) out.set(l.id, l);
  return out;
};

/** The name a label is shown with: `sprint:01` for a child (its stored name is only `01`), the plain name otherwise. */
export function labelFullName(
  label: LabelRef & { name: string },
  labels: Iterable<LabelRef & { name: string }>,
): string {
  if (!label.parentId) return label.name;
  const parent = [...labels].find((l) => l.id === label.parentId);
  return parent ? `${parent.name}:${label.name}` : label.name;
}

/** `sprint:01` → `{ parent: 'sprint', value: '01' }`; null for a name that is not exactly `parent:value`. */
export function splitLabelName(name: string): { parent: string; value: string } | null {
  const trimmed = name.trim();
  const at = trimmed.indexOf(':');
  if (at < 0 || trimmed.indexOf(':', at + 1) >= 0) return null;
  const parent = trimmed.slice(0, at).trim();
  const value = trimmed.slice(at + 1).trim();
  return parent && value ? { parent, value } : null;
}

/** Case-insensitive, numbers by value: `sprint 2` before `sprint 10`. The order the grouping tool and the tabs use. */
export function naturalCompare(a: string, b: string): number {
  return (
    a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0)
  );
}

/**
 * The label set to store when a task is given `next` while it holds `current`: per family the member that is **new** to the task
 * stays, and when several are new the last one in `next` wins. A set that holds one label of a family needs no change, and
 * labels the lookup does not know are left alone (the caller validates them). Never throws: a rejected set would roll back the
 * other fields of an offline update.
 */
export function normalizeLabelIds(
  next: readonly string[],
  current: Iterable<string>,
  labels: Iterable<LabelRef>,
): string[] {
  const ref = byId(labels);
  const have = new Set(current);
  const ids = [...new Set(next)];
  const members = new Map<string, string[]>();
  for (const id of ids) {
    const l = ref.get(id);
    if (!l) continue;
    const family = familyOf(l);
    const list = members.get(family);
    if (list) list.push(id);
    else members.set(family, [id]);
  }
  const drop = new Set<string>();
  for (const list of members.values()) {
    if (list.length < 2) continue;
    const fresh = list.filter((id) => !have.has(id));
    const keep = (fresh.length ? fresh : list).at(-1)!;
    for (const id of list) if (id !== keep) drop.add(id);
  }
  return ids.filter((id) => !drop.has(id));
}

/** The labels `normalizeLabelIds` dropped (for the activity feed): in `next` and not in the result. */
export function droppedLabelIds(next: readonly string[], stored: readonly string[]): string[] {
  const kept = new Set(stored);
  return [...new Set(next)].filter((id) => !kept.has(id));
}

/** The tab filter of a board: `all`, one child, or `none` (no label of the family). */
export type TabSub = string | 'none' | null;

/**
 * Does a task show under a tab? A tab on a label shows the tasks that carry it or one of its children. With `sub` a child id only
 * the tasks that carry that child, and with `'none'` those of the family that carry no label of it at all.
 */
export function taskMatchesTab(
  taskLabelIds: readonly string[],
  tabLabelId: string,
  labels: Iterable<LabelRef>,
  sub: TabSub = null,
): boolean {
  const ref = byId(labels);
  const tab = ref.get(tabLabelId);
  if (!tab) return false;
  const family = familyOf(tab);
  const inFamily = taskLabelIds.filter((id) => {
    const l = ref.get(id);
    return !!l && familyOf(l) === family;
  });
  if (tab.parentId) return taskLabelIds.includes(tab.id);
  if (sub === 'none') return inFamily.length === 0;
  if (sub) return taskLabelIds.includes(sub);
  return inFamily.length > 0;
}
