import { Component, computed, inject } from '@angular/core';
import { MAT_DIALOG_DATA, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { TranslocoPipe } from '@jsverse/transloco';
import { Permission } from '@os-planner/shared/lite';
import { AccessStore } from '../../data/access-store';
import { TreeStore, type CategoryNode, type NotebookNode } from '../../data/tree-store';

export interface MoveData {
  kind: 'page' | 'category';
  id: string;
}
export interface MoveTarget {
  categoryId: string | null;
  notebookId: string;
}

interface Option {
  categoryId: string | null;
  notebookId: string;
  label: string;
  depth: number;
  /** A category cannot be moved into itself or its own subcategories; a page not where it already is. */
  disabled: boolean;
  /** A notebook that is only a heading (a page needs a folder), as opposed to the "top level" row of a folder's move. */
  heading: boolean;
  /** Translation key of the reason why the option is disabled, or of what the row means. */
  hint: string | null;
}

/**
 * Where a folder or page can go: always inside its own space (a page and its files never change space), so a team notebook
 * lists the team's folders and a notebook shared with the person lists only itself. A folder stays in its notebook (it can
 * go to the notebook's top level); a page may also go to another notebook of the space where the person may edit pages.
 */
@Component({
  selector: 'app-move-dialog',
  imports: [MatDialogModule, MatButtonModule, MatIconModule, TranslocoPipe],
  template: `
    <h2 mat-dialog-title>{{ 'tree.moveTo' | transloco }}</h2>
    <mat-dialog-content>
      <div class="list" role="listbox">
        @for (o of options(); track o.categoryId ?? o.notebookId) {
          @if (o.heading) {
            <div class="nb"><mat-icon>book</mat-icon>{{ o.label }}</div>
          } @else {
            <button
              type="button"
              role="option"
              class="opt"
              [class.top]="o.categoryId === null"
              [style.padding-left.px]="16 + o.depth * 16"
              [disabled]="o.disabled"
              [attr.title]="o.hint && o.disabled ? (o.hint | transloco) : null"
              [attr.data-notebook]="o.categoryId === null ? o.notebookId : null"
              (click)="ref.close({ categoryId: o.categoryId, notebookId: o.notebookId })"
            >
              <mat-icon>{{ o.categoryId === null ? 'book' : 'folder' }}</mat-icon>
              <span class="name">{{ o.label }}</span>
              @if (o.categoryId === null && o.hint) {
                <span class="dim">{{ o.hint | transloco }}</span>
              }
            </button>
          }
        }
        @if (!hasChoice()) {
          <p class="empty" role="status">{{ 'tree.moveNothing' | transloco }}</p>
        }
      </div>
    </mat-dialog-content>
    <mat-dialog-actions align="end"><button mat-button type="button" mat-dialog-close>{{ 'common.cancel' | transloco }}</button></mat-dialog-actions>
  `,
  styles: `
    .list { min-width: 300px; max-height: 50vh; overflow: auto; }
    .nb { display: flex; gap: 8px; align-items: center; font-weight: 600; padding: 10px 8px 4px; color: var(--text-dim); font-size: 13px; }
    .opt { display: flex; gap: 8px; align-items: center; width: 100%; border: 0; background: none; color: var(--text); padding: 8px 16px; border-radius: 8px; cursor: pointer; text-align: left; font: inherit; }
    .opt.top { font-weight: 600; }
    .opt .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dim { color: var(--text-dim); font-size: 12px; font-weight: 400; }
    .empty { color: var(--text-dim); padding: 12px 8px; margin: 0; }
    .opt:hover:not(:disabled) { background: var(--surface-3); } .opt:disabled { opacity: 0.4; cursor: not-allowed; } mat-icon { font-size: 20px; width: 20px; height: 20px; }
  `,
})
export class MoveDialog {
  readonly data = inject<MoveData>(MAT_DIALOG_DATA);
  readonly ref = inject<MatDialogRef<MoveDialog, MoveTarget>>(MatDialogRef);
  private readonly store = inject(TreeStore);
  private readonly access = inject(AccessStore);

  /** The notebooks the item may go to: those of its own space, or just its own notebook when somebody shared it. */
  private readonly candidates = computed<NotebookNode[]>(() => {
    const own = this.data.kind === 'category' ? this.store.categoryById().get(this.data.id) : this.store.pageById().get(this.data.id);
    const notebook = own && this.store.notebookById().get(own.notebookId);
    if (!own || !notebook) return [];
    if (this.store.sharedRows().some((s) => s.notebookId === notebook.id)) return this.store.sharedTree().filter((nb) => nb.notebook.id === notebook.id);
    const inSpace = this.store.treeOfSpace(notebook.spaceId ?? this.store.personalSpaceId());
    // A folder cannot leave its notebook (the server keeps the tree of a notebook whole).
    return this.data.kind === 'category' ? inSpace.filter((nb) => nb.notebook.id === notebook.id) : inSpace;
  });

  readonly options = computed<Option[]>(() => {
    const out: Option[] = [];
    const moving = this.data.kind === 'category' ? this.store.categoryById().get(this.data.id) : undefined;
    const page = this.data.kind === 'page' ? this.store.pageById().get(this.data.id) : undefined;

    for (const nb of this.candidates()) {
      const notebookId = nb.notebook.id;
      const canWrite = this.access.can(notebookId, Permission.EDIT_PAGES);
      const noAccess = this.data.kind === 'page' && notebookId !== page?.notebookId && !canWrite;
      if (this.data.kind === 'category') {
        // The notebook row is a real target: "top level of this notebook" (a no-op when the folder is already there).
        out.push({ categoryId: null, notebookId, label: nb.notebook.name, depth: 0, disabled: !moving || moving.parentId === null, heading: false, hint: 'tree.moveTopLevel' });
      } else {
        out.push({ categoryId: null, notebookId, label: nb.notebook.name, depth: 0, disabled: true, heading: true, hint: null });
      }
      const add = (nodes: CategoryNode[], depth: number, blocked: boolean) => {
        for (const n of nodes) {
          const isSelf = moving?.id === n.category.id;
          const isParent = moving ? moving.parentId === n.category.id : page?.categoryId === n.category.id;
          out.push({
            categoryId: n.category.id,
            notebookId,
            label: n.category.name,
            depth,
            disabled: blocked || isSelf || isParent || noAccess,
            heading: false,
            hint: noAccess ? 'tree.moveNoAccess' : null,
          });
          add(n.children, depth + 1, blocked || isSelf);
        }
      };
      add(nb.roots, 0, false);
    }
    return out;
  });

  /** False when every row is greyed out or there are none: the dialog then says so instead of showing nothing useful. */
  readonly hasChoice = computed(() => this.options().some((o) => !o.heading && !o.disabled));
}
