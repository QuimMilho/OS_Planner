import { Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import { TranslocoPipe } from '@jsverse/transloco';
import { TeamStore } from '../../data/team-store';

/**
 * Shown to a member of a team that requires two-step sign-in while they have no authenticator app or passkey: some of their rights in
 * the team are paused until they set one up. The notice goes away as soon as the server says the person is no longer restricted.
 */
@Component({
  selector: 'app-mfa-banner',
  imports: [RouterLink, MatIconModule, TranslocoPipe],
  template: `
    @if (restricted()) {
      <div class="banner" role="status" data-mfa-banner>
        <mat-icon>shield</mat-icon>
        <span>{{ 'team.mfa.banner' | transloco }}</span>
        <a routerLink="/app/settings" fragment="security" data-mfa-banner-link>{{
          'team.mfa.setUp' | transloco
        }}</a>
      </div>
    }
  `,
  styles: `
    .banner {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin: 0 0 16px;
      padding: 10px 14px;
      border: 1px solid color-mix(in srgb, #e8590c 50%, var(--border));
      border-radius: 12px;
      background: color-mix(in srgb, #e8590c 10%, var(--surface));
    }
    .banner mat-icon {
      color: #e8590c;
      flex: none;
    }
    .banner span {
      flex: 1;
      min-width: 200px;
    }
    a {
      font-weight: 500;
    }
  `,
})
export class MfaBanner {
  readonly teamId = input.required<string>();
  private readonly teams = inject(TeamStore);
  protected readonly restricted = computed(() => this.teams.mfaRestricted(this.teamId()));
}
