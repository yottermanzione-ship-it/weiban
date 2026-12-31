import { Body, Controller, Get, Header, HttpCode, Inject, Post, Req } from '@nestjs/common';
import { IdentityEndpoints as E, type DeviceInfo } from '@weiban/contracts';
import type { Request } from 'express';
import {
  AllowPendingBinding,
  ContractPipe,
  CurrentPrincipal,
  RequireAuth,
  type AuthPrincipal,
} from '../../../platform/index.js';
import { PhoneLoginService } from '../application/phone-login.js';

interface PasswordChange {
  phone: string;
  challengeId: string;
  ticket: string;
  password: string;
  confirmation: string;
}
interface Proof {
  phone: string;
  challengeId: string;
  code: string;
}
const ip = (req: Request) => req.ip ?? req.socket.remoteAddress ?? 'unknown';
@Controller('api/v1')
export class PhoneController {
  constructor(@Inject(PhoneLoginService) private readonly service: PhoneLoginService) {}
  @Get('auth/phone/status')
  @RequireAuth('none')
  @Header('Cache-Control', 'no-store')
  status() {
    return this.service.access();
  }
  @Get('me/phone')
  @AllowPendingBinding()
  @RequireAuth('user')
  @Header('Cache-Control', 'no-store')
  binding(@CurrentPrincipal() user: AuthPrincipal) {
    return this.service.binding(user);
  }
  @Post('me/phone/code')
  @AllowPendingBinding()
  @HttpCode(200)
  @RequireAuth('user')
  @Header('Cache-Control', 'no-store')
  issueBind(
    @CurrentPrincipal() user: AuthPrincipal,
    @Req() req: Request,
    @Body(new ContractPipe(E.requestBindCode.body!)) body: { phone: string; password: string },
  ) {
    return this.service.issueBinding(user, body.phone, body.password, ip(req));
  }
  @Post('me/phone/bind')
  @AllowPendingBinding()
  @HttpCode(200)
  @RequireAuth('user')
  @Header('Cache-Control', 'no-store')
  bind(
    @CurrentPrincipal() user: AuthPrincipal,
    @Body(new ContractPipe(E.bindPhone.body!)) body: Proof,
  ) {
    return this.service.bind(user, { phone: body.phone, code: body.code, id: body.challengeId });
  }
  @Post('me/phone/unbind')
  @HttpCode(200)
  @RequireAuth('user')
  @Header('Cache-Control', 'no-store')
  unbind(
    @CurrentPrincipal() user: AuthPrincipal,
    @Req() req: Request,
    @Body(new ContractPipe(E.unbindPhone.body!)) body: { password: string },
  ) {
    return this.service.unbind(user, body.password, ip(req));
  }
  @Post('auth/phone/password/code')
  @HttpCode(200)
  @RequireAuth('none')
  @Header('Cache-Control', 'no-store')
  sendPassword(
    @Req() req: Request,
    @Body(new ContractPipe(E.requestPasswordCode.body!)) body: { phone: string },
  ) {
    return this.service.issuePassword(body.phone, ip(req));
  }
  @Post('auth/phone/password/verify')
  @HttpCode(200)
  @RequireAuth('none')
  @Header('Cache-Control', 'no-store')
  verifyPassword(@Body(new ContractPipe(E.verifyPasswordCode.body!)) body: Proof) {
    return this.service.verifyPassword({
      id: body.challengeId,
      code: body.code,
      phone: body.phone,
    });
  }
  @Post('auth/phone/password/reset')
  @HttpCode(204)
  @RequireAuth('none')
  @Header('Cache-Control', 'no-store')
  resetPassword(@Body(new ContractPipe(E.resetPhonePassword.body!)) body: PasswordChange) {
    return this.service.updatePassword(body);
  }
  @Post('me/phone/password/code')
  @HttpCode(200)
  @RequireAuth('user')
  @Header('Cache-Control', 'no-store')
  sendChange(
    @CurrentPrincipal() actor: AuthPrincipal,
    @Req() req: Request,
    @Body(new ContractPipe(E.requestChangeCode.body!)) body: { phone: string },
  ) {
    return this.service.issuePassword(body.phone, ip(req), actor);
  }
  @Post('me/phone/password/verify')
  @HttpCode(200)
  @RequireAuth('user')
  @Header('Cache-Control', 'no-store')
  verifyChange(
    @CurrentPrincipal() actor: AuthPrincipal,
    @Body(new ContractPipe(E.verifyChangeCode.body!)) body: Proof,
  ) {
    return this.service.verifyPassword(
      { id: body.challengeId, code: body.code, phone: body.phone },
      actor,
    );
  }
  @Post('me/phone/password/reset')
  @HttpCode(204)
  @RequireAuth('user')
  @Header('Cache-Control', 'no-store')
  changePassword(
    @CurrentPrincipal() actor: AuthPrincipal,
    @Body(new ContractPipe(E.changePhonePassword.body!)) body: PasswordChange,
  ) {
    return this.service.updatePassword(body, actor);
  }
  @Post('auth/phone/bind-login/code')
  @HttpCode(200)
  @RequireAuth('none')
  @Header('Cache-Control', 'no-store')
  requestLoginBinding(
    @Req() req: Request,
    @Body(new ContractPipe(E.requestLoginBinding.body!))
    body: { username: string; password: string; phone: string },
  ) {
    return this.service.issueLoginBinding(body.username, body.password, body.phone, ip(req));
  }
  @Post('auth/phone/bind-login')
  @HttpCode(200)
  @RequireAuth('none')
  @Header('Cache-Control', 'no-store')
  bindAndLogin(
    @Body(new ContractPipe(E.bindAndLogin.body!))
    body: Proof & { ticket: string; device: DeviceInfo },
  ) {
    return this.service.bindAndLogin(
      { phone: body.phone, code: body.code, id: body.challengeId },
      body.ticket,
      body.device,
    );
  }

  @Post('auth/phone/register/code')
  @HttpCode(200)
  @RequireAuth('none')
  @Header('Cache-Control', 'no-store')
  issueRegistration(
    @Req() req: Request,
    @Body(new ContractPipe(E.requestRegistrationCode.body!)) body: { phone: string },
  ) {
    return this.service.issueRegistration(body.phone, ip(req));
  }
  @Post('auth/phone/register')
  @HttpCode(201)
  @RequireAuth('none')
  @Header('Cache-Control', 'no-store')
  register(
    @Req() req: Request,
    @Body(new ContractPipe(E.registerWithPhone.body!))
    body: Proof & { password: string; device: DeviceInfo },
  ) {
    return this.service.register(
      { phone: body.phone, code: body.code, id: body.challengeId },
      body.password,
      body.device,
      ip(req),
    );
  }
  @Post('auth/phone/code')
  @HttpCode(200)
  @RequireAuth('none')
  @Header('Cache-Control', 'no-store')
  issueLogin(
    @Req() req: Request,
    @Body(new ContractPipe(E.requestLoginCode.body!)) body: { phone: string },
  ) {
    return this.service.issueLogin(body.phone, ip(req));
  }
  @Post('auth/phone/login')
  @HttpCode(200)
  @RequireAuth('none')
  @Header('Cache-Control', 'no-store')
  login(@Body(new ContractPipe(E.loginWithPhone.body!)) body: Proof & { device: DeviceInfo }) {
    return this.service.login(
      { phone: body.phone, code: body.code, id: body.challengeId },
      body.device,
    );
  }
}
