import { Module } from '@nestjs/common';
import { CharactersModule } from '../characters/index.js';
import { ChatModule } from '../chat/index.js';
import { ContactsModule } from '../contacts/index.js';
import { IdentityModule } from '../identity/index.js';
import { PushModule } from '../push/index.js';
import { RealtimeModule } from '../realtime/index.js';
import { AnnualLetterService } from './application/annual-letter.service.js';
import { RecapService } from './application/recap.service.js';
import { AnnualLetterController } from './http/annual-letter.controller.js';
import { RecapController } from './http/recap.controller.js';

/**
 * 年度回忆（10-25，会员 v6）+ 年度来信（2026-12）：
 * - RecapController 保持原样只读待展示 + 已读确认；
 * - AnnualLetterController 提供用户主动点按触发的角色年度来信接口。
 */
@Module({
  imports: [
    ChatModule,
    ContactsModule,
    IdentityModule,
    CharactersModule,
    PushModule,
    RealtimeModule,
  ],
  controllers: [RecapController, AnnualLetterController],
  providers: [AnnualLetterService, RecapService],
})
export class RecapModule {}
