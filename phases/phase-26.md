# Phase 26: Board columns: label columns, reordering, statuses per team or project

## Goal
Replace phase 19's **label tabs** with **label columns**: a board column can be linked to a label (for example `To do | Doing | QA | Done`, where `QA` is a label), columns can be reordered by dragging, and a team or project can define a **default set of statuses** that its new boards start with.

**Depends on:** 12 (boards, columns), 15 (offline merge), 19 (labels, tabs: removed here), 25 (the Labels/Statuses page and the colour field). **Needed by:** nothing.

## In scope / Out of scope
- In: dropping the tab system; label-linked columns and the rules that keep a task's labels and column consistent; column drag-reorder and a column-order endpoint; adding a column from a status or from a label; per-space status sets with "Apply to existing boards"; sync, offline, tests.
- Out: virtual columns (a card shown in two columns); columns shared live between boards (a status set is a **template**, not a live link); swimlane changes; WIP rules for label columns beyond the existing `wipLimit`; converting old tabs (they are dropped).

## Decisions (answered by the project owner, 2026-12-04)
- A **label column is a real column linked to a label.** Dropping a card in it adds the label and removes the labels of the board's other label columns. Giving a task that label moves it into the column.
- **Statuses per team or project are a default set plus "Apply to existing boards"** (adds the missing ones). Boards keep their own columns and can still add and reorder them.
- **The existing phase 19 tabs are dropped.** Labels, sub-labels and list grouping by family stay.

## Part 1: remove the tab system
- Migration `drop_board_tabs`: `DROP TABLE BoardTab`; remove the relations `Board.tabs` and `Label.tabs`. It gets its own entry in the migration test (`only('drop_board_tabs')`), placed before the "upgrading from the single-user release" test.
- Server: delete `boards/board-tabs.service.ts` and its wiring (`boards.service.ts:27,49`, `boards.module.ts`), `BoardTabsController`, `toBoardTabDto` (`board-views.ts`), the tab events `board.tab.*`, the tab parts of `tree/sync.service.ts` (the fetch tuple, both destructurings, the empty branch and the output, ~135-191), `BoardDetailDto.tabs` and the copy in `duplicate` (`boards.service.ts:217`). In `labels.service.ts`, `impactedSpaces` (186-193) and `dropTabs` (214-228, called at 138, 180, 263) are replaced by the column-unlink rules below.
- Shared: remove the tab DTOs and schemas (`BoardTabDto`, `createBoardTabSchema`, `updateBoardTabSchema`, `orderBoardTabsSchema`), `tabsPerBoard`, `SpaceChangesDto.tabs`, `taskMatchesTab`/`TabSub` (`boards/families.ts:88-113`), the realtime constants `board.tab.*`.
- Web: Dexie `version(12)` with `boardTabs: null` (drops the table); remove the strip and its logic in `board-page.ts` (template 95-130, signals 478-493, filters 544-551 and 565, restore effect 612-616, helpers 675-684, actions 731-792), `TabPickerDialog` (`board-dialogs.ts:352-393`), `addTab`/`removeTab`/`orderTabs`/`onTab` and the tombstoning in `deleteLabel` (`board-store.ts`), the `boardTabs` lines in `Sync.apply`, `purgeSpaces`, `dropBoards`. The `os_planner.board.tab.*` device keys and the `?tab=`/`&sub=` address parameters are ignored (a leftover address still opens the board).
- Tests: delete `apps/web/e2e/label-tabs.e2e.mjs`; remove the tab tests in `apps/server/test/labels-tabs.test.ts`, the tab routes in `authz.test.ts` (~399, 889, 1260-1263) and the tab parts of the phase 19 migration test expectations where they apply; remove the `board.tabs.*` i18n keys and the `tabs` parameter of `label.deleteParentMessage`.

## Part 2: label columns
### Data model
```
BoardColumn adds  labelId STRING? → Label.id  ON DELETE SET NULL
```
- A label links to **at most one column per board** (`409 column_label_exists`, checked in code under the space lock). The label must be usable in the board's space (`LabelsService.assertUsable`). A sub-label can be linked too.
- A column keeps its own `kind` (`todo`, `doing`, `done`, `custom`); `done` still drives `completedAt`. A label column is normally `custom` or `doing`; linking a `done` column is allowed.
- This is migration `column_label`, with its own migration test (`only('column_label')`).

### Rules (shared, pure, normalise and never reject)
`reconcileLabelColumn(task, change, columns)` in `packages/shared/src/boards/label-columns.ts`, exported from `@os-planner/shared/boards` **and** `@os-planner/shared/lite` (the task store on the first-load path uses it). Inputs: the task's current column and label set, the requested change (a move, or a new label set), and the board's columns with their `labelId`. Output: the `{ columnId, labelIds, position? }` to store. Rules:
1. **Move into a label column** → add its label, remove the labels of the board's *other* label columns.
2. **Move into a plain column** → remove all labels that link to a column of this board.
3. **Gaining a label-column label** (drawer, offline update, sync op) → the task moves to that column, at the end.
4. **Losing the label while in its column** → move to the nearest plain column to the left, else the first plain column.
5. **Several label-column labels arriving at once** → the last in the patch wins (like `normalizeLabelIds`, which still runs first for families).
6. `completedAt` follows the destination column's `kind` exactly as today (`tasks.service.ts:431-447` and `582-590`; web `board-store.ts:533-545, 571`).
Labels that do not link to any column are untouched.

Every writer calls it, in the same place as `normalizeLabelIds`:
- server: `TasksService.create` (a task created with a label-column label starts in that column), `update`/`setLabels`, `move`, `setCompleted`, the sync ops `task.create|update|move`, `BoardsService.duplicate` (the column's `labelId` is copied; tasks are copied as they are), the Local history re-apply;
- web: `BoardStore.createTask`, `updateTask`, `moveTask`, so the device shows what the server will store.

### Merge (phase 15)
`place` (column and position) and `labelIds` stay separate merge groups. After the merge decides each group, **reconcile** the result, inside the transaction and before storing, so the stored pair is always consistent. The device's rejected values go to Local history as today. Activity: `labeled`/`unlabeled` and `moved` entries, one pair per change (the label change caused by a move is logged with a "via column" marker, not as a user edit).

### Label lifecycle
- Deleting a label, or switching `inheritable` off for a label used by a board of another space: **unlink** the columns pointing at it (`labelId = null`); the column and its tasks stay. `lockSpaces` includes those columns' spaces (the same pattern the tab tombstoning used).
- `PATCH columns/:id { labelId }` (`MANAGE_BOARDS`): linking moves every task of the board that carries the label into the column, in one transaction (position: end, original order); unlinking changes nothing. Setting `labelId` to a label already linked on the board is `409 column_label_exists`.
- Deleting a label column (existing `DELETE columns/:id { moveTo }`) behaves as today; the tasks moved out lose that column's label (rule 2/1 against the destination).

## Part 3: reorder and add columns
- New `PUT /api/boards/:id/columns/order` (`MANAGE_BOARDS`): body lists every live column exactly once, `422 bad_order` otherwise, positions are re-spread (copy of the removed tab-order code). Today reordering is a PATCH of one column's position (`boards.controller.ts:142-146`).
- Board view: managers **drag column headers** (a horizontal `cdkDropList` on the header row; cards keep their own lists), with a keyboard alternative in the column menu (**Move left / Move right**). Non-managers see no handle.
- Column menu: rename, colour (the phase 25 colour field), WIP limit, kind, **Link to label…** / **Unlink**, delete (with "move tasks to").
- **Add column** at the right end of the board (managers): choose **New status** (name, kind, colour) or **From a label…** (picker of the board's usable labels that are not linked yet; the column takes the label's name and colour and is linked).
- `BoardSettingsDialog` (`board-dialogs.ts:40-152`) keeps its up/down arrows, and gains the colour field and the label picker.
- List view: the status select lists all columns, label columns included.

## Part 4: statuses per team or project
### Data model
```
SpaceStatus { id, spaceId, name, kind, color?, labelId?, wipLimit?, position, seq, deletedAt }   @@index([spaceId, seq])
```
Migration `space_statuses` (own migration test). Limit `statusesPerSpace` 30 in `BOARD_LIMITS`. Positions are fractional-index strings (never `ORDER BY position`). Rows carry the space `seq` and a tombstone like `BoardColumn`.

### Rules
- A status set belongs to a **team space or a project space**. A board's default set is the first non-empty set found walking up from the board's own space (project chain, then team); if none, the built-in To do / Doing / Done (`boards.service.ts:31-35`, names localised by the client as today).
- Board creation without a `columns` body (`boards.service.ts:115`, `128-133`) copies that set (name, kind, colour, label link, WIP limit). The web's `board-list.ts:187-195` stops sending localised defaults when a set applies, and sends them only as the fallback.
- **Apply to existing boards**: adds the statuses whose name (ignoring case and accents) a board does not have, in the status order (placed after the board's last column that came from the set, else at the end); never removes, renames or reorders existing columns; a board that would exceed `columnsPerBoard` is skipped and counted. Scope: the boards of **that space only** (project boards are not changed by a team set; a project can define its own).
- Deleting a label unlinks it from statuses too (`labelId = null`).

### API (all with `@Authz`; write = `MANAGE_BOARDS` in the space, read = `VIEW_BOARDS`)
- `GET spaces/:id/statuses`, `POST spaces/:id/statuses`, `PATCH statuses/:id`, `DELETE statuses/:id`, `PUT spaces/:id/statuses/order`.
- `POST spaces/:id/statuses/apply { dryRun }` → `{ boards, columnsAdded, skipped }`; the dry run and the real run share one planner and return equal numbers.
- Events `space.status.created|updated|deleted` to room `space:<id>` (ids only, like other space events).
- Sync: `statuses?` in `SpaceChangesDto`; server: the fetch tuple and destructurings in `tree/sync.service.ts`, filtered by the person's `VIEW_BOARDS` in that space; web: Dexie `spaceStatuses: 'id, spaceId'` (same `version(12)` as the tab drop), `Sync.apply`, `purgeSpaces`.

### Web UI
The **Statuses** tab on the phase 25 page (`space-board-settings-page.ts`): the list (drag and keyboard reorder), add, edit (name, kind, colour, optional label, WIP), delete, and **Apply to existing boards** with a dry-run confirmation ("Add N columns to M boards"). An empty set shows the built-in defaults as a hint with "Start from the defaults". Read-only without `MANAGE_BOARDS`.

## i18n keys
`board.col.*` (move, moveLeft, moveRight, link, unlink, addStatus, addFromLabel, linkedTo, colour), `status.*` (title, add, apply, applyConfirm with counts, applied, empty, defaults), `board.err.column_label_exists`, `board.err.bad_order`, `activity.viaColumn`; remove `board.tabs.*`. `en.json` and `pt.json`.

## Security & permissions
- Column order, link and status writes: `MANAGE_BOARDS` (bit 27); label linking also requires the label to be usable in the space. A board, space or label the person cannot see is 404 like everything else.
- Every new route has `@Authz` and a case in `authz.test.ts` (hidden = missing, mass assignment: board/space ids come from the path, never the body; `REVIEWED_FIELDS` ~2134).
- `labelId` of a column or status must pass `assertUsable` so a label from a team the person is not in cannot be revealed.
- Moving a card still needs the board's edit permission; the label change it causes does **not** need `MANAGE_LABELS` (it is a consequence of the column, like the `done` flag).

## Quota impact
None (no stored bytes). Row counts are limited: `columnsPerBoard` 30 (unchanged), `statusesPerSpace` 30.

## Proxy
Nothing to change (no new prefixes, sockets or sizes).

## Implementation steps
1. Shared: `reconcileLabelColumn`, DTO changes (`labelId` on `ColumnDto`, status DTOs, order schema), remove tab schemas and helpers; limits.
2. Migrations `drop_board_tabs`, `column_label`, `space_statuses`; server: remove tabs, reconcile in every task writer, column link/unlink/order, label-delete unlink, statuses service and routes, board creation from the set, sync and events.
3. Web: Dexie v12, remove the tab strip, label-column behaviour in the store, header drag, add-column menu, settings dialog, Statuses tab.
4. Tests, i18n, README (Boards: tabs removed, label columns, statuses), `phases/todo.md`, an entry for the removed tabs in `CHANGELOG`.

## Acceptance criteria
1. [shared] `reconcileLabelColumn` table tests for rules 1-6, labels outside any column untouched, a patch with two label-column labels, a legacy set; `normalizeLabelIds` still passes.
2. [server] Label-column rules through REST (create, PATCH, `PUT tasks/:id/labels/:labelId`, move, complete) and sync ops (`task.create|update|move`, with and without `base`); the merge result is reconciled; an old client sending a label without its column ends consistent.
3. [server] Linking a column moves the tasks that carry the label; `409 column_label_exists`; deleting a label or switching `inheritable` off unlinks columns (also in another space) and statuses; duplicate copies the link.
4. [server] `PUT boards/:id/columns/order` (allowed, `422 bad_order`, 403 for a member without `MANAGE_BOARDS`, 404 hidden).
5. [server] Statuses: CRUD and order, inheritance (project set, else team set, else built-ins) at board creation, apply (dry run equals real run, never removes or renames, respects `columnsPerBoard`), tombstones in sync, hidden spaces not sent.
6. [server] Migrations: `drop_board_tabs`, `column_label`, `space_statuses` each applied to a database with phase 19 tabs and boards; the upgrade-from-single-user test still passes; every new route is in `authz.test.ts`.
7. [web e2e] A `QA` label column: dragging a card in adds the label and out removes it; giving a card the label in the drawer moves it; offline then sync stays consistent; a second device sees the same.
8. [web e2e] Drag a column header and see the new order on a second device; keyboard Move left/right; a member without `MANAGE_BOARDS` has no handles.
9. [web e2e] Add a column from a label; link and unlink an existing column; a team status set is used by a new project board (and a project's own set overrides it); **Apply to existing boards** shows the dry-run counts and adds the columns.
10. [web] No tab strip, `?tab=` is ignored, the old device keys do no harm; `boards.e2e`, `offline-merge.e2e`, `a11y.e2e` still pass.
11. [i18n] `node scripts/i18n-check.mjs` passes; no `board.tabs.*` key is left.

## Definition of done
See [overview §4.3](overview.md#43-definition-of-done-all-phases). Remember: the Prisma client must be regenerated after the schema change, shared is rebuilt before server and web, and a migration test is needed for each migration.

## Result
Built 2026-12-04 (uncommitted on branch `phases23-26`).

- **Built before phase 25.** The first version added only what 26 needs: the colour field and a Board settings page with a Statuses tab. Phase 25 was built right after and completed both (contrast warning, labels manager, Labels tab, inherited labels); the page's routes are now `t/:teamId/labels` and `t/:teamId/p/:projectId/labels` with `?show=statuses` for this phase's tab.
- **Tabs removed:** migration `drop_board_tabs`, `board-tabs.service.ts`, the tab routes, DTOs and helpers (`taskMatchesTab`), Dexie `boardTabs` (null in v12), the tab strip, `TabPickerDialog`, `board.tabs.*` and the tab error keys, `label-tabs.e2e.mjs` (its sub-label test lives on in `labels.e2e.mjs`). `?tab=`, `?sub=` and the old `os_planner.board.tab.*` device keys are ignored.
- **Label columns:** shared `boards/label-columns.ts` (`reconcileLabelColumn`, `columnLabelIds`; also in `/lite`), server `column-labels.service.ts` used by every task writer (REST create/update/label routes/move/complete, sync ops, merge results) with `fieldSeq` bumps for `place`, `labelIds` and `completed`; linking a column moves the cards that carry the label (`409 column_label_exists`); deleting a label or switching `inheritable` off unlinks columns and statuses; the history marks label changes that came from a column (`viaColumn`); the same rules run in the web store (`createTask`, `updateTask`, `moveTask`).
- **Order:** `PUT /api/boards/:id/columns/order` (`MANAGE_BOARDS`, every live id exactly once, `422 bad_order`); header drag (CDK horizontal list, managers only, off while swimlanes are on), `Alt+←/→` on the handle, *Move left/right* in the column menu. Cards use `cdkDropListConnectedTo` instead of a drop-list group so they cannot land in the column list.
- **Statuses:** `SpaceStatus` (migration `space_statuses`), `StatusesController` (list, create, order, apply with dry run, patch, delete), sync `statuses` per space, realtime `SPACE_STATUS_EVENTS`, Dexie v12 `spaceStatuses`. A new board copies the nearest non-empty set (own space, parent projects, team); without one the web client sends To do / Doing / Done in the person's language. `apply` uses one plan for the dry run and the real run, compares names ignoring case and accents, puts new columns after the last column that came from the set, and skips boards that would pass 30 columns.
- **UI:** column menu (move, edit, unlink, delete with a target column), *Add column* > *New status* / *From a label*, `ColumnDialog` (name, meaning, colour, limit, label), a details button per column in the board settings dialog, link icon on label columns.
- **Tests:** shared +9 (reconcile rules) = 447; server `label-columns.test.ts` (32), `labels-tabs.test.ts` (tab parts removed), `authz.test.ts` (new routes), `migration.test.ts` (phase 26 and an exact-name `only()`); web unit +2 (`normalizeHex`); web e2e `labels.e2e.mjs` (4: sub-labels, label columns with drag/drawer/offline/second device, reorder + keyboard + drag + add from label + unlink, statuses with inheritance and apply). `boards.e2e`, `offline-merge.e2e` and `a11y.e2e` pass; `i18n-check` passes; `ng build` compiles.
- **Full server run:** 782 pass, 4 fail, none in this phase: `collab-redis` and `realtime` need Redis (`docker compose --profile scale up -d redis`; with Redis started they pass, 21/21); a notebook-search test in `sharing.test.ts` or `teams.test.ts` failed in the full run and again in a two-file run, but passes alone (flaky, no search code was changed).
- **Not done / for a person:** the column header drag was not tried by touch; the initial bundle is 1.02 MB against a 950 kB warning budget (it was not measured before this phase).
