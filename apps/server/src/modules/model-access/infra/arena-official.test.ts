import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fetchArenaOfficial, fetchOfficialFile } from './arena-official.js';
import { fromArenaRows, type DatasetFetch } from './arena-dataset.js';

const sha = '2'.repeat(40);
const file = 'text_style_control/latest-00000-of-00001.parquet';
const body = 'PAR1xxxxPAR1';
const sum = createHash('sha256').update(body).digest('hex');
const cdn = 'https://us.aws.cdn.hf.co/xet-bridge-us/' + 'a'.repeat(24) + '/' + '2'.repeat(64);
const meta = {
  id: 'lmarena-ai/leaderboard-dataset',
  sha,
  siblings: [{ rfilename: file, size: 12, lfs: { size: 12, sha256: sum } }],
};
const redirect = (to: string) =>
  new Response(null, {
    status: 302,
    headers: { location: to, 'x-repo-commit': sha, 'x-linked-size': '12' },
  });
const row = {
  category: 'overall',
  model_name: 'Model',
  rank: 1n,
  vote_count: 83,
  organization: 'Org',
  rating: 123,
  rating_lower: 120,
  rating_upper: 128,
  leaderboard_publish_date: '2026-12-20',
};

describe('Arena 官方原文件', () => {
  it('只在首页明确暂未就绪时切同一数据集，固定版本及路径，错误不泄漏临时地址', async () => {
    const seen: string[] = [];
    const request: DatasetFetch = async (url, options) => {
      seen.push(url);
      expect(options.redirect).toEqual('manual');
      if (seen.length === 1)
        return new Response('', {
          status: 503,
          headers: { 'x-error-code': 'ResponseNotReady', 'retry-after': '120' },
        });
      expect(options.credentials).toBe('omit');
      if (seen.length === 2) return Response.json(meta);
      if (seen.length === 3) return redirect(cdn + '?signature=PRIVATE');
      return new Response('not-original');
    };
    const result = await fetchArenaOfficial(request).catch((err: Error) => err.message);
    expect(result).toContain('摘要或大小不符');
    expect(result).not.toContain('PRIVATE');
    expect(seen.slice(1)).toEqual([
      'https://huggingface.co/api/datasets/lmarena-ai/leaderboard-dataset?blobs=true',
      'https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset/resolve/' + sha + '/' + file,
      cdn + '?signature=PRIVATE',
    ]);
  });
  it.each([403, 404, 503])('普通 %i 不触发备用下载', async (status) => {
    let calls = 0;
    await expect(
      fetchArenaOfficial(async () => {
        calls++;
        return new Response('', { status, headers: { 'retry-after': '3600' } });
      }),
    ).rejects.toThrow('HTTP ' + status);
    expect(calls).toBe(1);
  });
  it.each([
    cdn.replace('https', 'http'),
    cdn.replace('cdn.hf.co', 'cdn.hf.co.invalid'),
    cdn.replace('https://', 'https://x@'),
    cdn + '/extra',
    cdn.replace('xet-bridge-us', 'anything'),
    cdn.replace('.co/', '.co:8443/'),
  ])('拒绝无关跳转 %s', async (location) => {
    let hits = 0;
    await expect(
      fetchOfficialFile(async () => (++hits === 1 ? Response.json(meta) : redirect(location))),
    ).rejects.toThrow('下载目标');
    expect(hits).toBe(2);
  });
  it('不转发第二次跳转，不接受无摘要、错分片或超大文件', async () => {
    let hits = 0;
    await expect(
      fetchOfficialFile(async () => (++hits === 1 ? Response.json(meta) : redirect(cdn))),
    ).rejects.toThrow('HTTP 302');
    expect(hits).toBe(3);
    for (const value of [
      { ...meta, sha: '../traversal' },
      { ...meta, id: 'other' },
      { ...meta, siblings: [...meta.siblings, ...meta.siblings] },
      {
        ...meta,
        siblings: [{ rfilename: file, size: 9999999, lfs: { sha256: sum, size: 9999999 } }],
      },
    ]) {
      let n = 0;
      await expect(
        fetchOfficialFile(async () => {
          n++;
          return Response.json(value);
        }),
      ).rejects.toThrow();
      expect(n).toBe(1);
    }
  });
  it('中止时不继续下载，内容校验通过仍拒绝坏文件', async () => {
    const c = new AbortController();
    let hits = 0;
    await expect(
      fetchOfficialFile(
        async () => {
          hits++;
          c.abort();
          return Response.json(meta);
        },
        undefined,
        c.signal,
      ),
    ).rejects.toThrow('超时');
    expect(hits).toBe(1);
    let n = 0;
    await expect(
      fetchOfficialFile(async () => (++n === 1 ? Response.json(meta) : new Response(body))),
    ).rejects.toThrow('解析失败');
  });
  it('和普通分页共用同一完整性规则，不能因补齐新表改变显示口径', () => {
    const v = fromArenaRows([row, { ...row, rank: 2n }, { ...row, category: 'unranked' }], sha);
    expect(v.totalRows).toBe(3);
    expect(v.entries.map((e) => e.rank)).toEqual([1, 2]);
    expect(() => fromArenaRows([row, row], sha)).toThrow('重复');
    expect(() =>
      fromArenaRows(
        [row, { ...row, category: 'other', leaderboard_publish_date: '2025-01-01' }],
        sha,
      ),
    ).toThrow('混合');
    for (const r of [
      { ...row, rank: 0n },
      { ...row, vote_count: BigInt(Number.MAX_SAFE_INTEGER) + 2n },
      { ...row, category: 'other' },
      { ...row, rating: 110 },
    ]) {
      expect(() => fromArenaRows([r], sha)).toThrow();
    }
  });
});
