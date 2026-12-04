import { Component, computed, input } from '@angular/core';
import type { LabelDto } from '@os-planner/shared';
import { chipStyle, valueChipStyle } from './board-util';

/**
 * A label as a chip. A sub-label is drawn in two parts, `sprint` on the parent's colour and `01` on a tint of it, and reads as
 * "sprint: 01" to a screen reader. Pass the parent for a sub-label (the chip cannot look it up itself).
 */
@Component({
  selector: 'app-label-chip',
  template: `
    @if (parent(); as p) {
      <span
        class="lab two"
        role="img"
        [attr.aria-label]="p.name + ': ' + label().name"
        [attr.title]="p.name + ':' + label().name"
        [attr.data-label]="tag() ? p.name + ':' + label().name : null"
      >
        <span class="pn" [style]="parentStyle()" aria-hidden="true">{{ p.name }}</span><span
          class="pv"
          [style]="valueStyle()"
          aria-hidden="true"
          >{{ label().name }}</span
        >
      </span>
    } @else {
      <span
        class="lab"
        [style]="plainStyle()"
        [attr.title]="label().name"
        [attr.data-label]="tag() ? label().name : null"
        >{{ label().name }}</span
      >
    }
  `,
  styles: `
    :host {
      display: inline-block;
    }
    .lab {
      display: inline-block;
      padding: 0 8px;
      border-radius: 10px;
      font-size: 11px;
      line-height: 18px;
      white-space: nowrap;
    }
    .two {
      padding: 0;
      display: inline-flex;
      overflow: hidden;
    }
    .pn,
    .pv {
      padding: 0 6px;
    }
    .pv {
      border-left: 1px solid rgba(0, 0, 0, 0.12);
    }
  `,
})
export class LabelChip {
  readonly label = input.required<LabelDto>();
  /** The parent of a sub-label. */
  readonly parent = input<LabelDto | null | undefined>(null);
  /** Marks the chip with `data-label` (the task panel does; the many chips on cards do not). */
  readonly tag = input(false);
  protected readonly plainStyle = computed(() => chipStyle(this.label().color));
  protected readonly parentStyle = computed(() => chipStyle(this.parent()?.color));
  protected readonly valueStyle = computed(() =>
    valueChipStyle(this.parent()?.color ?? this.label().color),
  );
}
