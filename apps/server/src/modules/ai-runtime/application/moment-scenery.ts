import { createHash } from 'node:crypto';

/** Old profiles defaulted to 22% without an image-generation model, including zero/invalid ratios. */
export function publicMomentImageRatio(profile: unknown): number {
  if (!profile || typeof profile !== 'object' || !('image_ratio' in profile)) return 0.22;
  const value = Number(profile.image_ratio);
  return Number.isFinite(value) && value > 0 ? Math.min(value, 0.3) : 0.22;
}

/** One reproducible draw for the role and Shanghai date, independent of the recipient and model. */
export function publicMomentPhotoDraw(characterId: string, date: string) {
  const digest = createHash('sha256').update(`public-moment:${characterId}:${date}`).digest();
  return { chance: digest.readUInt32BE(0) / 0x1_0000_0000, index: digest.readUInt32BE(4) };
}
