import { Component, computed, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { TranslocoPipe } from '@jsverse/transloco';
import { Permission } from '@os-planner/shared/lite';
import type { LabelDto } from '@os-planner/shared';
import { LABEL_COLORS, splitLabelName } from '@os-planner/shared/boards';
import { toProblem } from '../../core/auth-store';
import { Language } from '../../core/i18n';
import { Notify } from '../../core/notify';
import { BoardStore } from '../../data/board-store';
import { Dialogs } from '../../shared/dialogs';
import { errKey } from './board-util';
import { ColorField } from './color-field';
import { DIALOG_STYLES } from './dialog-styles';
import { LabelChip } from './label-chip';

/**
 * The labels of one space as a tree: a parent with its sub-labels (`sprint`, `sprint:01`). Whoever has *Manage labels* in the space
 * renames, recolours (any colour), describes, nests and deletes them; everybody else sees the same list read-only. Typing `sprint:01`
 * as a name offers to make `01` under `sprint`. Used by the labels window of a board and by the Labels page of a team or project.
 * `inherited` also lists the labels the space inherits (the page shows those in a section of their own).
 */
@Component({
  selector: 'app-labels-manager',
  imports: [FormsModule, MatButtonModule, MatIconModule, TranslocoPipe, LabelChip, ColorField],
  template: `
    @if (!canManage()) {
      <p class="muted" data-labels-readonly>{{ 'labels.page.readOnly' | transloco }}</p>
    }
    @if (canManage() && groupable() > 0) {
      <div class="banner" data-group-banner>
        <mat-icon aria-hidden="true">account_tree</mat-icon>
        <span class="grow">{{ 'label.group.banner' | transloco: { n: groupable() } }}</span>
        <button mat-stroked-button type="button" (click)="group()" data-action="group-labels">{{ 'label.group.run' | transloco }}</button>
      </div>
    }
    <div class="row">
      <input type="search" class="grow" [ngModel]="query()" (ngModelChange)="query.set($event)" [placeholder]="'labels.page.search' | transloco" [attr.aria-label]="'labels.page.search' | transloco" data-labels-search />
    </div>
    @for (l of visible(); track l.id) {
      <div class="row" [class.child]="!!l.parentId" [attr.data-label-row]="store.labelName(l)">
        <app-label-chip [label]="l" [parent]="parentOf(l)" />
        <span class="muted usage" [attr.data-usage]="usage().get(l.id) ?? 0" [attr.title]="'labels.page.usageTitle' | transloco">{{ 'labels.page.usage' | transloco: { n: usage().get(l.id) ?? 0 } }}</span>
        @if (l.spaceId !== spaceId()) {
          <span class="muted">{{ 'label.inherited' | transloco }}</span>
        } @else if (canManage()) {
          <input type="text" class="grow" [ngModel]="l.name" (change)="rename(l.id, $any($event.target).value)" maxlength="40" [attr.aria-label]="'label.name' | transloco" />
          <input type="text" class="grow desc" [ngModel]="l.description" (change)="describe(l.id, $any($event.target).value)" maxlength="200" [placeholder]="'label.description' | transloco" [attr.aria-label]="'label.description' | transloco" data-label-description />
          @if (!l.parentId) {
            <button type="button" class="icon" [class.on]="colorOf() === l.id" (click)="colorOf.set(colorOf() === l.id ? null : l.id)" [attr.aria-expanded]="colorOf() === l.id" [attr.aria-label]="'label.colour' | transloco" [attr.title]="'label.colour' | transloco" data-action="label-colour"><mat-icon>palette</mat-icon></button>
            @if (!personal()) {
              <label class="muted"><input type="checkbox" [ngModel]="l.inheritable" (change)="inherit(l.id, $any($event.target).checked)" /> {{ 'label.inheritable' | transloco }}</label>
            }
            <button type="button" class="icon" (click)="startSub(l.id)" [attr.aria-label]="'label.sub.add' | transloco" [attr.title]="'label.sub.add' | transloco" data-action="add-sub-label"><mat-icon>subdirectory_arrow_right</mat-icon></button>
          }
          <button type="button" class="icon" (click)="remove(l)" [attr.aria-label]="'common.delete' | transloco" data-action="delete-label"><mat-icon>delete</mat-icon></button>
        } @else if (l.description) {
          <span class="muted grow">{{ l.description }}</span>
        }
      </div>
      @if (colorOf() === l.id && canManage()) {
        <div class="row child" data-label-colour-row>
          <app-color-field [value]="l.color" (valueChange)="recolor(l.id, $event)" [preview]="l.name" [label]="'label.colour' | transloco" />
        </div>
      }
      @if (subOf() === l.id) {
        <div class="row child" data-sub-row>
          <input type="text" class="grow" [(ngModel)]="subValue" [placeholder]="'label.sub.valuePlaceholder' | transloco" maxlength="40" (keydown.enter)="addSub(l)" [attr.aria-label]="'label.sub.value' | transloco" data-new-sub-name />
          <button mat-stroked-button type="button" (click)="addSub(l)" data-action="confirm-sub-label"><mat-icon>add</mat-icon>{{ 'label.add' | transloco }}</button>
        </div>
      }
    } @empty {
      <p class="muted" data-labels-empty>{{ (query().trim() ? 'labels.page.noMatch' : 'label.none') | transloco }}</p>
    }
    @if (canManage()) {
      <h3>{{ 'label.new' | transloco }}</h3>
      <div class="row">
        <input type="text" class="grow" [(ngModel)]="name" [placeholder]="'label.name' | transloco" maxlength="81" (keydown.enter)="create()" data-new-label-name />
        @if (!personal()) {
          <label class="muted"><input type="checkbox" [(ngModel)]="inheritable" /> {{ 'label.inheritable' | transloco }}</label>
        }
        <button mat-stroked-button type="button" (click)="create()" data-action="add-label"><mat-icon>add</mat-icon>{{ 'label.add' | transloco }}</button>
      </div>
      <div class="row">
        <app-color-field [(value)]="color" [preview]="previewName()" [label]="'label.colour' | transloco" data-new-label-colour />
      </div>
      @if (offer(); as o) {
        <p class="muted" data-sub-offer>
          @if (o.parent) {
            {{ 'label.sub.create' | transloco: { parent: o.parentName, value: o.value } }}
          } @else {
            {{ 'label.sub.createNew' | transloco: { parent: o.parentName, value: o.value } }}
          }
        </p>
      }
    }
    @if (error()) {
      <p class="err" role="alert">{{ error() }}</p>
    }
  `,
  styles:
    DIALOG_STYLES +
    `
    :host { display: block; }
    .child { margin-left: 28px; }
    .banner { display: flex; align-items: center; gap: 8px; padding: 8px 10px; margin-bottom: 8px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface-3); }
    .usage { min-width: 64px; }
    .desc { min-width: 160px; }
    button.icon.on { background: var(--surface-3); color: var(--text); }
    input[type='search'] { font: inherit; color: inherit; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 6px 8px; }
  `,
})
export class LabelsManager {
  readonly spaceId = input.required<string>();
  /** Also list the labels this space inherits (read-only rows). */
  readonly inherited = input(true);

  protected readonly store = inject(BoardStore);
  private readonly dialogs = inject(Dialogs);
  private readonly lang = inject(Language);
  private readonly notify = inject(Notify);

  protected readonly name = signal('');
  protected readonly color = signal<string | null>(LABEL_COLORS[5]);
  protected inheritable = true;
  protected subValue = '';
  protected readonly subOf = signal<string | null>(null);
  protected readonly colorOf = signal<string | null>(null);
  protected readonly query = signal('');
  protected readonly error = signal('');

  /** The labels of the space (and, when asked, the inherited ones). */
  protected readonly labels = computed(() => this.store.labelsFor(this.spaceId()));
  protected readonly canManage = computed(() => this.store.canIn(this.spaceId(), Permission.MANAGE_LABELS));
  protected readonly personal = computed(() => this.store.isPersonalSpace(this.spaceId()));
  protected readonly previewName = computed(() => {
    const split = splitLabelName(this.name());
    return (split ? split.value : this.name()).trim();
  });

  /** The rows shown: the search narrows the tree, keeping a parent whose child matches and the children of a parent that matches. */
  protected readonly visible = computed(() => {
    const all = this.labels().filter((l) => this.inherited() || l.spaceId === this.spaceId());
    const q = this.query().trim().toLowerCase();
    if (!q) return all;
    const hit = (l: LabelDto) => this.store.labelName(l).toLowerCase().includes(q) || l.description.toLowerCase().includes(q);
    const keep = new Set<string>();
    for (const l of all) {
      if (!hit(l)) continue;
      keep.add(l.id);
      if (l.parentId) keep.add(l.parentId);
      else for (const c of all) if (c.parentId === l.id) keep.add(c.id);
    }
    return all.filter((l) => keep.has(l.id));
  });

  /** How many tasks on this device carry each label (a parent's own tasks only, not its children's). */
  protected readonly usage = computed(() => {
    const out = new Map<string, number>();
    for (const t of this.store.tasks()) {
      if (t.deletedAt) continue;
      for (const id of t.labelIds) out.set(id, (out.get(id) ?? 0) + 1);
    }
    return out;
  });

  /** Labels of this space named `parent:value` from before sub-labels existed (the group tool turns them into children). */
  protected readonly groupable = computed(() => {
    const all = this.labels();
    const parents = new Set(all.filter((l) => l.parentId).map((l) => l.parentId!));
    return all.filter((l) => l.spaceId === this.spaceId() && !l.parentId && !parents.has(l.id) && !!splitLabelName(l.name)).length;
  });

  /** What typing `sprint:01` in the new-label field will do: make `01` under the label `sprint` of this space (making that first when it is missing). */
  protected readonly offer = computed(() => {
    const split = splitLabelName(this.name());
    if (!split) return null;
    const parent = this.parentNamed(split.parent);
    return { parent, parentName: parent?.name ?? split.parent, value: split.value };
  });

  protected parentOf(l: LabelDto): LabelDto | null {
    return l.parentId ? (this.store.labelById().get(l.parentId) ?? null) : null;
  }

  private parentNamed(name: string): LabelDto | null {
    const key = name.trim().toLowerCase();
    return this.labels().find((l) => l.spaceId === this.spaceId() && !l.parentId && l.name.trim().toLowerCase() === key && !splitLabelName(l.name)) ?? null;
  }

  private async run(fn: () => Promise<unknown>): Promise<void> {
    this.error.set('');
    try {
      await fn();
    } catch (e) {
      this.error.set(this.lang.t(errKey(toProblem(e).code)));
    }
  }

  protected async create(): Promise<void> {
    const name = this.name().trim();
    if (!name) return;
    const color = this.color() ?? LABEL_COLORS[5];
    const split = splitLabelName(name);
    if (split) {
      await this.run(async () => {
        const parent = this.parentNamed(split.parent) ?? (await this.store.createLabel(this.spaceId(), { name: split.parent, color, inheritable: this.inheritable }));
        await this.store.createLabel(this.spaceId(), { name: split.value, color: parent.color, parentId: parent.id });
      });
    } else await this.run(() => this.store.createLabel(this.spaceId(), { name, color, inheritable: this.inheritable }));
    if (!this.error()) this.name.set('');
  }
  protected startSub(id: string): void {
    this.subOf.set(this.subOf() === id ? null : id);
    this.subValue = '';
  }
  protected async addSub(parent: LabelDto): Promise<void> {
    const value = this.subValue.trim();
    if (!value) return;
    await this.run(() => this.store.createLabel(this.spaceId(), { name: value, color: parent.color, parentId: parent.id }));
    if (!this.error()) {
      this.subValue = '';
      this.subOf.set(null);
    }
  }
  protected rename(id: string, name: string): Promise<void> {
    return name.trim() ? this.run(() => this.store.updateLabel(id, { name: name.trim() })) : Promise.resolve();
  }
  protected describe(id: string, description: string): Promise<void> {
    return this.run(() => this.store.updateLabel(id, { description: description.trim() }));
  }
  protected recolor(id: string, color: string | null): Promise<void> {
    return color ? this.run(() => this.store.updateLabel(id, { color })) : Promise.resolve();
  }
  protected inherit(id: string, inheritable: boolean): Promise<void> {
    return this.run(() => this.store.updateLabel(id, { inheritable }));
  }
  protected async remove(l: LabelDto): Promise<void> {
    const kids = this.labels().filter((x) => x.parentId === l.id);
    let confirmed: boolean;
    if (kids.length) {
      // a parent takes its sub-labels with it: say how much is touched before it goes
      const gone = new Set([l.id, ...kids.map((k) => k.id)]);
      const tasks = this.store.tasks().filter((t) => !t.deletedAt && t.labelIds.some((id) => gone.has(id))).length;
      confirmed = await this.dialogs.confirm({ titleKey: 'label.deleteTitle', messageKey: 'label.deleteParentMessage', params: { name: l.name, children: kids.length, tasks }, confirmKey: 'common.delete', danger: true });
    } else confirmed = await this.dialogs.confirm({ titleKey: 'label.deleteTitle', messageKey: 'label.deleteMessage', params: { name: this.store.labelName(l) }, confirmKey: 'common.delete', danger: true });
    if (!confirmed) return;
    await this.run(() => this.store.deleteLabel(l.id));
  }

  /** Dry run first: the dialog says exactly what the run will do. */
  protected async group(): Promise<void> {
    await this.run(async () => {
      const plan = await this.store.groupLabels(this.spaceId(), true);
      if (!plan.children) return;
      if (!(await this.dialogs.confirm({ titleKey: 'label.group.confirmTitle', messageKey: 'label.group.confirm', params: { ...plan }, confirmKey: 'label.group.run' }))) return;
      const done = await this.store.groupLabels(this.spaceId(), false);
      this.notify.info('label.group.done', { ...done });
    });
  }
}
