import { request } from 'node:http';

/** 仅走正式站私有套接字。固定目的地，无代理、重定向、重试和响应日志。 */
export function liveSmsRequest(action: 'send' | 'check', token: string, body: string) {
  return new Promise<Response>((resolve, reject) => {
    const req = request(
      {
        socketPath: '/run/weiban/phone/ipc/relay.sock',
        method: 'POST',
        path: '/' + action,
        agent: false,
        signal: AbortSignal.timeout(9000),
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      (res) => {
        const fail = () => reject(new Error('SMS gateway unavailable'));
        res.on('error', fail);
        if (res.statusCode !== 200) {
          res.destroy();
          resolve(new Response(null, { status: res.statusCode === 429 ? 429 : 503 }));
          return;
        }
        const parts: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 128) {
            res.destroy();
            fail();
          } else parts.push(chunk);
        });
        res.on('end', () => {
          if (!res.complete || res.headers['content-type'] !== 'application/json') return fail();
          resolve(new Response(Buffer.concat(parts).toString('utf8')));
        });
      },
    );
    req.on('error', () => reject(new Error('SMS gateway unavailable')));
    req.end(body);
  });
}
