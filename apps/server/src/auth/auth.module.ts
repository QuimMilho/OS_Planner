import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth.controller.js';
import { AuthGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { TokenService } from './token.service.js';
import { MfaCrypto } from './mfa/mfa-crypto.js';
import { MfaService } from './mfa/mfa.service.js';
import { MfaController } from './mfa/mfa.controller.js';

@Global()
@Module({
  controllers: [AuthController, MfaController],
  providers: [AuthService, TokenService, MfaCrypto, MfaService, { provide: APP_GUARD, useClass: AuthGuard }],
  exports: [AuthService, TokenService, MfaService],
})
export class AuthModule {}
