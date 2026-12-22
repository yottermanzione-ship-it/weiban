import { MomentsEndpoints, type MomentsPost } from '@weiban/contracts';
import { api } from '../data/client.js';

export type PostPage = { items: MomentsPost[]; nextCursor: string | null };

/**
 * U8：朋友圈首页第一页的内存快照（按账号）。切回朋友圈先画上次那页、后台静默刷新，
 * 不再每次先出骨架屏；启动页预加载也写这里。
 */
export const firstPages = new Map<string, PostPage>();
export const FEED_CACHE = 'feed';
export function updateFeedSnapshot(
  owner: ReturnType<typeof api.ownerKey>,
  id: string,
  post: MomentsPost | null,
) {
  const key = `${owner}|${FEED_CACHE}`;
  const page = firstPages.get(key);
  if (!page || api.ownerKey() !== owner || !page.items.some((p) => p.postId === id)) return;
  const items = post
    ? page.items.map((p) => (p.postId === id ? post : p))
    : page.items.filter((p) => p.postId !== id);
  firstPages.set(key, { ...page, items });
}
export const feedRequest = (cursor: string | undefined) =>
  api.call(MomentsEndpoints.listFeed, { query: { cursor, limit: 10 }, networkOnly: true });

/** 启动页预加载：取朋友圈第一页放进内存快照。 */
export async function preloadMomentsFeed(): Promise<void> {
  const owner = api.ownerKey();
  const key = `${owner}|${FEED_CACHE}`;
  const prior = firstPages.get(key);
  const page = await feedRequest(undefined);
  if (api.ownerKey() === owner && firstPages.get(key) === prior) firstPages.set(key, page);
}
