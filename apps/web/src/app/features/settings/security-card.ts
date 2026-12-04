import { HttpClient } from '@angular/common/http';
import { Component, OnInit, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { TranslocoPipe } from '@jsverse/transloco';
import { firstValueFrom } from 'rxjs';
import type { MfaStatusDto, PasskeyDto, RecoveryCodesDto, TotpSetupDto } from '@os-planner/shared';
import { AuthStore, toProblem } from '../../core/auth-store';
import { Language } from '../../core/i18n';
import { Notify } from '../../core/notify';
import { Platform } from '../../core/platform';
import { createPasskey, passkeysSupported } from '../../core/webauthn';

const KNOWN = new Set([
  'invalid_credentials',
  'mfa_invalid',
  'mfa_owner_required',
  'passkey_limit',
  'passkey_invalid',
  'passkey_exists',
  'passkey_unsupported',
  'email_not_verified',
  'totp_unavailable',
  'totp_exists',
  'email_exists',
  'mfa_not_enabled',
  'offline',
  'http_429',
]);
const keyFor = (e: unknown): string => {
  const code = toProblem(e).code;
  return KNOWN.has(code) ? `errors.${code}` : 'errors.generic';
};

/**
 * Settings → Security: the second steps of signing in (authenticator app, email code, passkeys) and the recovery codes. Every change asks
 * for the current password again and, on the server, ends the person's other logins; the answer is shown here once (recovery codes).
 * Also used on the screen a server that requires two-step sign-in shows to people who have none yet (`enrolling`).
 */
@Component({
  selector: 'app-security-card',
  imports: [
    FormsModule,
    MatButtonModule,
    MatFormFieldModule,
    MatIconModule,
    MatInputModule,
    TranslocoPipe,
  ],
  template: `
    @if (status(); as s) {
      <p class="lead" data-mfa-state>
        @if (s.enabled) {
          <mat-icon class="ok">shield</mat-icon
          >{{ (s.strong ? 'settings.security.onStrong' : 'settings.security.onWeak') | transloco }}
        } @else {
          <mat-icon class="warn">gpp_maybe</mat-icon>{{ 'settings.security.off' | transloco }}
        }
      </p>
      @if (s.required !== 'off') {
        <p class="muted" data-mfa-required>
          {{ 'settings.security.required.' + s.required | transloco }}
        </p>
      }
      @if (enrolling()) {
        <p class="muted">{{ 'settings.security.enrollIntro' | transloco }}</p>
      }
      @if (platform.desktop) {
        <p class="muted" data-mfa-desktop>{{ 'settings.security.desktopNote' | transloco }}</p>
      }

      @if (error()) {
        <p class="err" role="alert" data-mfa-error>{{ error() | transloco }}</p>
      }

      @if (codes(); as list) {
        <div
          class="codes"
          role="group"
          [attr.aria-label]="'settings.security.codesTitle' | transloco"
          data-mfa-codes
        >
          <h3>{{ 'settings.security.codesTitle' | transloco }}</h3>
          <p class="muted">{{ 'settings.security.codesHint' | transloco }}</p>
          <ul>
            @for (c of list; track c) {
              <li>
                <code>{{ c }}</code>
              </li>
            }
          </ul>
          <div class="row">
            <button mat-stroked-button type="button" (click)="copyCodes(list)" data-mfa-codes-copy>
              <mat-icon>content_copy</mat-icon>{{ 'settings.security.copy' | transloco }}
            </button>
            <button
              mat-stroked-button
              type="button"
              (click)="downloadCodes(list)"
              data-mfa-codes-download
            >
              <mat-icon>download</mat-icon>{{ 'settings.security.download' | transloco }}
            </button>
            <button mat-flat-button type="button" (click)="codes.set(null)" data-mfa-codes-done>
              {{ 'settings.security.codesSaved' | transloco }}
            </button>
          </div>
        </div>
      }

      <mat-form-field appearance="outline" class="pw">
        <mat-label>{{ 'settings.security.password' | transloco }}</mat-label>
        <input
          matInput
          type="password"
          name="mfaPassword"
          [(ngModel)]="password"
          autocomplete="current-password"
          data-mfa-password
        />
        <mat-hint>{{ 'settings.security.passwordHint' | transloco }}</mat-hint>
      </mat-form-field>

      <!-- authenticator app -->
      <div class="factor" data-mfa-totp>
        <div class="head">
          <mat-icon>pin</mat-icon>
          <div class="info">
            <strong>{{ 'settings.security.totp' | transloco }}</strong
            ><span class="muted">{{
              (s.totp ? 'settings.security.totpOn' : 'settings.security.totpHint') | transloco
            }}</span>
          </div>
          @if (s.totp) {
            <button
              mat-button
              type="button"
              (click)="removeTotp()"
              [disabled]="!password || busy()"
              data-mfa-totp-remove
            >
              {{ 'settings.security.remove' | transloco }}
            </button>
          } @else if (s.available.totp && !setup()) {
            <button
              mat-stroked-button
              type="button"
              (click)="startTotp()"
              [disabled]="!password || busy()"
              data-mfa-totp-start
            >
              {{ 'settings.security.setUp' | transloco }}
            </button>
          } @else if (!s.available.totp) {
            <span class="muted">{{ 'settings.security.unavailable' | transloco }}</span>
          }
        </div>
        @if (setup(); as t) {
          <div class="setup">
            <p>{{ 'settings.security.totpScan' | transloco }}</p>
            @if (qr()) {
              <img [src]="qr()" width="176" height="176" alt="" data-mfa-qr />
            }
            <p class="muted">
              {{ 'settings.security.totpManual' | transloco }}
              <code data-mfa-secret>{{ t.secret }}</code>
            </p>
            <form (ngSubmit)="confirmTotp()" class="row">
              <mat-form-field appearance="outline"
                ><mat-label>{{ 'settings.security.totpCode' | transloco }}</mat-label
                ><input
                  matInput
                  name="totpCode"
                  [(ngModel)]="totpCode"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  data-mfa-totp-code
              /></mat-form-field>
              <button
                mat-flat-button
                type="submit"
                [disabled]="!password || !totpCode.trim() || busy()"
                data-mfa-totp-confirm
              >
                {{ 'settings.security.confirm' | transloco }}
              </button>
              <button mat-button type="button" (click)="setup.set(null)">
                {{ 'common.cancel' | transloco }}
              </button>
            </form>
          </div>
        }
      </div>

      <!-- email code -->
      <div class="factor" data-mfa-email>
        <div class="head">
          <mat-icon>mail</mat-icon>
          <div class="info">
            <strong>{{ 'settings.security.email' | transloco }}</strong
            ><span class="muted">{{
              (auth.user()?.emailVerified
                ? 'settings.security.emailHint'
                : 'settings.security.emailUnverified'
              ) | transloco
            }}</span>
          </div>
          @if (s.email) {
            <button
              mat-button
              type="button"
              (click)="disableEmail()"
              [disabled]="!password || busy()"
              data-mfa-email-off
            >
              {{ 'settings.security.remove' | transloco }}
            </button>
          } @else {
            <button
              mat-stroked-button
              type="button"
              (click)="enableEmail()"
              [disabled]="!password || busy() || !auth.user()?.emailVerified"
              data-mfa-email-on
            >
              {{ 'settings.security.turnOn' | transloco }}
            </button>
          }
        </div>
        <p class="muted weak">{{ 'settings.security.emailWeak' | transloco }}</p>
      </div>

      <!-- passkeys -->
      <div class="factor" data-mfa-passkeys>
        <div class="head">
          <mat-icon>passkey</mat-icon>
          <div class="info">
            <strong>{{ 'settings.security.passkeys' | transloco }}</strong
            ><span class="muted">{{ 'settings.security.passkeysHint' | transloco }}</span>
          </div>
        </div>
        @if (!supported) {
          <p class="muted" data-mfa-passkey-unsupported>
            {{ 'errors.passkey_unsupported' | transloco }}
          </p>
        } @else {
          <ul class="keys">
            @for (k of s.passkeys; track k.id) {
              <li [attr.data-mfa-passkey]="k.id">
                @if (renaming() === k.id) {
                  <form (ngSubmit)="rename(k)" class="row">
                    <mat-form-field appearance="outline"
                      ><mat-label>{{ 'settings.security.keyName' | transloco }}</mat-label
                      ><input matInput name="rename" [(ngModel)]="newName" maxlength="60"
                    /></mat-form-field>
                    <button
                      mat-flat-button
                      type="submit"
                      [disabled]="!password || !newName.trim() || busy()"
                    >
                      {{ 'common.save' | transloco }}
                    </button>
                    <button mat-button type="button" (click)="renaming.set(null)">
                      {{ 'common.cancel' | transloco }}
                    </button>
                  </form>
                } @else {
                  <div class="info">
                    <strong>{{ k.name }}</strong
                    ><span class="muted">{{ describe(k) }}</span>
                  </div>
                  <button mat-button type="button" (click)="startRename(k)" [disabled]="busy()">
                    {{ 'settings.security.rename' | transloco }}
                  </button>
                  <button
                    mat-button
                    type="button"
                    (click)="removeKey(k)"
                    [disabled]="!password || busy()"
                    data-mfa-passkey-remove
                  >
                    {{ 'settings.security.remove' | transloco }}
                  </button>
                }
              </li>
            }
          </ul>
          @if (s.passkeys.length < 10) {
            <form (ngSubmit)="addKey()" class="row">
              <mat-form-field appearance="outline"
                ><mat-label>{{ 'settings.security.keyName' | transloco }}</mat-label
                ><input
                  matInput
                  name="keyName"
                  [(ngModel)]="keyName"
                  maxlength="60"
                  data-mfa-passkey-name
              /></mat-form-field>
              <button
                mat-stroked-button
                type="submit"
                [disabled]="!password || !keyName.trim() || busy()"
                data-mfa-passkey-add
              >
                <mat-icon>add</mat-icon>{{ 'settings.security.addKey' | transloco }}
              </button>
            </form>
          }
        }
      </div>

      <!-- recovery codes and turning off -->
      @if (s.enabled) {
        <div class="factor" data-mfa-recovery>
          <div class="head">
            <mat-icon>key</mat-icon>
            <div class="info">
              <strong>{{ 'settings.security.recovery' | transloco }}</strong
              ><span class="muted" data-mfa-codes-left>{{
                'settings.security.recoveryLeft' | transloco: { n: s.recoveryCodesLeft }
              }}</span>
            </div>
            <button
              mat-stroked-button
              type="button"
              (click)="regenerate()"
              [disabled]="!password || busy()"
              data-mfa-recovery-new
            >
              {{ 'settings.security.newCodes' | transloco }}
            </button>
          </div>
        </div>
        @if (!enrolling()) {
          <button
            mat-button
            type="button"
            class="danger"
            (click)="turnOff()"
            [disabled]="!password || busy()"
            data-mfa-off
          >
            {{ 'settings.security.turnOff' | transloco }}
          </button>
        }
      }
    }
  `,
  styles: `
    :host {
      display: block;
    }
    .lead {
      display: flex;
      align-items: center;
      gap: 8px;
      margin: 0 0 8px;
      font-weight: 500;
    }
    .ok {
      color: color-mix(in srgb, #2f9e44 60%, var(--text));
    }
    .warn {
      color: color-mix(in srgb, #e8590c 60%, var(--text));
    }
    mat-icon {
      font-size: 22px;
      width: 22px;
      height: 22px;
      flex: none;
    }
    .err {
      color: var(--mat-sys-error);
      margin: 8px 0;
    }
    .pw {
      width: 100%;
      max-width: 360px;
      margin-top: 12px;
    }
    .factor {
      border-top: 1px solid var(--border);
      padding: 12px 0;
    }
    .head {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .info {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .info .muted {
      font-size: 13px;
    }
    .weak {
      margin: 4px 0 0 34px;
      font-size: 13px;
    }
    .setup {
      margin: 8px 0 0 34px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      align-items: flex-start;
    }
    .row {
      display: flex;
      gap: 12px;
      align-items: flex-start;
      flex-wrap: wrap;
    }
    .keys {
      list-style: none;
      padding: 0;
      margin: 8px 0 0 34px;
    }
    .keys li {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 4px 0;
    }
    .codes {
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px 16px;
      margin: 8px 0 12px;
      background: var(--surface-3);
    }
    .codes h3 {
      margin: 0 0 4px;
      font-size: 16px;
    }
    .codes ul {
      list-style: none;
      padding: 0;
      margin: 8px 0;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
      gap: 6px;
    }
    code {
      font-family: ui-monospace, Menlo, Consolas, monospace;
      letter-spacing: 1px;
    }
    .danger {
      color: var(--mat-sys-error);
      margin-top: 8px;
    }
  `,
})
export class SecurityCard implements OnInit {
  protected readonly auth = inject(AuthStore);
  protected readonly platform = inject(Platform);
  private readonly http = inject(HttpClient);
  private readonly lang = inject(Language);
  private readonly notify = inject(Notify);

  /** The screen for people a server that requires two-step sign-in has not yet seen set one up. */
  readonly enrolling = input(false);

  protected readonly status = signal<MfaStatusDto | null>(null);
  protected readonly error = signal('');
  protected readonly busy = signal(false);
  protected readonly setup = signal<TotpSetupDto | null>(null);
  protected readonly qr = signal('');
  protected readonly codes = signal<string[] | null>(null);
  protected readonly renaming = signal<string | null>(null);
  protected readonly supported = passkeysSupported();
  protected password = '';
  protected totpCode = '';
  protected keyName = '';
  protected newName = '';

  ngOnInit(): void {
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      this.status.set(await firstValueFrom(this.http.get<MfaStatusDto>('/api/me/mfa')));
    } catch (e) {
      this.error.set(keyFor(e));
    }
  }

  /** Runs one change: the password is cleared afterwards, the login gets a token that knows what it just proved, the list is read again. */
  private async run<T>(change: () => Promise<T>): Promise<T | undefined> {
    this.busy.set(true);
    this.error.set('');
    try {
      const result = await change();
      this.password = '';
      await this.auth.refresh();
      await this.load();
      return result;
    } catch (e) {
      if (!(e instanceof Error && e.message === 'cancelled')) this.error.set(keyFor(e)); // the person closed the browser's prompt: nothing to report
      return undefined;
    } finally {
      this.busy.set(false);
    }
  }

  private body(extra: object = {}): object {
    return { currentPassword: this.password, ...extra };
  }

  private showCodes(r: RecoveryCodesDto | undefined): void {
    if (r?.codes.length) this.codes.set(r.codes);
  }

  // ---- authenticator app

  protected async startTotp(): Promise<void> {
    this.busy.set(true);
    this.error.set('');
    try {
      const t = await firstValueFrom(
        this.http.post<TotpSetupDto>('/api/me/mfa/totp/setup', this.body()),
      );
      this.setup.set(t);
      this.totpCode = '';
      try {
        const mod = await import('qrcode-generator');
        const qr = mod.default(0, 'M');
        qr.addData(t.uri);
        qr.make();
        this.qr.set(qr.createDataURL(4, 2));
      } catch {
        this.qr.set(''); // the secret below still works typed in
      }
    } catch (e) {
      this.error.set(keyFor(e));
    } finally {
      this.busy.set(false);
    }
  }

  protected async confirmTotp(): Promise<void> {
    const r = await this.run(() =>
      firstValueFrom(
        this.http.post<RecoveryCodesDto>(
          '/api/me/mfa/totp/confirm',
          this.body({ code: this.totpCode.trim() }),
        ),
      ),
    );
    if (r) {
      this.setup.set(null);
      this.qr.set('');
      this.showCodes(r);
    }
  }

  protected removeTotp(): Promise<unknown> {
    return this.run(() =>
      firstValueFrom(this.http.request('DELETE', '/api/me/mfa/totp', { body: this.body() })),
    );
  }

  // ---- email

  protected async enableEmail(): Promise<void> {
    this.showCodes(
      await this.run(() =>
        firstValueFrom(this.http.post<RecoveryCodesDto>('/api/me/mfa/email', this.body())),
      ),
    );
  }

  protected disableEmail(): Promise<unknown> {
    return this.run(() =>
      firstValueFrom(this.http.request('DELETE', '/api/me/mfa/email', { body: this.body() })),
    );
  }

  // ---- passkeys

  protected async addKey(): Promise<void> {
    const r = await this.run(async () => {
      const start = await firstValueFrom(
        this.http.post<{ options: Parameters<typeof createPasskey>[0]; challenge: string }>(
          '/api/me/mfa/passkeys/options',
          this.body(),
        ),
      );
      const credential = await createPasskey(start.options);
      if (!credential) throw new Error('cancelled');
      return firstValueFrom(
        this.http.post<RecoveryCodesDto>(
          '/api/me/mfa/passkeys',
          this.body({ challenge: start.challenge, name: this.keyName.trim(), credential }),
        ),
      );
    });
    if (r) {
      this.keyName = '';
      this.showCodes(r);
    }
  }

  protected startRename(k: PasskeyDto): void {
    this.newName = k.name;
    this.renaming.set(k.id);
  }

  protected async rename(k: PasskeyDto): Promise<void> {
    const done = await this.run(() =>
      firstValueFrom(
        this.http.patch(`/api/me/mfa/passkeys/${k.id}`, this.body({ name: this.newName.trim() })),
      ),
    );
    if (done !== undefined || !this.error()) this.renaming.set(null);
  }

  protected removeKey(k: PasskeyDto): Promise<unknown> {
    return this.run(() =>
      firstValueFrom(
        this.http.request('DELETE', `/api/me/mfa/passkeys/${k.id}`, { body: this.body() }),
      ),
    );
  }

  protected describe(k: PasskeyDto): string {
    const added = this.lang.date(k.createdAt, 'long');
    return k.lastUsedAt ? `${added} · ${this.lang.date(k.lastUsedAt, 'long')}` : added;
  }

  // ---- recovery codes

  protected async regenerate(): Promise<void> {
    this.showCodes(
      await this.run(() =>
        firstValueFrom(
          this.http.post<RecoveryCodesDto>('/api/me/mfa/recovery/regenerate', this.body()),
        ),
      ),
    );
  }

  protected async copyCodes(list: string[]): Promise<void> {
    try {
      await navigator.clipboard.writeText(list.join('\n'));
      this.notify.info('settings.security.copied');
    } catch {
      /* the codes are on screen to be copied by hand */
    }
  }

  protected async downloadCodes(list: string[]): Promise<void> {
    await this.platform.saveBlob(
      new Blob([`OS_Planner recovery codes\n\n${list.join('\n')}\n`], { type: 'text/plain' }),
      'os-planner-recovery-codes.txt',
    );
  }

  protected turnOff(): Promise<unknown> {
    return this.run(() =>
      firstValueFrom(this.http.request('DELETE', '/api/me/mfa', { body: this.body() })),
    );
  }
}
