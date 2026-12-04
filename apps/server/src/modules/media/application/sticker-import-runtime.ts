import type {
  AppConfig,
  AuditLog,
  Clock,
  Database,
  EnvelopeCrypto,
} from '../../../platform/index.js';
import { MediaAssetService } from './assets.js';
import { createImportMediaService } from './import-runtime.js';
import { StickerAssetImporter, StickerImportError } from './sticker-asset-importer.js';

export function createStickerAssetImporter(input: {
  database: Database;
  config: AppConfig;
  clock: Clock;
  crypto: EnvelopeCrypto;
  audit: AuditLog;
  apply: boolean;
  activeAdmin: (id: string) => Promise<boolean>;
}): StickerAssetImporter {
  const { database, config, clock, crypto, audit, apply, activeAdmin } = input;
  const media = createImportMediaService(
    { database, config, clock, crypto, audit, apply },
    StickerImportError,
  );
  return new StickerAssetImporter(
    database,
    media,
    new MediaAssetService(database, clock, audit, media),
    activeAdmin,
  );
}
