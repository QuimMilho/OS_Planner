import { HttpErrorResponse, type HttpInterceptorFn, type HttpRequest } from '@angular/common/http';
import { inject } from '@angular/core';
import { Router } from '@angular/router';
import { catchError, from, switchMap, throwError } from 'rxjs';
import { AuthStore } from './auth-store';

/** Endpoints that authenticate with a cookie or a one-time token, not a bearer token. */
const PUBLIC_API = /^\/api\/auth\/(login|register|refresh|logout|forgot-password|reset-password|verify-email|mfa|passkey)\b/;

const ANSWERS = new Set(['invalid_credentials', 'mfa_invalid', 'mfa_locked']);

export const authInterceptor: HttpInterceptorFn = (req, next) => {
  if (!req.url.startsWith('/api/')) return next(req);
  const auth = inject(AuthStore);
  const router = inject(Router);
  const isPublic = PUBLIC_API.test(req.url);

  const withToken = (r: HttpRequest<unknown>) => {
    const token = auth.getToken();
    return token ? r.clone({ setHeaders: { Authorization: `Bearer ${token}` } }) : r;
  };

  return next(isPublic ? req : withToken(req)).pipe(
    catchError((err: unknown) => {
      // Expired access token: refresh once (shared with any other request that failed the same way) and retry.
      // (a wrong password or code on a settings page is a 401 too, but a new token would not change the answer)
      if (err instanceof HttpErrorResponse && err.status === 401 && !isPublic && !ANSWERS.has((err.error as { message?: string } | null)?.message ?? '')) {
        return from(auth.refresh()).pipe(
          switchMap((ok) => (ok && auth.getToken() ? next(withToken(req)) : throwError(() => err))),
        );
      }
      // MFA_REQUIRED=all: every door but the account's own is shut until a second step exists, so take the person to the page that sets one up
      if (err instanceof HttpErrorResponse && err.status === 403 && (err.error as { message?: string } | null)?.message === 'mfa_enrollment_required') {
        if (!router.url.startsWith('/enroll')) void router.navigateByUrl('/enroll');
      }
      return throwError(() => err);
    }),
  );
};
