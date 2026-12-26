import { useEffect } from 'react';
import { GrowthCardEndpoints } from '@weiban/contracts';
import { useRemote } from './use-remote.js';
import { useUpdates } from './updates.js';
import { useSeenRecord } from './seen.js';

type CardSeen = Record<string, number>;

/** 卡册宫格 / 总览红点：某角色已收集张数比上次查看时多。 */
export function useCardsDot() {
  const albums = useRemote(GrowthCardEndpoints.listAlbums);
  const [seen, save] = useSeenRecord<CardSeen>('cards');
  const { refresh } = albums;
  useUpdates((update) => {
    if (
      update.type === 'data.changed' &&
      (update.data as { section?: string })?.section === 'cards'
    )
      refresh();
  });
  const items = albums.data?.items;
  useEffect(() => {
    if (items && seen === null)
      save(
        (latest) =>
          latest ?? Object.fromEntries(items.map((a) => [a.characterId, a.obtainedCount])),
      );
  }, [items, seen, save]);
  const isNew = (characterId: string, count: number) =>
    seen !== null && count > (seen[characterId] ?? 0);
  return {
    albums,
    isNew,
    any: !!items?.some((a) => isNew(a.characterId, a.obtainedCount)),
    markSeen: (characterId: string, count: number) => {
      if (seen !== null && (seen[characterId] ?? 0) !== count)
        save((latest) => ({ ...latest, [characterId]: count }));
    },
  };
}
