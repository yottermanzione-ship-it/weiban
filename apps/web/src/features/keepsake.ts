import type { GrowthCard } from '@weiban/contracts';
import { landscapeAt, landscapeIndex } from './moment-landscape.js';
type Heading = Pick<GrowthCard, 'kind' | 'title'>;
const milestones = new Map([
  [7, { name: '初寄春风', scene: 19 }],
  [30, { name: '满月来信', scene: 2 }],
  [100, { name: '百日成诗', scene: 14 }],
]);
function standardDay(card: Heading) {
  if (card.kind !== 'anniversary') return;
  const match = /^认识第\s*(\d+)\s*天$/.exec(card.title);
  if (match) return milestones.get(Number(match[1]));
}
export const keepsakeName = (card: Heading) => standardDay(card)?.name ?? card.title;
const stages = new Map([
  ['朋友', 3],
  ['亲密好友', 11],
  ['暧昧', 4],
  ['恋人', 6],
  ['伴侣', 17],
]);
export function keepsakePicture(card: Heading) {
  const selected =
    standardDay(card)?.scene ?? (card.kind === 'familiarity' ? stages.get(card.title) : undefined);
  return landscapeAt(selected ?? landscapeIndex(card.kind + '|' + card.title) % 20);
}
