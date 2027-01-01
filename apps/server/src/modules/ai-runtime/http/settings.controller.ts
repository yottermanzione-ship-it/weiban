import {
  Body,
  Controller,
  Get,
  Header,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  Delete,
  HttpCode,
  UploadedFile,
  UseInterceptors,
  Query,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import { CompanionEndpoints as E, VoiceEndpoints as V } from '@weiban/contracts';
import {
  AppError,
  ContractPipe,
  CurrentPrincipal,
  RequireAuth,
  type AuthPrincipal,
} from '../../../platform/index.js';
import { CompanionSettingsService } from '../application/settings.js';
@Controller('api/v1')
@RequireAuth('user')
export class CompanionSettingsController {
  constructor(
    @Inject(CompanionSettingsService) private readonly settings: CompanionSettingsService,
  ) {}
  @Get('characters/:characterId/voices')
  characterVoices(
    @CurrentPrincipal() p: AuthPrincipal,
    @Param(new ContractPipe(V.characterVoices.params!)) params: { characterId: string },
  ) {
    return this.settings.characterVoices(p.userId, params.characterId);
  }

  @Get('characters/:characterId/personal-voice')
  personal(
    @CurrentPrincipal() p: AuthPrincipal,
    @Param(new ContractPipe(V.personalVoice.params!)) params: { characterId: string },
  ) {
    return this.settings.personalVoice(p.userId, params.characterId);
  }
  @Post('characters/:characterId/personal-voice')
  @HttpCode(201)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 45 + 24000 * 2 * 20, files: 1, fields: 0, parts: 2 },
    }),
  )
  uploadVoice(
    @CurrentPrincipal() p: AuthPrincipal,
    @Param(new ContractPipe(V.uploadPersonalVoice.params!)) params: { characterId: string },
    @Query(new ContractPipe(V.uploadPersonalVoice.query!))
    consent: { authorization: 'adult_consent_v1' },
    @UploadedFile() file?: { buffer: Buffer },
  ) {
    return this.settings.addPersonalVoice(
      p.userId,
      params.characterId,
      consent.authorization,
      file?.buffer,
    );
  }
  @Post('characters/:characterId/personal-voice/:voiceId/preview')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  previewPersonalVoice(
    @CurrentPrincipal() p: AuthPrincipal,
    @Param(new ContractPipe(V.previewPersonalVoice.params!))
    params: { characterId: string; voiceId: string },
    @Req() req: Request,
  ) {
    // 只接受路径参数。兼容客户端发送的空 JSON 对象，拒绝文本、文件和自带样本。
    const hasBody = Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'];
    const emptyJson =
      req.is('application/json') &&
      req.body &&
      typeof req.body === 'object' &&
      !Array.isArray(req.body) &&
      !Object.keys(req.body).length;
    if (Object.keys(req.query).length || (hasBody && !emptyJson))
      throw new AppError('bad_request', '试听仅支持已保存的录音和固定短句');
    return this.settings.previewPersonalVoice(p.userId, params.characterId, params.voiceId);
  }
  @Delete('characters/:characterId/personal-voice/:voiceId')
  @HttpCode(204)
  async deleteVoice(
    @CurrentPrincipal() p: AuthPrincipal,
    @Param(new ContractPipe(V.deletePersonalVoice.params!))
    params: { characterId: string; voiceId: string },
  ) {
    await this.settings.removePersonalVoice(p.userId, params.characterId, params.voiceId);
  }
  @Get('characters/:characterId/scenario-modes')
  modes(
    @CurrentPrincipal() p: AuthPrincipal,
    @Param(new ContractPipe(E.listModes.params!)) params: { characterId: string },
  ) {
    return this.settings.listModes(p.userId, params.characterId);
  }
  @Get('me/companion-defaults')
  async defaults(@CurrentPrincipal() p: AuthPrincipal) {
    const { inheritsDefaults: _inherits, ...value } = await this.settings.get(p.userId, null);
    return value;
  }
  @Patch('me/companion-defaults')
  async updateDefaults(
    @CurrentPrincipal() p: AuthPrincipal,
    @Body(new ContractPipe(E.updateDefaults.body!)) body: unknown,
  ) {
    const { inheritsDefaults: _inherits, ...value } = await this.settings.update(
      p.userId,
      null,
      body,
    );
    return value;
  }
  @Get('characters/:characterId/companion-settings')
  get(
    @CurrentPrincipal() p: AuthPrincipal,
    @Param(new ContractPipe(E.getForCharacter.params!)) params: { characterId: string },
  ) {
    return this.settings.get(p.userId, params.characterId);
  }
  @Patch('characters/:characterId/companion-settings')
  update(
    @CurrentPrincipal() p: AuthPrincipal,
    @Param(new ContractPipe(E.updateForCharacter.params!)) params: { characterId: string },
    @Body(new ContractPipe(E.updateForCharacter.body!)) body: unknown,
  ) {
    return this.settings.update(p.userId, params.characterId, body);
  }
}
