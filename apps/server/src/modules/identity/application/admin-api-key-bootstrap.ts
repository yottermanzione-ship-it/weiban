/**
 * 生产启动时登记价目表只读凭证（不改数据库结构）。
 *
 * 这把凭证只用于 Muse 读当前生效价目表；库里存 SHA-256，明文由操作者离线保管。
 * 只在 NODE_ENV=production 运行，重复启动不会重复插入，也不会复活已作废的 key。
 */
import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { APP_CONFIG, LOGGER, type AppConfig, type Logger } from '../../../platform/index.js';
import { AdminApiKeyService } from './admin-api-keys.js';

@Injectable()
export class AdminApiKeyBootstrap implements OnApplicationBootstrap {
  constructor(
    @Inject(AdminApiKeyService) private readonly keys: AdminApiKeyService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.config.nodeEnv !== 'production') return;
    try {
      const result = await this.keys.ensurePriceReadKey();
      if (result === 'created') this.logger.info('价格只读凭证已登记');
      if (result === 'no-admin') this.logger.warn('价格只读凭证未登记：没有有效管理员');
    } catch (error) {
      // 登记失败不阻断启动；下次启动会重试，接口仍可由管理员会话访问。
      this.logger.warn({ err: error }, '价格只读凭证登记失败');
    }
  }
}
