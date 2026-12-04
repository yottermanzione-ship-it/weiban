import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MEDIA_LINK_TTL_MS, MediaEndpoints } from '@weiban/contracts';
import { ensureScope, preloadAvatar } from '../src/features/avatar-cache.js';

const { ownerKey, metadata } = vi.hoisted(() => ({ ownerKey: vi.fn(), metadata: vi.fn() }));
vi.mock('../src/data/client.js', () => ({ api: { ownerKey, call: metadata } }));
vi.mock('../src/data/runtime-logs.js', () => ({
  runtimeLogs: { captureResourceFailure: vi.fn() },
}));

const origin = 'https://media.test';
const now = Date.parse('2026-12-04T02:00:00Z');
const mediaId = '20000000-0000-4000-8000-000000000084';
const seed = 1204;
const margin = 30_000;
const signed = (id: string, token: string, remaining?: number, base = origin) =>
  `${base}/api/v1/media/${id}/content?token=${token}${remaining === undefined ? '' : `#expires=${now + remaining}`}`;
const renewed = signed(mediaId, 'renewed', MEDIA_LINK_TTL_MS);
const pictureBytes = vi.fn<typeof fetch>(async () => new Response('synthetic image bytes'));

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.stubGlobal('window', { location: new URL(origin) });
  vi.stubGlobal('fetch', pictureBytes);
  metadata.mockResolvedValue({
    url: renewed,
    urlExpiresAt: new Date(now + MEDIA_LINK_TTL_MS).toISOString(),
    mimeType: 'image/png',
  });
});

afterEach(() => {
  ownerKey.mockReturnValue('cleanup');
  ensureScope();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function checkTransfer(hint: string, reuseHint: boolean, witness: string) {
  ownerKey.mockReturnValue(witness);
  metadata.mockClear();
  pictureBytes.mockClear();
  expect(await preloadAvatar(mediaId, hint), witness).toBe(true);
  expect(
    pictureBytes.mock.calls.map(([url]) => url),
    witness,
  ).toEqual([reuseHint ? hint : renewed]);
  expect(metadata.mock.calls, witness).toEqual(
    reuseHint ? [] : [[MediaEndpoints.getMedia, { params: { mediaId }, networkOnly: true }]],
  );
}

it('头像仅使用可信时间区间内的已有签名，其余先取新签名再下载一次', async () => {
  // Every class has a minimal boundary witness plus generated values throughout its range.
  const spans = [
    { edge: margin, width: -1_000_000, reuse: false },
    { edge: margin + 1, width: MEDIA_LINK_TTL_MS - margin - 1, reuse: true },
    { edge: MEDIA_LINK_TTL_MS, width: 0, reuse: true },
    { edge: MEDIA_LINK_TTL_MS + 1, width: 1_000_000, reuse: false },
  ];
  let state = seed;
  for (const [band, { edge, width, reuse }] of spans.entries()) {
    for (let trial = 0; trial < (width === 0 ? 1 : 24); trial++) {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      const adjustment = trial === 0 ? 0 : Math.sign(width) * (state % Math.abs(width));
      const remaining = edge + adjustment;
      await checkTransfer(
        signed(mediaId, 'cached', remaining),
        reuse,
        `seed=${seed}, band=${band}, trial=${trial}, remaining=${remaining}ms`,
      );
    }
  }
  await checkTransfer(signed(mediaId, 'legacy'), false, 'legacy signature with no deadline');
});

it('签名有效期充足时，仍需同时匹配媒体编号和当前站点', async () => {
  let state = seed;
  for (let trial = 0; trial < 24; trial++) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const remaining = margin + 1 + (state % (MEDIA_LINK_TTL_MS - margin));
    const otherId = `${mediaId.slice(0, 24)}${String(trial).padStart(12, '0')}`;
    for (const [id, base, reuse] of [
      [otherId, origin, false],
      [mediaId, 'https://elsewhere.test', false],
      [mediaId, origin, true],
    ] as const) {
      await checkTransfer(
        signed(id, 'cached', remaining, base),
        reuse,
        `seed=${seed}, trial=${trial}, matchingId=${id === mediaId}, sameOrigin=${base === origin}`,
      );
    }
  }
});
