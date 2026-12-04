import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MAT_DIALOG_DATA, MatDialog, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { RouterLink } from '@angular/router';
import { TranslocoPipe } from '@jsverse/transloco';
import { positionBetween } from '@os-planner/shared/lite';
import type { ColumnDto, ColumnKind, LabelDto, TaskDto, UpdateColumnInput } from '@os-planner/shared';
import { toProblem } from '../../core/auth-store';
import { Language } from '../../core/i18n';
import { Notify } from '../../core/notify';
import { BoardStore } from '../../data/board-store';
import { TeamStore } from '../../data/team-store';
import { Dialogs } from '../../shared/dialogs';
import { errKey } from './board-util';
import { ColorField } from './color-field';
import { DIALOG_STYLES } from './dialog-styles';
import { LabelsManager } from './labels-manager';
import { LabelChip } from './label-chip';

const KINDS: readonly ColumnKind[] = ['todo', 'doing', 'done', 'custom'];

// ---------------------------------------------------------------- board settings

/** A board's name and description, and its columns: names, limits, what a column means, order, adding and removing. */
@Component({
  selector: 'app-board-settings',
  imports: [FormsModule, MatDialogModule, MatButtonModule, MatIconModule, TranslocoPipe],
  template: `
    <h2 mat-dialog-title>{{ 'board.settings' | transloco }}</h2>
    <mat-dialog-content>
      @if (board(); as b) {
        <div class="row">
          <input type="text" class="grow" [ngModel]="b.name" (change)="rename($any($event.target).value)" [attr.aria-label]="'board.name' | transloco" maxlength="80" data-board-name />
        </div>
        <div class="row">
          <textarea [ngModel]="b.description" (change)="describe($any($event.target).value)" [attr.aria-label]="'board.description' | transloco" [placeholder]="'board.description' | transloco" maxlength="2000"></textarea>
        </div>
        <h3>{{ 'column.title' | transloco }}</h3>
        @for (c of columns(); track c.id; let i = $index) {
          <div class="row" [attr.data-column-setting]="c.name">
            <button type="button" class="icon" [disabled]="i === 0" (click)="move(c, i, -1)" [attr.aria-label]="'column.moveUp' | transloco"><mat-icon>arrow_upward</mat-icon></button>
            <button type="button" class="icon" [disabled]="i === columns().length - 1" (click)="move(c, i, 1)" [attr.aria-label]="'column.moveDown' | transloco"><mat-icon>arrow_downward</mat-icon></button>
            <input type="text" class="grow" [ngModel]="c.name" (change)="patch(c, { name: $any($event.target).value })" maxlength="80" [attr.aria-label]="'column.name' | transloco" data-column-name />
            <select [ngModel]="c.kind" (change)="patch(c, { kind: $any($event.target).value })" [attr.aria-label]="'column.kindLabel' | transloco">
              @for (k of kinds; track k) {
                <option [value]="k">{{ 'column.kind.' + k | transloco }}</option>
              }
            </select>
            <input type="number" min="1" max="999" [ngModel]="c.wipLimit" (change)="limit(c, $any($event.target).value)" [placeholder]="'column.noLimit' | transloco" [attr.aria-label]="'column.wipLimit' | transloco" data-column-wip />
            @if (c.labelId) {
              <span class="muted" data-column-linked>{{ 'board.col.linkedTo' | transloco: { label: labelName(c.labelId) } }}</span>
            }
            <button type="button" class="icon" (click)="details(c)" [attr.aria-label]="'board.col.details' | transloco" [attr.title]="'board.col.details' | transloco" data-action="column-details"><mat-icon>palette</mat-icon></button>
            <button type="button" class="icon" (click)="remove(c)" [attr.aria-label]="'common.delete' | transloco" data-action="delete-column"><mat-icon>delete</mat-icon></button>
          </div>
        }
        <div class="row">
          <input type="text" class="grow" [(ngModel)]="newName" [placeholder]="'column.newPlaceholder' | transloco" maxlength="80" (keydown.enter)="add()" data-new-column-name />
          <button mat-stroked-button type="button" (click)="add()" data-action="add-column"><mat-icon>add</mat-icon>{{ 'column.add' | transloco }}</button>
        </div>
        @if (error()) {
          <p class="err" role="alert">{{ error() }}</p>
        }
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button mat-button type="button" mat-dialog-close>{{ 'common.close' | transloco }}</button>
    </mat-dialog-actions>
  `,
  styles: DIALOG_STYLES,
})
export class BoardSettingsDialog {
  private readonly data = inject<{ boardId: string }>(MAT_DIALOG_DATA);
  private readonly store = inject(BoardStore);
  private readonly dialogs = inject(Dialogs);
  private readonly lang = inject(Language);
  private readonly notify = inject(Notify);
  private readonly dialog = inject(MatDialog);

  protected readonly kinds = KINDS;
  protected readonly newName = signal('');
  protected readonly error = signal('');
  protected readonly board = computed(() => this.store.boardById().get(this.data.boardId));
  protected readonly columns = computed(() => this.store.columnsOf(this.data.boardId));

  private async run(fn: () => Promise<unknown>): Promise<void> {
    this.error.set('');
    try {
      await fn();
    } catch (e) {
      this.error.set(this.lang.t(errKey(toProblem(e).code)));
    }
  }

  protected rename(name: string): Promise<void> {
    return name.trim() ? this.run(() => this.store.updateBoard(this.data.boardId, { name: name.trim() })) : Promise.resolve();
  }
  protected describe(description: string): Promise<void> {
    return this.run(() => this.store.updateBoard(this.data.boardId, { description }));
  }
  protected patch(c: ColumnDto, change: { name?: string; kind?: ColumnKind }): Promise<void> {
    if (change.name !== undefined && !change.name.trim()) return Promise.resolve();
    return this.run(() => this.store.updateColumn(c.id, change.name !== undefined ? { name: change.name.trim() } : change));
  }
  protected limit(c: ColumnDto, value: string): Promise<void> {
    const n = Number(value);
    return this.run(() => this.store.updateColumn(c.id, { wipLimit: value.trim() === '' || !(n >= 1) ? null : Math.min(999, Math.floor(n)) }));
  }
  protected async move(c: ColumnDto, index: number, by: -1 | 1): Promise<void> {
    const list = this.columns();
    // between the two columns on the far side of the one it swaps with
    const before = by < 0 ? (list[index - 2]?.position ?? null) : (list[index + 1]?.position ?? null);
    const after = by < 0 ? list[index - 1]!.position : (list[index + 2]?.position ?? null);
    const position = by < 0 ? positionBetween(before, after) : positionBetween(before, after);
    await this.run(() => this.store.updateColumn(c.id, { position }));
  }
  protected async add(): Promise<void> {
    const name = this.newName().trim();
    if (!name) return;
    await this.run(() => this.store.createColumn(this.data.boardId, { name }));
    this.newName.set('');
  }
  protected labelName(id: string): string {
    const l = this.store.labelById().get(id);
    return l ? this.store.labelName(l) : '…';
  }
  protected details(c: ColumnDto): void {
    this.dialog.open(ColumnDialog, { data: { boardId: this.data.boardId, columnId: c.id }, width: 'min(520px, 96vw)' });
  }
  protected remove(c: ColumnDto): Promise<void> {
    return this.run(async () => {
      if (await deleteColumnFlow(this.store, this.dialogs, c)) this.notify.info('column.deleted', { name: c.name });
    });
  }
}

/**
 * Deletes a column after asking where its cards go (and for confirmation when it is empty). Returns false when the person backed
 * out or the board would be left without a column. The server moves the cards and takes the label of the deleted column off them.
 */
export async function deleteColumnFlow(store: BoardStore, dialogs: Dialogs, c: ColumnDto): Promise<boolean> {
  const others = store.columnsOf(c.boardId).filter((x) => x.id !== c.id);
  if (!others.length) throw new Error('last_column');
  const has = store.tasks().some((t) => t.columnId === c.id && !t.deletedAt);
  let moveTo: string | undefined;
  if (has) {
    const answer = await dialogs.prompt({
      titleKey: 'column.deleteTitle',
      labelKey: 'column.moveTasksTo',
      value: others[0]!.name,
      validate: (v) => (others.some((o) => o.name === v.trim()) ? null : 'column.moveToUnknown'),
      confirmKey: 'common.delete',
    });
    if (answer?.action !== 'ok') return false;
    moveTo = others.find((o) => o.name === answer.value.trim())?.id;
  } else if (!(await dialogs.confirm({ titleKey: 'column.deleteTitle', messageKey: 'column.deleteMessage', params: { name: c.name }, confirmKey: 'common.delete', danger: true }))) return false;
  await store.deleteColumn(c.id, moveTo ? { moveTo } : {});
  return true;
}

// ---------------------------------------------------------------- one column

/**
 * A column's details: name, what it means, colour, limit and the label it is linked to (phase 26). With `columnId` it edits that
 * column; `mode: 'new'` adds a plain status and `mode: 'label'` adds a column linked to a label the board can use and no column has yet.
 */
@Component({
  selector: 'app-column-dialog',
  imports: [FormsModule, MatDialogModule, MatButtonModule, MatIconModule, TranslocoPipe, ColorField, LabelChip],
  template: `
    <h2 mat-dialog-title>{{ (data.columnId ? 'board.col.edit' : data.mode === 'label' ? 'board.col.addFromLabel' : 'board.col.addStatus') | transloco }}</h2>
    <mat-dialog-content>
      @if (data.mode === 'label' && !chosen()) {
        <p class="muted">{{ 'board.col.pickLabel' | transloco }}</p>
        @for (l of freeLabels(); track l.id) {
          <button type="button" class="pick" [class.child]="!!l.parentId" (click)="pick(l)" [attr.data-pick-label]="store.labelName(l)">
            <app-label-chip [label]="l" [parent]="parentOf(l)" />
          </button>
        } @empty {
          <p class="muted" data-no-free-labels>{{ 'board.col.noFreeLabels' | transloco }}</p>
        }
      } @else {
        <div class="row">
          <input type="text" class="grow" [ngModel]="name()" (ngModelChange)="name.set($event)" maxlength="80" [attr.aria-label]="'column.name' | transloco" (keydown.enter)="save()" data-column-dialog-name />
          <select [ngModel]="kind()" (ngModelChange)="kind.set($event)" [attr.aria-label]="'column.kindLabel' | transloco" data-column-dialog-kind>
            @for (k of kinds; track k) {
              <option [value]="k">{{ 'column.kind.' + k | transloco }}</option>
            }
          </select>
          <input type="number" min="1" max="999" [ngModel]="wip()" (ngModelChange)="wip.set($event)" [placeholder]="'column.noLimit' | transloco" [attr.aria-label]="'column.wipLimit' | transloco" />
        </div>
        <h3>{{ 'board.col.colour' | transloco }}</h3>
        <app-color-field [(value)]="color" [allowNone]="true" [label]="'board.col.colour' | transloco" />
        <h3>{{ 'board.col.link' | transloco }}</h3>
        <div class="row">
          <select [ngModel]="labelId()" (ngModelChange)="labelId.set($event)" [attr.aria-label]="'board.col.link' | transloco" data-column-dialog-label>
            <option value="">{{ 'board.col.noLabel' | transloco }}</option>
            @for (l of linkable(); track l.id) {
              <option [value]="l.id">{{ store.labelName(l) }}</option>
            }
          </select>
        </div>
        <p class="muted">{{ 'board.col.linkHint' | transloco }}</p>
      }
      @if (error()) {
        <p class="err" role="alert">{{ error() }}</p>
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button mat-button type="button" mat-dialog-close>{{ 'common.cancel' | transloco }}</button>
      @if (data.mode !== 'label' || chosen()) {
        <button mat-flat-button type="button" (click)="save()" [disabled]="!name().trim()" data-action="save-column">{{ 'common.save' | transloco }}</button>
      }
    </mat-dialog-actions>
  `,
  styles: DIALOG_STYLES + `
    .pick { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 6px 8px; border-radius: 8px; cursor: pointer; color: inherit; }
    .pick:hover, .pick:focus-visible { background: var(--surface-3); }
    .pick.child { padding-left: 28px; }
  `,
})
export class ColumnDialog {
  protected readonly data = inject<{ boardId: string; columnId?: string; mode?: 'new' | 'label' }>(MAT_DIALOG_DATA);
  private readonly ref = inject<MatDialogRef<ColumnDialog>>(MatDialogRef);
  protected readonly store = inject(BoardStore);
  private readonly lang = inject(Language);

  protected readonly kinds = KINDS;
  private readonly existing = this.data.columnId ? this.store.columns().find((c) => c.id === this.data.columnId) : undefined;
  protected readonly name = signal(this.existing?.name ?? '');
  protected readonly kind = signal<ColumnKind>(this.existing?.kind ?? 'custom');
  protected readonly color = signal<string | null>(this.existing?.color ?? null);
  protected readonly wip = signal<number | null>(this.existing?.wipLimit ?? null);
  protected readonly labelId = signal<string>(this.existing?.labelId ?? '');
  protected readonly chosen = signal(false);
  protected readonly error = signal('');

  private readonly board = computed(() => this.store.boardById().get(this.data.boardId));
  /** Labels of the board that no other column is linked to (a label links to at most one column). */
  protected readonly linkable = computed(() => {
    const board = this.board();
    if (!board) return [];
    const taken = new Set(this.store.columnsOf(board.id).filter((c) => c.id !== this.data.columnId).map((c) => c.labelId));
    return this.store.labelsFor(board.spaceId).filter((l) => !taken.has(l.id));
  });
  protected readonly freeLabels = this.linkable;

  protected parentOf(l: LabelDto): LabelDto | null {
    return l.parentId ? (this.store.labelById().get(l.parentId) ?? null) : null;
  }

  /** From a label: the column takes the label's name and colour. */
  protected pick(l: LabelDto): void {
    this.name.set(this.store.labelName(l).slice(0, 80));
    this.color.set(this.parentOf(l)?.color ?? l.color);
    this.labelId.set(l.id);
    this.chosen.set(true);
  }

  protected async save(): Promise<void> {
    const name = this.name().trim();
    if (!name) return;
    const wip = this.wip();
    const limit = wip === null || wip === undefined || !(Number(wip) >= 1) ? null : Math.min(999, Math.floor(Number(wip)));
    this.error.set('');
    try {
      if (this.existing) {
        const patch: UpdateColumnInput = {};
        if (name !== this.existing.name) patch.name = name;
        if (this.kind() !== this.existing.kind) patch.kind = this.kind();
        if (this.color() !== this.existing.color) patch.color = this.color();
        if (limit !== this.existing.wipLimit) patch.wipLimit = limit;
        const label = this.labelId() || null;
        if (label !== this.existing.labelId) patch.labelId = label;
        if (Object.keys(patch).length) await this.store.updateColumn(this.existing.id, patch);
      } else {
        await this.store.createColumn(this.data.boardId, { name, kind: this.kind(), ...(this.color() ? { color: this.color() } : {}), ...(limit ? { wipLimit: limit } : {}), ...(this.labelId() ? { labelId: this.labelId() } : {}) });
      }
      this.ref.close(true);
    } catch (e) {
      this.error.set(this.lang.t(errKey(toProblem(e).code)));
    }
  }
}

// ---------------------------------------------------------------- labels

/** The labels of a board's space in a window (the same manager as the Labels page, which it links to for a team or project space). */
@Component({
  selector: 'app-labels-dialog',
  imports: [RouterLink, MatDialogModule, MatButtonModule, MatIconModule, TranslocoPipe, LabelsManager],
  template: `
    <h2 mat-dialog-title>{{ 'label.title' | transloco }}</h2>
    <mat-dialog-content>
      <app-labels-manager [spaceId]="data.spaceId" />
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      @if (pageLink(); as link) {
        <a mat-button [routerLink]="link" mat-dialog-close data-action="open-labels-page"><mat-icon>open_in_new</mat-icon>{{ 'labels.page.manage' | transloco }}</a>
      }
      <button mat-button type="button" mat-dialog-close>{{ 'common.close' | transloco }}</button>
    </mat-dialog-actions>
  `,
})
export class LabelsDialog {
  protected readonly data = inject<{ spaceId: string }>(MAT_DIALOG_DATA);
  private readonly teams = inject(TeamStore);

  /** The Labels page of the team or project the space belongs to (a personal space has none). */
  protected readonly pageLink = computed(() => {
    const place = this.teams.placeOfSpace(this.data.spaceId);
    if (!place?.team) return null;
    const project = place.projects.at(-1);
    return project ? ['/app/t', place.team.id, 'p', project.id, 'labels'] : ['/app/t', place.team.id, 'labels'];
  });
}

// ---------------------------------------------------------------- trash

/** Tasks that were deleted from the board: bring one back, or delete it for good (which gives its storage back). */
@Component({
  selector: 'app-board-trash',
  imports: [MatDialogModule, MatButtonModule, MatIconModule, TranslocoPipe],
  template: `
    <h2 mat-dialog-title>{{ 'board.trash' | transloco }}</h2>
    <mat-dialog-content>
      @if (loading()) {
        <p class="muted">{{ 'common.loading' | transloco }}</p>
      }
      @for (t of items(); track t.id) {
        <div class="row" [attr.data-trash-row]="t.title">
          <span class="grow">{{ t.title }}</span>
          <span class="muted">{{ t.deletedAt ? lang.date(t.deletedAt) : '' }}</span>
          <button mat-button type="button" (click)="restore(t)" data-action="restore-task">{{ 'board.restore' | transloco }}</button>
          <button mat-button type="button" (click)="purge(t)" data-action="purge-task">{{ 'board.deleteForever' | transloco }}</button>
        </div>
      } @empty {
        @if (!loading()) {
          <p class="muted">{{ error() || ('board.trashEmpty' | transloco) }}</p>
        }
      }
    </mat-dialog-content>
    <mat-dialog-actions align="end">
      <button mat-button type="button" mat-dialog-close>{{ 'common.close' | transloco }}</button>
    </mat-dialog-actions>
  `,
  styles: DIALOG_STYLES,
})
export class BoardTrashDialog {
  private readonly data = inject<{ boardId: string }>(MAT_DIALOG_DATA);
  private readonly store = inject(BoardStore);
  private readonly dialogs = inject(Dialogs);
  protected readonly lang = inject(Language);

  protected readonly items = signal<TaskDto[]>([]);
  protected readonly loading = signal(true);
  protected readonly error = signal('');

  constructor() {
    this.store.trash(this.data.boardId).then(
      (rows) => {
        this.items.set(rows);
        this.loading.set(false);
      },
      (e) => {
        this.error.set(this.lang.t(errKey(toProblem(e).code)));
        this.loading.set(false);
      },
    );
  }

  protected async restore(t: TaskDto): Promise<void> {
    await this.store.restoreTask(t.id);
    this.items.update((l) => l.filter((x) => x.id !== t.id));
  }

  protected async purge(t: TaskDto): Promise<void> {
    if (!(await this.dialogs.confirm({ titleKey: 'board.deleteForever', messageKey: 'board.deleteForeverMessage', params: { title: t.title }, confirmKey: 'common.delete', danger: true }))) return;
    try {
      await this.store.purgeTask(t.id);
      this.items.update((l) => l.filter((x) => x.id !== t.id));
    } catch (e) {
      this.error.set(this.lang.t(errKey(toProblem(e).code)));
    }
  }
}
