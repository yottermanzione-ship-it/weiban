import { BillingModule } from '../billing/index.js';
import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/index.js';
import { RealtimeModule } from '../realtime/index.js';
import { MediaModule } from '../media/index.js';
import { ChatAdminService } from './application/admin.js';
import { ChatParticipantService } from './application/participant.js';
import { ChatReadService } from './application/read.js';
import { ChatUserService } from './application/user.js';
import { ChatWriteService } from './application/write.js';
import { ChatForwardService } from './application/forward.js';
import { ChatStore } from './application/store.js';
import { ChatLifecycle } from './application/lifecycle.js';
import { ChatController } from './http/chat.controller.js';
import { ChatActionController, ChatGroupController } from './http/groups.controller.js';
import { ChatActionService } from './application/actions.js';
import { ChatGroupService } from './application/groups.js';
import { ChatSearchService } from './application/search.js';
import { ChatSearchController } from './http/search.controller.js';
import { ChatChargeService } from './application/charges.js';
import { ChatChargeController } from './http/charges.controller.js';
import { ChatRecapService } from './application/recap-stats.js';
import {
  CHAT_ADMIN_PORT,
  CHAT_PARTICIPANT_PORT,
  CHAT_READ_PORT,
  CHAT_REPLY_TRIGGER_READ_PORT,
  CHAT_NOTIFICATION_READ_PORT,
  CHAT_USER_PORT,
  CHAT_GROUP_ADMIN_PORT,
  CHAT_GROUP_READ_PORT,
  CHAT_RECAP_READ_PORT,
} from './tokens.js';
@Module({
  imports: [IdentityModule, RealtimeModule, MediaModule, BillingModule],
  controllers: [
    ChatSearchController,
    ChatController,
    ChatGroupController,
    ChatActionController,
    ChatChargeController,
  ],
  providers: [
    ChatChargeService,
    ChatSearchService,
    ChatAdminService,
    ChatParticipantService,
    ChatReadService,
    ChatUserService,
    ChatWriteService,
    ChatForwardService,
    ChatStore,
    ChatLifecycle,
    ChatGroupService,
    ChatActionService,
    ChatRecapService,
    { provide: CHAT_GROUP_ADMIN_PORT, useExisting: ChatGroupService },
    { provide: CHAT_GROUP_READ_PORT, useExisting: ChatGroupService },
    { provide: CHAT_ADMIN_PORT, useExisting: ChatAdminService },
    { provide: CHAT_PARTICIPANT_PORT, useExisting: ChatParticipantService },
    { provide: CHAT_READ_PORT, useExisting: ChatReadService },
    { provide: CHAT_REPLY_TRIGGER_READ_PORT, useExisting: ChatReadService },
    { provide: CHAT_NOTIFICATION_READ_PORT, useExisting: ChatReadService },
    { provide: CHAT_USER_PORT, useExisting: ChatUserService },
    { provide: CHAT_RECAP_READ_PORT, useExisting: ChatRecapService },
  ],
  exports: [
    CHAT_ADMIN_PORT,
    CHAT_PARTICIPANT_PORT,
    CHAT_READ_PORT,
    CHAT_REPLY_TRIGGER_READ_PORT,
    CHAT_USER_PORT,
    CHAT_NOTIFICATION_READ_PORT,
    CHAT_GROUP_ADMIN_PORT,
    CHAT_GROUP_READ_PORT,
    CHAT_RECAP_READ_PORT,
  ],
})
export class ChatModule {}
