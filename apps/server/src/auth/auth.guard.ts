import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { IS_PUBLIC, REQUIRE_VERIFIED } from '../common/auth.decorators.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MfaService } from './mfa/mfa.service.js';
import { TokenService } from './token.service.js';

/**
 * With `MFA_REQUIRED=all`, a person without a second factor reaches only what lets them get one: signing in and out, refreshing,
 * their own account (`/api/me`) and its security pages (`/api/me/mfa/*`). The media token is not among them.
 */
const ENROLLMENT_PATHS = (path: string): boolean =>
  (path.startsWith('/api/auth/') && path !== '/api/auth/media-token') || path === '/api/me' || path.startsWith('/api/me/mfa');

/** Global guard: every route needs a valid bearer token unless it is marked @Public(). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly prisma: PrismaService,
    private readonly mfa: MfaService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = context.switchToHttp().getRequest<Request & { user?: unknown }>();
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
    const user = token ? await this.tokens.verifyAccess(token) : null;
    if (!user) throw new UnauthorizedException('invalid_or_expired_token');
    req.user = user;
    if (this.env.MFA_REQUIRED === 'all' && !ENROLLMENT_PATHS(req.path)) await this.mfa.assertEnrolled(user.id);

    if (this.reflector.getAllAndOverride<boolean>(REQUIRE_VERIFIED, targets)) {
      const row = await this.prisma.user.findUnique({
        where: { id: user.id },
        select: { emailVerifiedAt: true },
      });
      if (!row) throw new UnauthorizedException('invalid_or_expired_token');
      if (!row.emailVerifiedAt) throw new ForbiddenException('email_not_verified');
    }
    return true;
  }
}
