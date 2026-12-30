import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Delete,
  HttpCode,
  UploadedFile,
  UseInterceptors,
  Query,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { CompanionEndpoints as E, VoiceEndpoints as V } from '@weiban/contracts';
import {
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
