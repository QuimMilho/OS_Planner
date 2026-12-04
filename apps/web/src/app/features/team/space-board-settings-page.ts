import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { TranslocoPipe } from '@jsverse/transloco';
import { Permission } from '@os-planner/shared/lite';
import type { ColumnKind, LabelDto, SpaceStatusDto } from '@os-planner/shared';
import { toProblem } from '../../core/auth-store';
import { Language } from '../../core/i18n';
import { Notify } from '../../core/notify';
import { Online } from '../../core/online';
import { BoardStore } from '../../data/board-store';
import { TeamStore } from '../../data/team-store';
import { Dialogs } from '../../shared/dialogs';
import { errKey } from '../boards/board-util';
import { ColorField } from '../boards/color-field';
import { LabelChip } from '../boards/label-chip';
import { LabelsManager } from '../boards/labels-manager';
import { NotFoundPage } from '../shell/not-found';

const KINDS: readonly ColumnKind[] = ['todo', 'doing', 'done', 'custom'];

/**
 * Board settings of a team or project: the **Labels** tab (the labels of the space, any colour, and the ones it inherits, read-only) and
 * the **Statuses** tab (phase 26): its default statuses. A new board of the space starts with these columns (the
 * nearest set going up: this space, its parent projects, the team), and "Apply to existing boards" adds the missing ones to the
 * boards that are already there. Statuses are templates: a board never follows them afterwards.
 */
@Component({
  selector: 'app-space-board-settings-page',
  imports: [FormsModule, RouterLink, MatButtonModule, MatIconModule, TranslocoPipe, NotFoundPage, ColorField, LabelChip, LabelsManager],
  template: `
    @if (space(); as sp) {
      <div class="page" data-space-board-settings>
        <nav class="crumbs" [attr.aria-label]="'labels.page.breadcrumb' | transloco" data-crumbs>
          @for (c of crumbs(); track c.link.join('/'); let last = $last) {
            <a [routerLink]="c.link">{{ c.name }}</a>@if (!last) {<span aria-hidden="true"> / </span>}
          }
        </nav>
        <h1 data-space-name>{{ title() }}</h1>

        <div class="tabs" role="tablist" [attr.aria-label]="'status.pageTitle' | transloco">
          <button type="button" role="tab" id="tab-labels" [attr.aria-selected]="tab() === 'labels'" [class.on]="tab() === 'labels'" (click)="go('labels')" data-tab="labels">{{ 'labels.page.tab' | transloco }}</button>
          <button type="button" role="tab" id="tab-statuses" [attr.aria-selected]="tab() === 'statuses'" [class.on]="tab() === 'statuses'" (click)="go('statuses')" data-tab="statuses">{{ 'status.tab' | transloco }}</button>
        </div>

        @if (tab() === 'labels') {
          <section role="tabpanel" aria-labelledby="tab-labels" data-labels-tab>
            <app-labels-manager [spaceId]="sp.id" [inherited]="false" />
            <h2 class="inh">{{ 'labels.page.inherited' | transloco }}</h2>
            @for (g of inheritedGroups(); track g.spaceId) {
              <div class="origin" [attr.data-inherited-from]="g.name">
                <h3>{{ 'labels.page.inheritedFrom' | transloco: { name: g.name } }} @if (g.link) {<a [routerLink]="g.link" data-action="open-origin"><mat-icon>open_in_new</mat-icon><span class="sr-only">{{ g.name }}</span></a>}</h3>
                <div class="chips">
                  @for (l of g.labels; track l.id) {
                    <span class="item" [attr.data-inherited-label]="store.labelName(l)"><app-label-chip [label]="l" [parent]="parentOf(l)" /></span>
                  }
                </div>
              </div>
            } @empty {
              <p class="muted" data-no-inherited>{{ 'labels.page.noInherited' | transloco }}</p>
            }
          </section>
        } @else {
        <section role="tabpanel" aria-labelledby="tab-statuses" data-statuses-tab>
        <p class="muted" data-status-hint>{{ 'status.hint' | transloco }}</p>
        @if (!own().length && inherited(); as from) {
          <p class="notice" data-status-inherited>{{ 'status.inherited' | transloco: { from: from } }}</p>
        }

        <ul class="list" data-status-list>
          @for (s of own(); track s.id; let i = $index) {
            <li [attr.data-status]="s.name">
              <div class="row">
                <button type="button" class="icon" [disabled]="!manage() || i === 0" (click)="move(s, i, -1)" [attr.aria-label]="'column.moveUp' | transloco"><mat-icon>arrow_upward</mat-icon></button>
                <button type="button" class="icon" [disabled]="!manage() || i === own().length - 1" (click)="move(s, i, 1)" [attr.aria-label]="'column.moveDown' | transloco"><mat-icon>arrow_downward</mat-icon></button>
                <input type="text" class="grow" [ngModel]="s.name" [disabled]="!manage()" (change)="rename(s, $any($event.target).value)" maxlength="80" [attr.aria-label]="'column.name' | transloco" data-status-name />
                <select [ngModel]="s.kind" [disabled]="!manage()" (change)="patch(s, { kind: $any($event.target).value })" [attr.aria-label]="'column.kindLabel' | transloco">
                  @for (k of kinds; track k) {
                    <option [value]="k">{{ 'column.kind.' + k | transloco }}</option>
                  }
                </select>
                <input type="number" min="1" max="999" [ngModel]="s.wipLimit" [disabled]="!manage()" (change)="limit(s, $any($event.target).value)" [placeholder]="'column.noLimit' | transloco" [attr.aria-label]="'column.wipLimit' | transloco" />
                <select [ngModel]="s.labelId ?? ''" [disabled]="!manage()" (change)="patch(s, { labelId: $any($event.target).value || null })" [attr.aria-label]="'board.col.link' | transloco" data-status-label>
                  <option value="">{{ 'board.col.noLabel' | transloco }}</option>
                  @for (l of labels(); track l.id) {
                    <option [value]="l.id">{{ store.labelName(l) }}</option>
                  }
                </select>
                @if (manage()) {
                  <button type="button" class="icon" (click)="remove(s)" [attr.aria-label]="'common.delete' | transloco" data-action="delete-status"><mat-icon>delete</mat-icon></button>
                }
              </div>
              @if (manage()) {
                <app-color-field [value]="s.color" (valueChange)="patch(s, { color: $event })" [allowNone]="true" [label]="'board.col.colour' | transloco" />
              }
            </li>
          } @empty {
            <li class="muted" data-status-empty>{{ 'status.none' | transloco }}</li>
          }
        </ul>

        @if (manage()) {
          <div class="row add">
            <input type="text" class="grow" [(ngModel)]="newName" [placeholder]="'column.newPlaceholder' | transloco" maxlength="80" (keydown.enter)="add()" data-new-status-name />
            <select [(ngModel)]="newKind" [attr.aria-label]="'column.kindLabel' | transloco">
              @for (k of kinds; track k) {
                <option [value]="k">{{ 'column.kind.' + k | transloco }}</option>
              }
            </select>
            <button mat-stroked-button type="button" (click)="add()" data-action="add-status"><mat-icon>add</mat-icon>{{ 'status.add' | transloco }}</button>
          </div>
          @if (error()) {
            <p class="err" role="alert">{{ error() }}</p>
          }
          <section class="block">
            <h2>{{ 'status.applyTitle' | transloco }}</h2>
            <p class="muted">{{ 'status.applyHint' | transloco }}</p>
            <button mat-flat-button type="button" [disabled]="!own().length || busy()" (click)="apply()" data-action="apply-statuses">{{ 'status.apply' | transloco }}</button>
          </section>
        } @else {
          <p class="notice" data-no-access>{{ 'status.noAccess' | transloco }}</p>
        }
        </section>
        }
      </div>
    } @else if (missing()) {
      <app-not-found />
    } @else {
      <p class="muted loading">{{ 'common.loading' | transloco }}</p>
    }
  `,
  styles: `
    .page { max-width: 880px; margin: 0 auto; padding: 24px 20px 64px; }
    .crumbs { font-size: 14px; color: var(--text-dim); }
    .crumbs a { color: var(--text-dim); text-decoration: none; }
    .crumbs a:hover, .crumbs a:focus-visible { text-decoration: underline; }
    .inh { margin-top: 28px; }
    .origin h3 { font-size: 14px; margin: 12px 0 6px; display: flex; align-items: center; gap: 4px; }
    .origin h3 a { color: var(--text-dim); display: inline-grid; }
    .origin h3 mat-icon { font-size: 16px; width: 16px; height: 16px; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
    h1 { margin: 8px 0 16px; font-size: 26px; overflow-wrap: anywhere; }
    h2 { font-size: 16px; margin: 0 0 4px; }
    .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--border); margin-bottom: 16px; }
    .tabs button { border: 0; border-bottom: 2px solid transparent; background: none; color: var(--text-dim); padding: 8px 12px; font: inherit; cursor: pointer; }
    .tabs button.on, .tabs button[aria-selected='true'] { color: var(--text); border-bottom-color: var(--accent); font-weight: 600; }
    .muted, .loading { color: var(--text-dim); }
    .loading { padding: 48px 20px; text-align: center; }
    .notice { padding: 8px 12px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface-3); }
    .list { list-style: none; padding: 0; margin: 12px 0; display: flex; flex-direction: column; gap: 10px; }
    .list li { border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; }
    .list li.muted { border-style: dashed; }
    .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .row input[type='text'], .row input[type='number'], .row select { font: inherit; color: inherit; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 6px 8px; }
    .row input[type='number'] { width: 70px; }
    .grow { flex: 1; min-width: 140px; }
    button.icon { background: none; border: 0; color: var(--text-dim); cursor: pointer; padding: 4px; border-radius: 6px; display: grid; place-items: center; }
    button.icon:hover:not(:disabled) { background: var(--surface-3); }
    .block { margin-top: 28px; }
    .err { color: var(--mat-sys-error); }
  `,
})
export class SpaceBoardSettingsPage {
  readonly teamId = input.required<string>();
  readonly projectId = input<string>();
  /** The tab: `labels` (default) or `statuses`, from `?show=`. */
  readonly show = input<string>();

  protected readonly store = inject(BoardStore);
  private readonly teams = inject(TeamStore);
  private readonly dialogs = inject(Dialogs);
  private readonly notify = inject(Notify);
  private readonly lang = inject(Language);
  private readonly online = inject(Online);
  private readonly router = inject(Router);

  protected readonly kinds = KINDS;
  protected newName = '';
  protected newKind: ColumnKind = 'custom';
  protected readonly error = signal('');
  protected readonly busy = signal(false);
  protected readonly missing = signal(false);

  private readonly team = computed(() => this.teams.teamById().get(this.teamId()) ?? null);
  private readonly project = computed(() => {
    const id = this.projectId();
    const p = id ? this.teams.projectById().get(id) : undefined;
    return p && p.teamId === this.teamId() ? p : null;
  });
  /** The space whose statuses these are: the project's, or the team's. */
  private readonly spaceOf = computed(() => {
    if (this.projectId()) return this.project() ? { id: this.project()!.spaceId } : null;
    return this.team() ? { id: this.team()!.spaceId } : null;
  });
  /** The space of this page, once it is known and the person may look at it. */
  protected readonly space = computed(() => (this.spaceOf() && this.store.canIn(this.spaceOf()!.id, Permission.VIEW_BOARDS) ? this.spaceOf() : null));
  protected readonly title = computed(() => this.project()?.name ?? this.team()?.name ?? '');
  protected readonly tab = computed<'labels' | 'statuses'>(() => (this.show() === 'statuses' ? 'statuses' : 'labels'));
  /** Team, then each project down to this one: the way back up. */
  protected readonly crumbs = computed(() => {
    const team = this.team();
    if (!team) return [];
    const out: { name: string; link: string[] }[] = [{ name: team.name, link: ['/app/t', team.id] }];
    const id = this.projectId();
    if (id && this.project()) for (const p of this.teams.chainOf(id)) out.push({ name: p.name, link: ['/app/t', team.id, 'p', p.id] });
    return out;
  });
  protected readonly manage = computed(() => !!this.space() && this.store.canIn(this.space()!.id, Permission.MANAGE_BOARDS));
  /** Anyone who can see the boards of the space may open the page; everybody else gets "not found". */
  protected readonly allowed = computed(() => !!this.space() && this.store.canIn(this.space()!.id, Permission.VIEW_BOARDS));

  /** The labels the space inherits from the spaces above it, grouped by where they come from (nearest first). */
  protected readonly inheritedGroups = computed(() => {
    const sp = this.space();
    if (!sp) return [];
    const groups = new Map<string, { spaceId: string; name: string; link: string[] | null; labels: LabelDto[] }>();
    for (const l of this.store.labelsFor(sp.id)) {
      if (l.spaceId === sp.id) continue;
      let g = groups.get(l.spaceId);
      if (!g) {
        const team = this.teams.teamBySpace().get(l.spaceId);
        const project = this.teams.projectBySpace().get(l.spaceId);
        const name = team?.name ?? project?.name ?? '…';
        const link = team ? ['/app/t', team.id, 'labels'] : project ? ['/app/t', project.teamId, 'p', project.id, 'labels'] : null;
        groups.set(l.spaceId, (g = { spaceId: l.spaceId, name, link, labels: [] }));
      }
      g.labels.push(l);
    }
    return [...groups.values()];
  });
  protected parentOf(l: LabelDto): LabelDto | null {
    return l.parentId ? (this.store.labelById().get(l.parentId) ?? null) : null;
  }
  protected go(tab: 'labels' | 'statuses'): void {
    void this.router.navigate([], { queryParams: { show: tab === 'labels' ? null : tab }, queryParamsHandling: 'merge', replaceUrl: true });
  }
  protected readonly own = computed(() => (this.space() ? this.store.statusesOf(this.space()!.id) : []));
  protected readonly labels = computed<LabelDto[]>(() => (this.space() ? this.store.labelsFor(this.space()!.id) : []));

  /** The name of the nearest space above that has statuses (shown while this one has none), or null when there is no set at all. */
  protected readonly inherited = computed(() => {
    const sp = this.space();
    if (!sp) return null;
    const place = this.teams.placeOfSpace(sp.id);
    if (!place?.team) return null;
    // nearest first: the parent projects, then the team (a team has nothing above it)
    const above = [...place.projects.map((p) => ({ spaceId: p.spaceId, name: p.name })).reverse(), { spaceId: place.team.spaceId, name: place.team.name }].filter((s) => s.spaceId !== sp.id);
    return above.find((s) => this.store.statusesOf(s.spaceId).length)?.name ?? null;
  });

  constructor() {
    effect(() => {
      const sp = this.space();
      if (sp) untracked(() => this.online.isOnline() && void this.store.loadStatuses(sp.id).catch(() => undefined));
    });
    effect(() => {
      // the team may simply not be here yet: say "not found" only once the list of teams is known
      const known = this.teams.teams() !== null;
      if (known && !this.space()) untracked(() => setTimeout(() => !this.space() && this.missing.set(true), 600));
    });
  }

  private async run(fn: () => Promise<unknown>): Promise<void> {
    this.error.set('');
    try {
      await fn();
    } catch (e) {
      this.error.set(this.lang.t(errKey(toProblem(e).code)));
    }
  }

  protected async add(): Promise<void> {
    const name = this.newName.trim();
    const sp = this.space();
    if (!name || !sp) return;
    await this.run(() => this.store.createStatus(sp.id, { name, kind: this.newKind }));
    if (!this.error()) this.newName = '';
  }
  protected rename(s: SpaceStatusDto, name: string): Promise<void> {
    return name.trim() && name.trim() !== s.name ? this.run(() => this.store.updateStatus(s.id, { name: name.trim() })) : Promise.resolve();
  }
  protected patch(s: SpaceStatusDto, change: { kind?: ColumnKind; color?: string | null; labelId?: string | null }): Promise<void> {
    return this.run(() => this.store.updateStatus(s.id, change));
  }
  protected limit(s: SpaceStatusDto, value: string): Promise<void> {
    const n = Number(value);
    return this.run(() => this.store.updateStatus(s.id, { wipLimit: value.trim() === '' || !(n >= 1) ? null : Math.min(999, Math.floor(n)) }));
  }
  protected async move(s: SpaceStatusDto, index: number, by: -1 | 1): Promise<void> {
    const sp = this.space();
    if (!sp) return;
    const ids = this.own().map((x) => x.id);
    const to = index + by;
    if (to < 0 || to >= ids.length) return;
    [ids[index], ids[to]] = [ids[to]!, ids[index]!];
    await this.run(() => this.store.orderStatuses(sp.id, ids));
  }
  protected async remove(s: SpaceStatusDto): Promise<void> {
    if (!(await this.dialogs.confirm({ titleKey: 'status.deleteTitle', messageKey: 'status.deleteMessage', params: { name: s.name }, confirmKey: 'common.delete', danger: true }))) return;
    await this.run(() => this.store.deleteStatus(s.id));
  }

  /** Dry run first: the dialog says what the run will do. */
  protected async apply(): Promise<void> {
    const sp = this.space();
    if (!sp) return;
    this.busy.set(true);
    await this.run(async () => {
      const plan = await this.store.applyStatuses(sp.id, true);
      if (!plan.columnsAdded) {
        if (plan.skipped) this.notify.info('status.applySkippedOnly', { skipped: plan.skipped });
        else this.notify.info('status.applyNothing');
        return;
      }
      if (!(await this.dialogs.confirm({ titleKey: 'status.applyConfirmTitle', messageKey: 'status.applyConfirm', params: { ...plan }, confirmKey: 'status.apply' }))) return;
      const done = await this.store.applyStatuses(sp.id, false);
      this.notify.info('status.applyDone', { ...done });
    });
    this.busy.set(false);
  }
}
