import { get } from 'node:http';

// 只检查本机 IPC，不携带号码，也不触发供应商调用。
get(
  {
    socketPath: '/ipc/relay.sock',
    path: '/ready',
    agent: false,
    signal: AbortSignal.timeout(3000),
  },
  (response) => {
    response.resume();
    response.on('error', () => process.exit(1));
    response.on('end', () =>
      process.exit(response.complete && response.statusCode === 200 ? 0 : 1),
    );
  },
).on('error', () => process.exit(1));
