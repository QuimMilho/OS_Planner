# Phase 19: Board label tabs and exclusive sub-labels

## Goal
Let a board be viewed through **tabs built from labels**, and add **sub-labels**: `sprint:01` and `sprint:02` are children of the label `sprint`, drawn as a two-part chip, and a task can carry only one label of each family (sprint, status, version…), as GitLab's scoped labels do.

**Depends on:** 12 (boards, labels), 15 (offline merge: labels are a merged field). **Needed by:** nothing.

## In scope / Out of scope
- In: sub-labels (one level), exclusive per family, two-part chip; a tab strip on every board made of shared tabs; sub-tabs for a parent label; the "group existing labels named `parent:value`" tool; grouping by label family in the list view; offline behaviour; tests.
- Out: tabs that are not label filters (saved free-text filters keep living on the device as today), personal tabs, more than one level of nesting, a Gantt or sprint burndown, automatic sprint rollover.

## Decisions (answered by the project owner)
- A **tab is a saved label filter**: same columns, only the tasks that carry that label (or a child of it). A tab on a parent label shows sub-tabs: **All**, one per child, **None**.
- Tabs are **shared per board**: people with `MANAGE_BOARDS` add, reorder and remove them; everyone who can see the board sees the same tabs.
- Sub-labels are **exclusive** within a family.

## Data model
Two migrations; each needs its own entry in the migration test (`only('label_parent')`, `only('board_tabs')`), placed **before** the "upgrading from the single-user release" test (`apps/server/test/migration.test.ts` ~576), which starts the current client on that database.

```
Label    adds  parentId STRING? → Label.id     // one level; a child stores only its value ("01"); shown as "sprint:01"
BoardTab { id, boardId, spaceId, labelId, position, seq, deletedAt }    @@index([spaceId, seq])
```
- **A child lives in its parent's space** and its `inheritable` follows the parent's. This keeps `LabelsService.detachFromOtherSpaces` and the web's `labelsFor` (`board-store.ts:119`) correct: a child is never visible where its parent is not.
- `BoardTab.spaceId` equals its board's. `labelId` may be a label from an ancestor space (labels are inherited), so a tab can point at a label in another space.
- Rows carry the space `seq` and a `deletedAt` tombstone like `BoardColumn`; positions are fractional-index strings (never `ORDER BY position`). `fieldSeq` is not needed: a tab has only a label and a position, and a concurrent move is a last-writer-wins on `position`.

## Rules
- A **family** is a parent plus its children. A task holds **at most one** label of each family.
- **Normalize, never reject.** A thrown error would roll back the other fields of an offline `task.update`. The pure helper `normalizeLabelIds(next, current, labels)` (in `packages/shared/src/boards`, exported from the `@os-planner/shared/boards` entry) returns the set to store: per family it keeps the member that is **new to the task**; if several are new, the **last one in the patch** wins. Each dropped label writes an `unlabeled` entry in `TaskActivity`.
- The helper is called by **every writer of `TaskLabel`**:
  - server: `TasksService.create` (`tasks.service.ts:189-216`; REST create and the sync op `task.create`) and `setLabels` (462-473; PATCH, the sync op `task.update`, `addLabel`/`removeLabel` behind `PUT/DELETE tasks/:id/labels/:labelId`, and the Local history re-apply);
  - web: `BoardStore.createTask` / `updateTask` (`board-store.ts:449`), so the device shows what the server will store.
  `TasksService.move` (546-551) and `BoardsService.duplicate` (`boards.service.ts:240`) copy or drop labels as they do now and need no change for exclusivity.
- Merge (phase 15): the client always sends the whole label set; `labelIds` is one merge field (`dto/merge.ts:49`). A device adding `sprint:02` while the server added `sprint:03` conflicts like any field: the server's set stays, the device's goes to Local history. Two labels of one family can only arrive in one set from an old cached client or after a grouping run; normalizing handles both.
- **Fix an existing merge bug on the way:** `sameValue` compares arrays in order (`merge.ts:137`), `toTaskDto` sorts `labelIds` (`board-views.ts:75`) but the client does not, so identical sets count as conflicts. Sort label sets inside `fieldValue`.
- Validation:
  - a child cannot have children, a parent cannot be made a child, a label that has children cannot become a child: `422 label_depth`;
  - `parentId` is accepted on **create only** (`updateLabelSchema` is `createLabelSchema.omit({id}).partial()`, `dto/boards.ts:353`: add the field only to the create schema, so a label cannot be re-parented);
  - sibling names are unique ignoring case: `409 label_exists`, checked in code under the space lock (the collation is accent-insensitive and a NULL parent defeats a unique index);
  - new names cannot contain `:` (the dialog splits `sprint:01` into parent `sprint` and value `01` before sending).
- The activity feed stores the full name (`sprint:01`), not the bare value (today `setLabels` logs the raw name, `tasks.service.ts:470`).
- Deleting a parent deletes its children; the tasks that carried any of them lose them (`usersOf` runs for every child); the dialog shows the counts first.
- Deleting a label, or switching `inheritable` off, **tombstones the tabs that point at it** (those tabs can be in other spaces: `lockSpaces` must include their spaces; `usersOf`, `labels.service.ts:133`, only finds task spaces today).
- Limits (`BOARD_LIMITS` / `LABEL_LIMITS` in `dto/boards.ts`): `labelsPerSpace` (200) counts top-level labels only, `childrenPerLabel` 100, `tabsPerBoard` 20.

## API
- `createLabelSchema` gains `parentId?`. `GET /api/spaces/:id/labels` and the board detail return `parentId`.
- `POST /api/spaces/:id/labels/group` (`MANAGE_LABELS`) turns existing labels named `parent:value` into children. Body `{ dryRun: boolean }`.
  - It creates a missing parent (same colour as its first child), renames the children to their value, and moves them under it.
  - A task that holds several labels of one family keeps **one**: the rule is fixed, **natural sort, last wins**; the others are detached with activity entries.
  - The dry run returns `{ parents, children, tasksAffected, detached }`; the confirmation dialog shows exactly these, and the real run's numbers are equal.
- Tabs (`MANAGE_BOARDS`, view for everyone who sees the board):
  - `GET /api/boards/:id/tabs`, `POST /api/boards/:id/tabs { labelId }` (the board id comes from the path, never the body: see `REVIEWED_FIELDS` in `authz.test.ts` ~2134).
  - `PATCH /api/board-tabs/:id { position }`, `DELETE /api/board-tabs/:id`, `PUT /api/boards/:id/tabs/order`.
  - `BoardDetailDto` carries `tabs`; `POST /api/boards/:id/duplicate` copies them.
- Sync (copy of the `BoardColumn` pattern):
  - server: the `fetch` tuple and both destructurings in `tree/sync.service.ts` (~135-171) and the empty branch, filtered with `boardRows` so tabs of boards the person cannot see are not sent;
  - shared: `tabs?` in `SpaceChangesDto` (`dto/sync.ts:177`);
  - web: Dexie `version(10)` adds `boardTabs: 'id, boardId, spaceId'`; the table list in `Sync.apply` (`data/sync.ts` ~622), `purgeSpaces` (`team-store.ts` ~210), `dropBoards` (`board-store.ts` ~547).
- Events: `board.tab.created|updated|deleted` to room `board:<id>`; label events as today.

## Web UI
- **Tab strip** above the board (Board and List views): **All** first, then the shared tabs in order. Managers get "Add tab" (a label picker), and a tab menu with move and remove.
- A tab on a **parent** label shows sub-tabs: **All · each child · None** (tasks with no label of that family). A tab on a child shows its tasks only.
- The tab filter is combined (AND) with the filter bar (`board-util.ts:98-122`; its single `labelId` stays as the free filter). The address carries `?tab=<labelId>[&sub=<labelId|none>]`; the last tab per board is remembered on the device, like `view` (`board-page.ts` ~608).
- **Two-part chip** (`board-util.ts chipStyle` ~86, label chips in `board-page.ts` 181-187, 292-294 and 349-350, `task-drawer.ts` 151-166): the parent name on the parent's colour, then the value on a tint of it, contrast from `textColorOn` (`shared/boards/color.ts`). Used on cards, list rows, the drawer, the filter dropdown and the dialog. The accessible name reads "sprint: 01".
- **Labels dialog** (`board-dialogs.ts:156-252`): a tree (parents with their children), "Add sub-label" on a parent, and typing `sprint:01` in the name field offers to create `01` under `sprint` (creating `sprint` if needed). A banner "Group N labels named `name:value`" calls the group endpoint (dry run first).
- **Task drawer**: picking a sibling swaps the label, with a short hint "replaces sprint:01"; the add-label menu groups children under their parent.
- **List view**: group by label family (`board-page.ts` 236-243, 481-495 get a `family` option).
- Offline: tabs and sub-tabs work offline (they are Dexie rows); adding or removing a tab needs the connection (managers only, like other board settings).

## i18n keys
`board.tabs.*` (all, none, add, remove, move, empty), `label.sub.*` (add, replaces, parent, value), `label.group.*` (banner, confirm with counts, done), `errors.label_depth`, `errors.label_exists`, `activity.unlabeled`; `en.json` and `pt.json`.

## Security & permissions
- Tabs: view = see the board; write = `MANAGE_BOARDS` (bit 27). Grouping and sub-label creation = `MANAGE_LABELS` (bit 28). A board or label the person cannot see is 404 like everything else.
- A tab's label must be usable in the board's space (`LabelsService.assertUsable`), so a tab cannot reveal a label from a team the viewer is not in.
- Every new route has `@Authz` and a case in `authz.test.ts`.

## Quota impact
None (no stored bytes). Row counts are limited as above.

## Implementation steps
1. Shared: `normalizeLabelIds`, family helpers, the sorted label set in `fieldValue`, DTOs, limits.
2. Migration `label_parent`; label create/delete/inheritable rules; the helper in `create` and `setLabels`.
3. Migration `board_tabs`; tab service and routes; board detail, duplicate, sync, tombstoning when a label goes.
4. Group endpoint (dry run, real run).
5. Web: Dexie v10, store, tab strip, sub-tabs, address and device memory, filter combination.
6. Web: two-part chip, labels dialog tree, drawer swap, list grouping.
7. Tests; README (Boards section: tabs and sub-labels); `phases/todo.md`.

## Acceptance criteria
1. [shared] `normalizeLabelIds`: one per family, new beats old, last in the patch wins among several new, labels outside any family untouched; the `parent:value` splitter; `fieldValue` sorts label sets (identical sets are not a conflict).
2. [server] Label rules: depth `422`, sibling duplicate `409` (case-insensitive), no re-parenting, child in the parent's space, `inheritable` follows the parent, `:` refused in a new name, children counted apart from `labelsPerSpace`.
3. [server] Exclusivity through REST create, PATCH, `PUT tasks/:id/labels/:labelId`, sync `task.create` and `task.update` with and without `base`, and a two-member set from an old client (normalized; the op's other fields are kept).
4. [server] Deleting a parent removes its children from tasks; deleting a label or switching `inheritable` off tombstones tabs that point at it (also tabs in another space); duplicate copies tabs.
5. [server] Group endpoint: the dry-run counts equal what the real run detaches; the kept label follows the fixed rule; activity entries written.
6. [server] Tabs: CRUD and order for `MANAGE_BOARDS` (allowed), a member without it (403), a person who cannot see the board (404); tabs are in the board detail and in sync, and tabs of a hidden board are not.
7. [server] Both migrations applied to a database with phase 18 data (`only('label_parent')`, `only('board_tabs')`).
8. [web e2e] Create `sprint:01` and `sprint:02` by typing; the two-part chip shows; giving a task `sprint:02` replaces `sprint:01`, also when done offline and synced later; a second member sees the same tabs; tab and sub-tab (including None) filter the Board and the List view; the address restores the tab; reordering tabs shows on the second device.
9. [web e2e] A member without `MANAGE_BOARDS` sees tabs but not "Add tab".
10. [i18n] `node scripts/i18n-check.mjs` passes with the new keys in both languages.

## Definition of done
See [overview §4.3](overview.md#43-definition-of-done-all-phases).
