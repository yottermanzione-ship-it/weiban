import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DATABASE, type Database, type DbTx } from '../../../platform/index.js';
import { pets } from '../infra/db/schema.js';

export interface GrowthPetVisitReadPort {
  getActivePetForVisit(
    userId: string,
    characterId: string,
    tx?: DbTx,
  ): Promise<{ petId: string; name: string } | null>;
}

@Injectable()
export class PetVisitReadService implements GrowthPetVisitReadPort {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async getActivePetForVisit(userId: string, characterId: string, tx?: DbTx) {
    const pet = (tx?.db ?? this.db.db)
      .select({ petId: pets.id, name: pets.name })
      .from(pets)
      .where(
        and(eq(pets.userId, userId), eq(pets.characterId, characterId), eq(pets.status, 'active')),
      )
      .limit(1);
    // 发邀请时已锁会话；宠物改名也会写会话消息。碰到宠物正在更新就跳过这次邀请。
    const [row] = await (tx ? pet.for('share', { skipLocked: true }) : pet);
    return row ?? null;
  }
}
