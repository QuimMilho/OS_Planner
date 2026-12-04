import { Component, inject } from '@angular/core';
import { Router } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { TranslocoPipe } from '@jsverse/transloco';
import { AuthStore } from '../../core/auth-store';
import { SecurityCard } from '../settings/security-card';

/**
 * Where a person lands when the server requires two-step sign-in (MFA_REQUIRED=all) and they have not set one up: it answers every
 * request but this page's own with 403 `mfa_enrollment_required`. Nothing else of the app opens until a second step exists.
 */
@Component({
  selector: 'app-enroll-page',
  imports: [MatButtonModule, TranslocoPipe, SecurityCard],
  template: `
    <main class="auth-page">
      <div class="auth-card wide" data-enroll>
        <h1>{{ 'settings.security.enrollTitle' | transloco }}</h1>
        <app-security-card [enrolling]="true" />
        <div class="actions">
          <button
            mat-flat-button
            type="button"
            [disabled]="!auth.user()?.mfaEnabled"
            (click)="go()"
            data-enroll-continue
          >
            {{ 'settings.security.enrollContinue' | transloco }}
          </button>
          <button mat-button type="button" (click)="signOut()">
            {{ 'nav.signOut' | transloco }}
          </button>
        </div>
      </div>
    </main>
  `,
  styles: `
    .wide {
      max-width: 640px;
      width: 100%;
      text-align: left;
    }
    .actions {
      display: flex;
      gap: 12px;
      margin-top: 16px;
    }
  `,
})
export class EnrollPage {
  protected readonly auth = inject(AuthStore);
  private readonly router = inject(Router);

  protected go(): Promise<boolean> {
    return this.router.navigateByUrl('/app');
  }

  protected async signOut(): Promise<void> {
    await this.auth.logout();
    await this.router.navigateByUrl('/login');
  }
}
