import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { type PersonalVoice } from '@weiban/contracts';
import {
  AppError,
  CLOCK,
  DATABASE,
  ENVELOPE_CRYPTO,
  newId,
  type Clock,
  type Database,
  type DbTx,
  type EnvelopeCrypto,
} from '../../../platform/index.js';
import { personalVoices as table } from '../infra/db/schema.js';
import {
  personalVoiceEncoderReady,
  encodePersonalVoice,
  MAX_PERSONAL_MP3,
} from '../infra/personal-voice-encoder.js';

const scope = (userId: string, characterId: string) =>
  and(eq(table.userId, userId), eq(table.characterId, characterId));
// 保存时已经确认授权。只有固定短句试听允许使用未选中的样本。
type VoiceUse = 'message' | 'preview';
const allowedSample = (userId: string, characterId: string, voiceId: string, use: VoiceUse) =>
  and(
    scope(userId, characterId),
    eq(table.id, voiceId),
    use === 'preview' ? undefined : eq(table.selected, true),
  );
const meta = {
  voiceId: table.id,
  sizeBytes: table.sizeBytes,
  durationMs: table.durationMs,
  createdAt: table.createdAt,
};
const context = (characterId: string, voiceId: string) =>
  'personal-voice:' + characterId + ':' + voiceId;

@Injectable()
export class PersonalVoiceStore {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENVELOPE_CRYPTO) private readonly crypto: EnvelopeCrypto,
  ) {}
  ready() {
    return personalVoiceEncoderReady();
  }
  encode(bytes: Buffer) {
    return encodePersonalVoice(bytes);
  }
  async info(userId: string, characterId: string, tx?: DbTx): Promise<PersonalVoice | null> {
    const [v] = await (tx?.db ?? this.db.db)
      .select(meta)
      .from(table)
      .where(scope(userId, characterId));
    return v ? { ...v, createdAt: v.createdAt.toISOString() } : null;
  }
  async add(
    tx: DbTx,
    userId: string,
    characterId: string,
    input: Awaited<ReturnType<typeof encodePersonalVoice>>,
  ): Promise<PersonalVoice> {
    const id = newId();
    const sampleCiphertext = Buffer.from(
      await this.crypto.seal(userId, context(characterId, id), input.bytes, tx),
    );
    const [v] = await tx.db
      .insert(table)
      .values({
        id,
        userId,
        characterId,
        durationMs: input.durationMs,
        sizeBytes: input.bytes.length,
        sampleCiphertext,
        createdAt: this.clock.now(),
      })
      .onConflictDoNothing()
      .returning(meta);
    if (!v) throw new AppError('conflict', '每个角色只能保存一个专属音色，请先删除旧音色');
    return { ...v, createdAt: v.createdAt.toISOString() };
  }
  /** 只有在陪伴设置中显式选中才能用于语音消息，切到别的音色后拒绝迟到请求。 */
  async select(tx: DbTx, userId: string, characterId: string, voiceId: string | null) {
    const v = await this.info(userId, characterId, tx);
    if (!v) return false;
    await tx.db
      .update(table)
      .set({ selected: v.voiceId === voiceId })
      .where(and(scope(userId, characterId), eq(table.id, v.voiceId)));
    return v.voiceId === voiceId;
  }
  async selected(userId: string, characterId: string, voiceId: string) {
    const [v] = await this.db.db
      .select({ id: table.id })
      .from(table)
      .where(allowedSample(userId, characterId, voiceId, 'message'));
    return !!v;
  }
  /** 与切换、删除、彻底重置、注销争用同一条记录，锁一直持有到请求已经发起。 */
  async lockForSpeech(
    tx: DbTx,
    userId: string,
    characterId: string,
    voiceId: string,
    use: VoiceUse = 'message',
  ) {
    const [row] = await tx.db
      .select({ id: table.id })
      .from(table)
      .where(allowedSample(userId, characterId, voiceId, use))
      .for('share');
    return !!row;
  }
  async readForSpeech(
    userId: string,
    characterId: string,
    voiceId: string,
    use: VoiceUse = 'message',
  ) {
    const [v] = await this.db.db
      .select({ cipher: table.sampleCiphertext, size: table.sizeBytes })
      .from(table)
      .where(allowedSample(userId, characterId, voiceId, use));
    if (!v) return null;
    const bytes = await this.crypto.open(userId, context(characterId, voiceId), v.cipher);
    if (bytes.byteLength === v.size && bytes.byteLength <= MAX_PERSONAL_MP3) return bytes;
    bytes.fill(0);
    return null;
  }
  async remove(tx: DbTx, userId: string, characterId: string, voiceId?: string) {
    await tx.db
      .delete(table)
      .where(and(scope(userId, characterId), voiceId ? eq(table.id, voiceId) : undefined));
  }
}
