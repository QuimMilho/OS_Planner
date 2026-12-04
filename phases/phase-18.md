# Phase 18: Navigation and channel-ordering fixes

## Goal
Fix two things people hit every day: the **Home** item of the left rail stays selected while you are in direct messages or in the server directory (Discovery), and **voice channels cannot be dragged** in the channel list although text channels can. While in there, make **categories** draggable too.

**Depends on:** 7 (channels), 8 (DMs), 16 (voice channels). Both bugs were reproduced by reading the code; neither is specific to the desktop app (it loads the same website).

## In scope / Out of scope
- In: one "section" signal for the rail, the Discovery item using it, `aria-current` on the lit item; draggable voice channels; correct drop positions; draggable categories; tests.
- Out: reordering projects or teams, a new rail layout, drag and drop on touch screens beyond what the CDK already does, reordering channels across spaces.

## Bug 1: Home is lit on DMs and on the directory
- `features/shell/rail.ts:18-28` lights Home with `[class.on]="!nav.teamId()"`.
- `core/nav-context.ts:75`: `teamId` has a value only on team places (`/app/t/...`, and a channel, board, calendar or page that belongs to a team). `/app/dm`, `/app/dm/:id` and `/app/directory` are not team places, so `teamId()` is null and Home stays lit next to DMs, or next to Discovery.
- The Discovery item uses `routerLinkActive` (rail.ts:67-77), the DMs item uses `nav.inDms()` (rail.ts:29-42), teams use `nav.teamId() === t.id` (rail.ts:47-65): three different mechanisms, which is how the gap appeared.

### Fix
- `NavContext` gets one computed `section`: `'team' | 'dms' | 'directory' | 'home'`.
  - `team` when `teamId()` is set; `dms` from the existing `inDms` (line 47); `directory` for `/app/directory`; otherwise `home`.
  - Any other personal screen (`tasks`, `calendar`, `search`, `history`, `trash`, `settings`, `admin`) is `home`, as today.
- The rail reads only `section()`: Home is lit when `section() === 'home'`, DMs when `'dms'`, Discovery when `'directory'`, a team when `'team'` and its id matches. `routerLinkActive` goes away from Discovery.
- The lit item carries `aria-current="page"`.
- `features/shell/shell.html:15` (which sidebar to show: team sidebar, DM sidebar, personal tree) keeps working as it does. On the directory page the personal tree stays, as today.

## Bug 2: voice channels cannot be dragged
- `features/chat/channel-list.ts:168-203`: the voice branch of the `#row` template draws a plain `<div class="row voice">` with no `cdkDrag`, no `[cdkDragData]` and no `[cdkDragDisabled]`. The text branch (205-209) has all three.
- The lists themselves already contain voice channels (`channel-list.ts:475` and `479-481` filter only `kind !== 'category'`), and the server already accepts them: `PUT /api/spaces/:id/channels/order` (`chat.controller.ts:86`, guarded by `MANAGE_CHANNELS`) calls `ChannelsService.reorder` (`channels.service.ts:324`), which has no kind filter. New channels are already placed among all non-category siblings (`channels.service.ts:255`). **No server change.**

### Second bug in the same code: dropped channels land one slot off
`dropped()` (`channel-list.ts:538-557`) works out the new position from `target.items`, which still holds the voice channels, but the CDK reports `currentIndex` counting only the rows that have `cdkDrag`. So a text channel dropped below a voice channel lands one slot away for every voice channel above it. The same happens when voice is off: `@if (features.voice())` hides the voice rows, but they stay in `items`.

### Fix
- Make the voice row draggable: wrap the voice row **and its participant rows** (194-202) in one element with `cdkDrag`, `[cdkDragData]="c"` and `[cdkDragDisabled]="!g.canManage"`, so the people under a channel move with it.
- Build the drop data from what is rendered: `looseDrop.items` and each category's `drop.items` leave out voice channels when `features.voice()` is false (they are not on screen and cannot be dropped on).
- Keep `positionBetween` for the new position; it already works on neighbours' fractional positions.

## Feature: reorder categories
- Today category headers (`channel-list.ts:122-144`) are not draggable, so categories keep the order they were created in.
- Each group gets a `cdkDropList` of its category blocks (header + its channel list). Dragging a category moves the whole block; its channels keep their `parentId`.
- Save with the same endpoint: `items: [{ id, parentId: null, position }]`. `parentFor` (`channels.service.ts:219-231`) already refuses a category inside a category, and the web must not offer it: a category can only be dropped among the categories of the same group.
- Only people with `MANAGE_CHANNELS` can drag (same as today: `[cdkDragDisabled]="!g.canManage"`).
- A category is draggable by its header only, so the buttons inside it (collapse, add channel) keep working: use a `cdkDragHandle`.

## Data model / API
None. No migration, no new route, no new settings.

## i18n keys
None, except an accessible label for the drag handle of a category (`channel.moveCategory`) in `en.json` and `pt.json`.

## Security & permissions
Unchanged: the reorder route needs `MANAGE_CHANNELS`, a channel the person cannot see is never in the list, and the server checks every id against the space (`channels.service.ts reorder`).

## Quota impact
None.

## Implementation steps
1. `NavContext.section`, rail template, `aria-current`; remove the `routerLinkActive` on Discovery.
2. Voice row draggable; drop data built from the rendered rows.
3. Category drop list and drag handle; `dropped()` handles a category move (`parentId: null`).
4. Tests (below); README: one line under "Voice and video" or the channel section if it describes reordering.

## Acceptance criteria
1. [web e2e] On `/app/dm` only the DMs item is lit, on `/app/directory` only Discovery, on `/app` only Home, inside a team only that team, and Home is not lit in any of the last three. Extend `dm.e2e.mjs` (line ~101 clicks `[data-rail=dms]`) and `joining.e2e.mjs` (line ~288 clicks `app-rail [data-rail=directory]`).
2. [web e2e] With a media server reachable or not (voice "on" is enough: use the mode of `voice.e2e.mjs` that has voice on without a LiveKit container), a manager drags a voice channel above a text channel, then into a category. The order survives a reload and shows on a second device.
3. [web e2e] A text channel dropped below a voice channel lands exactly there; with voice off, text reordering is still exact.
4. [web e2e] A manager reorders two categories; their channels stay inside them; a member without `MANAGE_CHANNELS` cannot drag anything.
5. [server] `chat.test.ts` (line ~257) reorders a **voice** channel and a **category**; a category inside a category answers 422; a channel of another space answers 404 (voice setup as in `voice.test.ts`, which has the fake LiveKit).
6. [web] The participant rows of a voice channel move with it and keep showing who is in the call.

## Definition of done
See [overview §4.3](overview.md#43-definition-of-done-all-phases).

## Result (2026-12-03)
Built:
- `NavContext.inDirectory` and `section` (`team | dms | directory | home`); `rail.ts` reads only `section()`, sets `aria-current="page"` on the lit item, no more `routerLinkActive`.
- `channel-list.ts`: the voice row and its participant rows sit in one `cdkDrag` (`data-voice-item`); drop data (`items`) is built from what is on screen (voice channels left out when voice is off), so `currentIndex` matches; categories are dragged by a `cdkDragHandle` grip (`data-category-handle`, label `channel.moveCategory`) among the group's categories (`ofCategories` list + `canEnter` predicate: a category never goes into a channel list, a channel never into the category list, nothing crosses spaces).
- Tests: `chat.test.ts` (voice channel + category reorder, 422, 404, 403), `lit()` checks in `dm.e2e.mjs` and `joining.e2e.mjs`, "channel list drag and drop" in `voice.e2e.mjs`. README line added.

Found by running the e2e (neither was visible from reading the code), both fixed in `channel-list.ts`:
- **Dragging did not work at all, text channels included.** The rows come from one `<ng-template #row>` declared outside every `cdkDropList`, so their `cdkDrag` found no list: the drag started, the row never dropped and no request was sent. Each list now has a `listInjector` directive and the outlet uses `ngTemplateOutlet … ; injector: li.injector`.
- **Channels could not move into a category.** `CdkDropList` hides the `cdkDropListGroup` from lists nested inside another drop list, and the category lists sit inside the categories' list. The channel lists are now joined with `[id]` + `[cdkDropListConnectedTo]="g.listIds"` (the loose list and each open category's list; `listIds` is rebuilt when a category is collapsed).
- The CDK decides the place by the direction the pointer last moved in, so the e2e `drag()` arrives from the far side of the target row and presses a small handle in its middle.

Checked on 2026-12-03: `tsc`, `ng build`, `i18n-check`; `chat.test.ts` 40/40; `dm.e2e` 3/3, `joining.e2e` 4/4, `voice.e2e` "channel list drag and drop" and "voice off" (with `E2E_NO_VOICE=1`, so the real-LiveKit tests were skipped).
Not caused by this phase: `voice.e2e` "voice channels are made and listed…" fails most runs (3 of 4) at the channel settings step (`userLimit` saved as null while `quality` is saved); `channel-settings.ts` was not touched.

Update 2026-12-04: with a real media server running, "channel list drag and drop" failed because the test made Ben a call participant with a made-up webhook and the server's reconciliation (every 5 s in the e2e stack) swept him away; the test now has Ben really join the call (the page behaved correctly). It passes, as does the whole of `voice.e2e.mjs`. The note above about "voice channels are made and listed…" failing most runs was not seen again.
