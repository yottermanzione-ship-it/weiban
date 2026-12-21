import { listOf, type Row } from './ops';

// 与连通性、限流和冷却状态分开。账号启停只允许提交明确的 enabled。
export function upstreamMatches(original: Row, next: Row, enabled: boolean) {
  return (
    !!original.upstreamId &&
    !!original.name &&
    !original.deletedAt &&
    !next.deletedAt &&
    next.enabled === enabled &&
    ['upstreamId', 'name', 'provider', 'kind', 'maskedKey', 'baseUrl', 'createdAt'].every(
      (k) => next[k] === original[k],
    )
  );
}

export function upstreamFromPage(row: Row, page: Row, enabled: boolean) {
  const accounts = listOf(page.items).filter((a) => a.upstreamId === row.upstreamId);
  const current = accounts[0];
  if (accounts.length !== 1 || !current || !upstreamMatches(row, current, enabled))
    throw Error('上游账号信息或启用状态已变化，请刷新后再核对。');
  return current;
}
