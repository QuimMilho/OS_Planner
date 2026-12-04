import { Component, computed, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import { TranslocoPipe } from '@jsverse/transloco';
import { AppUpdates } from '../../core/app-updates';
import { Platform, type CloseAction } from '../../core/platform';

/**
 * Settings → Desktop app (only inside the desktop shell): the version, what the updater is doing, a "Check for updates" button and what the
 * close button does. Everything it shows comes from the shell through the bridge; an older shell without those members just shows the version.
 */
@Component({
  selector: 'app-desktop-card',
  imports: [MatButtonModule, MatFormFieldModule, MatSelectModule, TranslocoPipe],
  template: `
    @if (platform.desktop; as desktop) {
      <p class="muted" data-desktop-version>{{ 'desktop.card.version' | transloco: { version: desktop.version } }}</p>

      @if (desktop.updates) {
        <p class="status" role="status" data-update-state>
          @switch (updates.desktop()?.kind) {
            @case ('ready') { {{ 'desktop.update.ready' | transloco: { version: updates.desktopReady() } }} }
            @case ('checking') { {{ 'desktop.update.checking' | transloco }} }
            @case ('downloading') { {{ 'desktop.update.downloading' | transloco: { percent: percent() } }} }
            @case ('up-to-date') { {{ 'desktop.update.upToDate' | transloco }} }
            @case ('error') { {{ 'desktop.update.error' | transloco }} }
            @case ('unsupported') { {{ 'desktop.update.unsupported' | transloco }} }
            @default { {{ 'desktop.update.idle' | transloco }} }
          }
        </p>
        <p class="muted">{{ 'desktop.card.note' | transloco }}</p>
        <div class="actions">
          <button mat-stroked-button type="button" data-check-updates-settings (click)="updates.checkDesktop()">{{ 'desktop.update.check' | transloco }}</button>
          @if (updates.desktopReady()) {
            <button mat-flat-button type="button" data-install-update-settings (click)="updates.installDesktop()">{{ 'desktop.update.restart' | transloco }}</button>
          }
        </div>
      }

      @if (desktop.closeAction) {
        <mat-form-field appearance="outline" class="close-field">
          <mat-label>{{ 'desktop.close.label' | transloco }}</mat-label>
          <mat-select data-close-action [value]="closeAction()" (valueChange)="setCloseAction($event)">
            <mat-option value="ask">{{ 'desktop.close.ask' | transloco }}</mat-option>
            <mat-option value="exit">{{ 'desktop.close.exit' | transloco }}</mat-option>
            <mat-option value="background" [disabled]="!hasTray">{{ 'desktop.close.background' | transloco }}</mat-option>
          </mat-select>
          @if (!hasTray) { <mat-hint data-needs-tray>{{ 'desktop.close.needsTray' | transloco }}</mat-hint> }
        </mat-form-field>
      }
    }
  `,
  styles: `
    .muted { color: var(--text-dim); }
    .status { margin: 0 0 4px; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; margin: 8px 0 16px; }
    .close-field { display: block; max-width: 420px; }
  `,
})
export class DesktopCard {
  readonly platform = inject(Platform);
  readonly updates = inject(AppUpdates);

  /** Without a notification area the shell turns "keep running" into "exit", so the option is not offered. */
  readonly hasTray = this.platform.desktop?.trayAvailable !== false;
  readonly closeAction = signal<CloseAction>(this.platform.desktop?.closeAction?.get() ?? 'ask');
  readonly percent = computed(() => {
    const state = this.updates.desktop();
    return state?.kind === 'downloading' ? state.percent : 0;
  });

  setCloseAction(value: CloseAction): void {
    this.closeAction.set(value);
    this.platform.desktop?.closeAction?.set(value);
  }
}
