import { Body, Controller, Get, Header, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { AnnualLetterEndpoints as E } from '@weiban/contracts';
import { CurrentPrincipal, RequireAuth, type AuthPrincipal } from '../../../platform/index.js';
import { AnnualLetterService } from '../application/annual-letter.service.js';

/**
 * 年度来信 HTTP 入口（2026-12）。
 * 与既有 RecapController（GET /me/recap/pending、POST /me/recap/pending/seen）完全分离兼容。
 */
@Controller('api/v1')
export class AnnualLetterController {
  constructor(@Inject(AnnualLetterService) private readonly service: AnnualLetterService) {}

  @Get('characters/:characterId/annual-letter')
  @Header('Cache-Control', 'private, no-store')
  @RequireAuth(E.getState.auth)
  getState(@CurrentPrincipal() me: AuthPrincipal, @Param('characterId') characterId: string) {
    return this.service.getState(me.userId, characterId);
  }

  @Post('characters/:characterId/annual-letter/request')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @RequireAuth(E.request.auth)
  request(
    @CurrentPrincipal() me: AuthPrincipal,
    @Param('characterId') characterId: string,
    @Body() body: unknown,
  ) {
    return this.service.requestLetter(me.userId, characterId, body);
  }

  @Post('characters/:characterId/annual-letter/dismiss')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @RequireAuth(E.dismiss.auth)
  dismiss(
    @CurrentPrincipal() me: AuthPrincipal,
    @Param('characterId') characterId: string,
    @Body() body: unknown,
  ) {
    return this.service.dismissInvitation(me.userId, characterId, body);
  }

  @Get('characters/:characterId/annual-letter/:letterId')
  @Header('Cache-Control', 'private, no-store')
  @RequireAuth(E.getLetter.auth)
  async getLetter(
    @CurrentPrincipal() me: AuthPrincipal,
    @Param('characterId') characterId: string,
    @Param('letterId') letterId: string,
  ) {
    const letter = await this.service.getLetter(me.userId, characterId, letterId);
    return { letter };
  }

  @Post('characters/:characterId/annual-letter/:letterId/read')
  @HttpCode(204)
  @Header('Cache-Control', 'private, no-store')
  @RequireAuth(E.markRead.auth)
  async markRead(
    @CurrentPrincipal() me: AuthPrincipal,
    @Param('characterId') characterId: string,
    @Param('letterId') letterId: string,
  ): Promise<void> {
    await this.service.markRead(me.userId, characterId, letterId);
  }
}
