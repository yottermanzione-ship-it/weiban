import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import type { RequestOptions } from 'node:https';
import { beforeEach, expect, it, vi } from 'vitest';

const network = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock('node:dns/promises', async (original) => ({
  ...(await original<typeof import('node:dns/promises')>()),
  lookup: network.lookup,
}));
vi.mock('node:https', async (original) => ({
  ...(await original<typeof import('node:https')>()),
  request: network.request,
}));
import { LinkPreviewService } from './link-preview.js';
import { TestClock } from '../../../platform/index.js';

const imageUrl = 'https://wx1.sinaimg.cn/large/example.jpg';
const secondImageUrl = 'https://wx2.sinaimg.cn/large/example.jpg';
const referer = 'https://s.weibo.com/';
let redirect: string | undefined;

beforeEach(() => {
  redirect = undefined;
  network.lookup.mockReset().mockResolvedValue([{ address: '1.1.1.1', family: 4 }]);
  network.request
    .mockReset()
    .mockImplementation(
      (url: URL, options: RequestOptions, reply: (response: IncomingMessage) => void) => {
        const request = Object.assign(new EventEmitter(), {
          end() {
            queueMicrotask(() => {
              const target = url.href === imageUrl ? redirect : undefined;
              const isImage = url.hostname.endsWith('.sinaimg.cn');
              const hasReferer = (options.headers as Record<string, string>).Referer === referer;
              const statusCode = target ? 302 : isImage && !hasReferer ? 403 : 200;
              const response = Object.assign(Readable.from([Buffer.from('fixture')]), {
                statusCode,
                headers: {
                  'content-type': isImage ? 'image/jpeg' : 'text/html',
                  ...(target ? { location: target } : {}),
                },
              });
              reply(response as IncomingMessage);
            });
            return request;
          },
          destroy(error: Error) {
            request.emit('error', error);
            return request;
          },
        });
        return request;
      },
    );
});

const service = () => new LinkPreviewService(null!, new TestClock());

it('a Weibo image request sends the fixed Referer across accepted image redirects with pinned public DNS', async () => {
  redirect = secondImageUrl;
  const result = await service().safeFetch(imageUrl, 1024, 'weibo-image');
  expect(result).toMatchObject({ status: 200, finalUrl: new URL(secondImageUrl) });
  expect(network.request).toHaveBeenCalledTimes(2);
  for (const [, options] of network.request.mock.calls) {
    expect(options.headers.Referer).toBe(referer);
    expect(options.headers.Authorization).toBeUndefined();
    expect(options.headers.Cookie).toBeUndefined();
    expect(options.timeout).toBe(6000);
    const pinned = vi.fn();
    options.lookup('ignored.example', {}, pinned);
    expect(pinned).toHaveBeenCalledWith(null, '1.1.1.1', 4);
  }
});

it('ordinary preview and image fetching do not receive the Weibo header', async () => {
  const ordinary = await service().safeFetch('https://example.com/page', 1024);
  expect(ordinary?.status).toBe(200);
  expect(network.request.mock.calls[0]?.[1].headers).not.toHaveProperty('Referer');
  const image = await service().safeFetch(imageUrl, 1024);
  expect(image?.status).toBe(403);
  expect(network.request.mock.calls[1]?.[1].headers).not.toHaveProperty('Referer');
});

it.each([
  'https://example.com/image.jpg',
  'https://sinaimg.cn.example.com/image.jpg',
  'http://wx2.sinaimg.cn/large/example.jpg',
  'https://name:password@wx2.sinaimg.cn/large/example.jpg',
  'https://wx2.sinaimg.cn:8443/large/example.jpg',
  'https://m.weibo.cn/detail/12345',
])('does not follow a Weibo-image redirect to %s', async (target) => {
  redirect = target;
  expect(await service().safeFetch(imageUrl, 1024, 'weibo-image')).toBeNull();
  expect(network.request).toHaveBeenCalledTimes(1);
  expect(network.lookup).toHaveBeenCalledTimes(1);
});

it('retains private-address rejection for the permitted image domain', async () => {
  network.lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
  expect(await service().safeFetch(imageUrl, 1024, 'weibo-image')).toBeNull();
  expect(network.request).not.toHaveBeenCalled();
});

it('reports a diagnostic reason instead of only null', async () => {
  expect(
    await service().safeFetchDetailed(
      'http://wx1.sinaimg.cn/large/example.jpg',
      1024,
      'weibo-image',
    ),
  ).toMatchObject({ result: null, error: 'url_not_allowed' });
  network.lookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
  expect(await service().safeFetchDetailed(imageUrl, 1024, 'weibo-image')).toMatchObject({
    result: null,
    error: 'address_unavailable',
  });
});

it('prefers a public IPv4 address when DNS returns IPv6 first', async () => {
  network.lookup.mockResolvedValue([
    { address: '2606:4700:4700::1111', family: 6 },
    { address: '1.1.1.1', family: 4 },
  ]);
  await service().safeFetch(imageUrl, 1024, 'weibo-image');
  const pinned = vi.fn();
  network.request.mock.calls[0]![1].lookup('ignored.example', {}, pinned);
  expect(pinned).toHaveBeenCalledWith(null, '1.1.1.1', 4);
  const allPinned = vi.fn();
  network.request.mock.calls[0]![1].lookup('ignored.example', { all: true }, allPinned);
  expect(allPinned).toHaveBeenCalledWith(null, [{ address: '1.1.1.1', family: 4 }]);
});

it('retains ordinary preview redirects without a Weibo header', async () => {
  redirect = 'https://example.com/landing';
  const result = await service().safeFetch(imageUrl, 1024);
  expect(result).toMatchObject({ status: 200, finalUrl: new URL(redirect) });
  expect(network.request).toHaveBeenCalledTimes(2);
  for (const [, options] of network.request.mock.calls)
    expect(options.headers).not.toHaveProperty('Referer');
});
