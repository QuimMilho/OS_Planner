# Phase 23: Fixes: the "Move to…" dialog and links in task descriptions

## Goal
Fix two bugs reported on 2026-12-04: the **Move to…** dialog of folders and pages opens with no options, and a URL cannot be saved in a task description.

**Depends on:** 12 (boards, task descriptions), 17 (the shared description check runs on the server too). **Needed by:** nothing.

## In scope / Out of scope
- In: the folder/page move dialog (`MoveDialog`), the task description link check, tests.
- Out: the notebook-to-another-space dialog (`NotebookMoveDialog`, "Move notebook to…"), which works as designed; moving a page to another space (the server refuses it on purpose).

## Decisions
- A folder or page moves **inside its own space** only. The list shows the notebooks and folders of that space (not only the person's personal notebooks).
- A notebook row in the dialog is a real target meaning "top level of this notebook" (`parentId: null`).
- The description check stays strict (unknown nodes and marks are refused) but accepts every attribute the editor's link mark really produces.

## Cause of bug A (Move to… is empty)
`MoveDialog` (`apps/web/src/app/features/shell/move-dialog.ts:68`) loops over `TreeStore.tree()`, which holds **personal notebooks only** (`data/tree-store.ts:62`, `build((n) => this.isPersonal(n))`). The same tree row (`features/shell/tree.ts:228` and `:253`) is also used for team and project notebooks (`features/team/team-sidebar.ts:267`, `:270`) and for notebooks shared with the person (`features/shell/shell.html:16`). In those places the list is empty (no personal notebooks) or wrong (personal folders that the server refuses: `pages.service.ts:134`).

A second defect: the notebook row is a disabled heading (`heading: true, disabled: true`, line 69), so a folder can never move to the top level of its notebook, although `TreeUi.moveTo` (`tree.ts:147`) and `categories.service.ts:146-152` accept `parentId: null`.

## Cause of bug B (a URL cannot be a description)
The description editor (`features/boards/task-drawer.ts:619`) turns URLs into links (`autolink: true`). TipTap 3.35's link mark always serialises five attributes: `href`, `target`, `rel`, `class` and `title` (`null` by default). `validateTaskDescription` (`packages/shared/src/boards/description.ts:57`) allows only four of them and answers `unknown_attr`. `flushDescription` (`task-drawer.ts:644-655`) runs that check before saving and shows `task.descriptionInvalid`, so nothing is sent. The server runs the same check (`boards/tasks.service.ts:336-337`) and would answer `400 invalid_description:unknown_attr`. The existing test (`boards.test.ts:111`) builds links with `href` only, so it never saw this.

## Changes
### Move dialog
- Take the space of the item being moved and list `TreeStore.treeOfSpace(spaceId)` (`tree-store.ts:65`). A notebook shared with the person (no space of their own to manage) lists only its own notebook.
- Make every notebook row selectable as "top level". Keep the exclusions: the item itself, its descendants, and its current parent (a no-op).
- Pages can go into any folder of the same space where the person may edit pages (`AccessStore.can`); disable the others with a hint.
- Show an empty-state text when nothing is left ("There is nowhere else to move this.").
- No server change.

### Description check
- Link attributes: `href` (as today), `target` null or `_blank`, `rel` null or a string up to 200 characters, `class` null or a string up to 200 characters, `title` null or a string up to 500 characters. Anything else stays `unknown_attr`. A wrong type is `bad_attrs`.
- The stored document is stored as received (null attributes included); nothing is rewritten.
- A test fixture helper `editorLink(href)` returns the real shape (`attrs: { href, target: '_blank', rel: 'noopener noreferrer nofollow', class: null, title: null }`).

## i18n keys
`tree.moveNothing` (empty state), `tree.moveTopLevel` (the notebook row hint). `en.json` and `pt.json`.

## Security & permissions
No new routes. The link protocol rule (`http`, `https`, `mailto` only) is unchanged; `javascript:` and `data:` stay refused. The attribute length limits keep a hostile client from storing large attributes.

## Quota impact
None.

## Proxy
Nothing to change in `deploy/nginx/os-planner.conf.template` (no new prefixes, sockets or sizes).

## Implementation steps
1. Shared: relax and type-check link attributes; the realistic-link test fixture.
2. Web: `MoveDialog` takes the item's space, lists `treeOfSpace`, top-level rows, empty state.
3. Tests, i18n, `phases/todo.md`.

## Acceptance criteria
1. [shared] A link with all five attributes (including `title: null`) passes; `title` of 501 characters, `target: '_self'`, a numeric `rel` and an unknown attribute fail; `javascript:` still fails.
2. [server] `PATCH tasks/:id` with a description holding a real editor link is stored and returned.
3. [web e2e] Type or paste `https://example.com/a?b=1` into a task description, leave the field, reload: the link is still there and clickable (`rel` holds `noopener`).
4. [web e2e] In a **team** notebook with no personal notebooks, "Move to…" on a page lists that team's folders; moving works and the other device sees it.
5. [web e2e] A folder moves to the top level of its notebook; a notebook shared with the person lists only its own folders.
6. [web e2e] Nothing to move to shows the empty-state text, not a blank dialog.
7. [i18n] `node scripts/i18n-check.mjs` passes in both languages.

## Definition of done
See [overview §4.3](overview.md#43-definition-of-done-all-phases).

## Result
Built 2026-12-04.

- **Link attributes:** `description.ts` now has `LINK_ATTR_MAX` (`target` is `_blank` or null; `rel` and `class` up to 200 characters; `title` up to 500). A wrong type is `bad_attrs`, any other attribute `unknown_attr`. The document is stored as received. Shared test `editorLink(href)` builds the real five-attribute shape; the server test (`boards.test.ts`) stores and returns one.
- **Move dialog:** `MoveDialog` finds the item's notebook and lists `treeOfSpace(notebook.spaceId)`; a notebook shared with the person lists only itself (`sharedTree`). A folder stays in its own notebook and its notebook row is selectable ("Top level", `data-notebook` on the button), disabled when the folder is already at the top. A page may go to any folder of the space; folders of notebooks where `AccessStore.can(EDIT_PAGES)` is false are disabled with `tree.moveNoAccess`. The empty state (`tree.moveNothing`) shows when no row is enabled. New keys: `tree.moveNothing`, `tree.moveTopLevel`, `tree.moveNoAccess` (the last was not in the plan).
- **Tests:** shared 43 in `boards.test.ts`, server `boards.test.ts` 28, new `apps/web/e2e/move-and-links.e2e.mjs` (3 tests: team notebook move + top level + second device, empty state + shared notebook, link survives a reload). i18n check passes.
- Sharing a notebook needs a team in common with the other person (the e2e creates one).
