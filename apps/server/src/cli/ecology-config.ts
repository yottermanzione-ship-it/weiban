/** 只读查看角色生态状态。调用示例：node dist/ecology-config.js --admin <用户名>。 */
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module.js';
import { EcologySettingsService } from '../modules/ai-runtime/index.js';
import { IdentityCommands } from '../modules/identity/index.js';
import { loadLocalEnv } from '../platform/config/local-env.js';
import { NestPinoLogger } from '../platform/logging/nest-logger.js';
import { createLogger, loadConfig } from '../platform/index.js';

function fail(message: string): never {
  process.stderr.write(`${JSON.stringify({ ok: false, code: message })}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((a) => a !== '--');
  const read = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const adminName = read('--admin');
  if (!adminName || args.length !== 2 || args[0] !== '--admin')
    fail('SUPPORTED_ARGUMENTS: --admin <username>');
  loadLocalEnv();
  const config = loadConfig();
  const logger = createLogger({ level: 'warn' });
  const app = await NestFactory.createApplicationContext(
    AppModule.forRoot({ config, logger, background: false }),
    { logger: new NestPinoLogger(logger) },
  );
  try {
    const identity = app.get(IdentityCommands, { strict: false });
    const settings = app.get(EcologySettingsService, { strict: false });
    const adminId = await identity.findAdminId(adminName);
    const before = await settings.adminOverview(adminId);
    const out: Record<string, unknown> = {
      decisionSource: 'role_chat',
      wakeFeaturesReady: before.decisionModelReady,
      warnings: before.warnings,
      runsLast24h: before.last24h.runs,
    };
    process.stdout.write(`${JSON.stringify({ ok: true, ...out })}\n`);
  } finally {
    await app.close();
  }
}

main().catch((error: unknown) => {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code: unknown }).code)
      : 'ECOLOGY_CONFIG_FAILED';
  process.stderr.write(`${JSON.stringify({ ok: false, code })}\n`);
  process.exitCode = 1;
});
