# Phase 25: Labels: custom colours and a labels page per team or project

## Goal
Let people pick **any colour** for a label (not only the 10 preset swatches) and give every team and project a **dedicated Labels page**, so labels are managed in one place instead of only from a board's menu.

**Depends on:** 12 (labels), 19 (sub-labels). **Needed by:** 26 (its Statuses tab lives on the same page and its colour field is reused for columns).

## In scope / Out of scope
- In: a colour field (palette + custom + hex), the labels manager shared by the dialog and the page, the page and its routes for a team and for a project, the inherited-labels section, entry points, tests.
- Out: new server fields or routes (the server already accepts any `#rrggbb`); label templates; moving a label between spaces; the Statuses tab (phase 26).

## Today
- The server accepts any colour: `labelFields.color = /^#[0-9a-fA-F]{6}$/` (`packages/shared/src/dto/boards.ts:370-375`), lowercased in `labels.service.ts:105,144`. Only the web limits it: `LABEL_COLORS` (`packages/shared/src/boards/color.ts:28-39`, 10 values) feeds the swatches at `board-dialogs.ts:181-185` (edit) and `207-211` (new); the default is `LABEL_COLORS[5]`.
- Labels are managed only by `LabelsDialog` (`features/boards/board-dialogs.ts:160-350`) opened from the board menu (`board-page.ts:85, 969-972`), for the space of that board.
- A native colour input already exists in `features/team/roles-editor.ts:159-166` (a pattern to copy).

## Decisions
- The page lives where the labels live: under the **team** and under each **project** (a project's page also shows what it inherits). Labels belong to a space (`Label.spaceId`), and boards of a project can use the labels of the project and of its ancestors that are `inheritable` (`LabelsService.ancestorSpaces`, `usable`).
- A sub-label keeps its parent's colour (phase 19 rule); the colour field is hidden for sub-labels.
- Colours are free, but the UI warns when the text colour computed by `textColorOn` has a contrast below 3:1 on a card (it never blocks saving).

## Web UI
### Colour field (`features/boards/color-field.ts`)
- A standalone component with `[(value)]`: the preset swatches (from `LABEL_COLORS`), then a **Custom** swatch that opens `<input type="color">`, and a hex text field (`#rrggbb`, normalised to lowercase, invalid text keeps the old value and shows an error state).
- Shows the live chip preview with `textColorOn` and the contrast warning (`contrastRatio` from `shared/boards/color.ts`, exported on the main entry; check that a runtime import goes through `@os-planner/shared/boards` as the notes require).
- Keyboard: swatches are a radio group; the custom input is reachable and labelled.
- Used by the labels manager now, and by the board column colour in phase 26.

### Labels manager (`features/boards/labels-manager.ts`)
- The body of `LabelsDialog` extracted into a component taking `spaceId`. It keeps phase 19's tree, "Add sub-label", the `sprint:01` typing shortcut and the group banner; editing a label uses the colour field.
- Adds: search box, description field, the `inheritable` switch (project and team), and a **usage count** per label (tasks on this device, from Dexie `tasks`/`taskLabels` via `BoardStore`).
- Permissions: edit needs `MANAGE_LABELS` in the space (`BoardStore.canIn(spaceId, …)`); without it everything is read-only.
- `LabelsDialog` becomes a thin wrapper around it, with a "Manage labels" link to the page.

### Page
- Routes next to `app.routes.ts:25-28`: `t/:teamId/labels` and `t/:teamId/p/:projectId/labels`, component `features/boards/space-board-settings-page.ts` with a tab strip **Labels** (this phase) and **Statuses** (phase 26; the tab is not rendered until then).
- Header shows the breadcrumb `Team / Project`, and the space's name.
- **Labels tab**: the manager for the space; below it a read-only **Inherited labels** section listing the labels from ancestor spaces (project chain, then team) grouped by origin, each with a link to that space's page.
- Visible to anyone who can see boards in the space (`VIEW_BOARDS`); a person without it gets the same "not found" as other hidden pages.
- Entry points: a **Labels** button in the team/project navigation (`features/team/team-page.ts:41-56`), the board menu ("Manage labels" opens the page for the board's space), and the link inside the dialog.

## i18n keys
`labels.page.*` (title, inherited, inheritedFrom, empty, usage, search, readOnly), `color.*` (custom, hex, hexInvalid, lowContrast, preset). `en.json` and `pt.json`.

## Security & permissions
No new routes: label writes stay `MANAGE_LABELS` (bit 28) and reads stay with the board scope. Guard the page route with the same permission check the sidebar uses, so a hidden space is not revealed by the address. Colour text is validated by the server schema as before.

## Quota impact
None (`labelsPerSpace` 200 stays).

## Proxy
Nothing to change.

## Implementation steps
1. `color-field.ts` and its contrast helper tests; use it in the existing dialog first.
2. Extract `labels-manager.ts`; the dialog wraps it.
3. The page, routes, tabs shell, inherited section, entry points.
4. Tests, i18n, README (Boards section: labels page and custom colours), `phases/todo.md`.

## Acceptance criteria
1. [shared/web unit] The hex normaliser and the contrast warning: `#ABC123` → `#abc123`, `#abc` and `red` are refused, the warning shows below 3:1 for both a light and a dark card colour.
2. [server] `PATCH labels/:id` with a custom hex is stored lowercase; a non-hex colour is `400`.
3. [web e2e] Create a label with a custom colour: the chip on a board card, in the filter dropdown and in the drawer uses it; editing the colour updates other devices.
4. [web e2e] The page opens from a team and from a project; the project page shows the team's inheritable labels read-only with a link back.
5. [web e2e] A member without `MANAGE_LABELS` sees the page read-only (no add, no edit, no colour field); a person who cannot see the space gets "not found".
6. [web e2e] The usage count equals the tasks carrying the label; deleting a label still shows the phase 19 impact counts.
7. [a11y] axe passes on the page and the colour field (keyboard reachable).
8. [i18n] `node scripts/i18n-check.mjs` passes.

## Definition of done
See [overview §4.3](overview.md#43-definition-of-done-all-phases).

## Result
Built 2026-12-04 (uncommitted on branch `phases23-26`), after phase 26 (which had already added the first colour field and the page).

- **Colour field** `features/boards/color-field.ts`: presets, a custom swatch (native colour input), a hex field (`normalizeHex`: `#ABC123` becomes `#abc123`, anything else keeps the old value and shows an error), an optional "no colour", a live chip (`[preview]`, text colour from `textColorOn`) and the contrast warning. Swatches are a radio group.
- **Contrast warning, as built:** `textColorOn` always gives a text colour with at least 4.5:1 on the chip, so the 3:1 test of the spec can never fail on the text. The warning therefore measures the colour itself against the card (`lowContrastCards`: below 3:1 on a light card `#ffffff` or a dark one `#1c1b1f`) and is shown only for a colour that is not one of the ten presets (several presets are below 3:1 on a white card but carry their own readable text). It never blocks saving.
- **Labels manager** `features/boards/labels-manager.ts` (the body of the old dialog, plus a search box, a description, a usage count per label from the tasks on this device, the colour field behind a palette button per label, read-only without `MANAGE_LABELS`); `LabelsDialog` is now a thin wrapper with a *Manage labels* link to the page. Shared dialog styles moved to `dialog-styles.ts`.
- **Page** `features/team/space-board-settings-page.ts`, routes `t/:teamId/labels` and `t/:teamId/p/:projectId/labels`, tabs **Labels** and **Statuses** (`?show=statuses`; the phase 26 routes `…/boards` are gone), breadcrumb `Team / Project / …`, **Inherited labels** grouped by origin with a link to that space's page. It needs `VIEW_BOARDS` in the space, otherwise `app-not-found`. Entry points: *Labels* and *Statuses* buttons on the team and project pages, and the link in the labels window. The board menu still opens the window (it stays in context); the page is one click further.
- **Server:** no change, one test added (a custom colour is stored in lower case on create and update; `400` for anything that is not `#rrggbb`).
- **Tests:** web unit `color-field.spec.ts` (hex normaliser, contrast warning for a light and a dark card), server `labels-tabs.test.ts` +1, web e2e in `labels.e2e.mjs` (custom hex on a card, in the filter and in the drawer, an edit on another device, usage counts, search, the delete message with its counts, the project page's inherited section and link back, a member read-only, a stranger gets "not found"), axe on the Labels page (with the colour field) and the Statuses page in `a11y.e2e.mjs`. `boards.e2e`, `i18n-check` (1898 keys) and `ng build` pass.
- **Deviations:** the delete confirmation of a label with sub-labels says how many sub-labels and tasks it touches (the phase 26 text; there are no tabs any more). A usage count is of tasks on this device (open a board to load its tasks).
