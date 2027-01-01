/** 私有 HTTPS 只走只读挂载目录里的 Unix 套接字。不走 DNS，不信任系统以外的全局根，不允许跳转。 */
import { request } from 'node:https';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { FREE_GATEWAY_BASE, isFreeGateway } from '../domain/free-route.js';

type Endpoint = '/models' | '/chat/completions' | '/search';
type Options = {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  redirect: 'manual';
};
const host = new URL(FREE_GATEWAY_BASE).hostname;
const root = '/run/weiban/free-chat';

export async function upstreamRequest(
  base: string,
  path: Endpoint,
  init: Options,
  dispatched?: () => void,
): Promise<Response> {
  if (!isFreeGateway(base)) {
    if (new URL(base).hostname === host || path === '/search')
      throw new Error('Private endpoint required');
    const response = fetch(base.replace(/\/+$/u, '') + path, init);
    dispatched?.();
    return response;
  }
  if ((path === '/models') !== (init.method === 'GET')) throw new Error('Invalid method');
  const ca = await readFile(root + '/server.crt');
  init.signal.throwIfAborted();
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      {
        protocol: 'https:',
        method: init.method,
        hostname: host,
        servername: host,
        ca,
        socketPath: root + '/relay.sock',
        path: '/v1' + path,
        agent: false,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        signal: init.signal,
        headers: {
          ...init.headers,
          Host: host,
          ...(init.body !== undefined ? { 'Content-Length': Buffer.byteLength(init.body) } : {}),
        },
      },
      (res) => {
        const code = res.statusCode ?? 502;
        if (code < 200 || code >= 300) {
          res.destroy();
          resolve(new Response(null, { status: code >= 400 && code <= 599 ? code : 502 }));
          return;
        }
        if (code !== 200) {
          res.destroy();
          resolve(new Response(null, { status: 502 }));
          return;
        }
        resolve(
          new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
            status: 200,
            headers: { 'content-type': res.headers['content-type'] ?? 'application/json' },
          }),
        );
      },
    );
    req.on('error', () => reject(new Error('Private upstream unavailable')));
    req.end(init.body);
    dispatched?.();
  });
}
