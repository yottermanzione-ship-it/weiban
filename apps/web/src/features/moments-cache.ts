import { MomentsEndpoints, type MomentsPost } from '@weiban/contracts';
import { api } from '../data/client.js';

export type PostPage = { items: MomentsPost[]; nextCursor: string | null };

/**
 * U8：朋友圈首页第一页的内存快照（按账号）。切回朋友圈先画上次那页、后台静默刷新，
 * 不再每次先出骨架屏；启动页预加载也写这里。
 */
export const firstPages = new Map<string, PostPage>();
export const FEED_CACHE = 'feed';
export const feedRequest = (cursor: string | undefined) =>
  api.call(MomentsEndpoints.listFeed, { query: { cursor, limit: 10 }, networkOnly: true });

/** 启动页预加载：取朋友圈第一页放进内存快照。 */
export async function preloadMomentsFeed(): Promise<void> {
  const owner = api.ownerKey();
  const page = await feedRequest(undefined);
  if (api.ownerKey() === owner) firstPages.set(`${owner}|${FEED_CACHE}`, page);
}
