import { expect, it, vi } from 'vitest';
import { IDBDatabase, IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import {
  emptyClientSyncState,
  type ClientPendingSend,
  AnnouncementEndpoints,
  CharacterEndpoints,
  AuthResponse,
  IdentityEndpoints,
  RegisterRequest,
  MediaEndpoints,
  ClientLogEndpoints,
} from '@weiban/contracts';
import {
  ApiClient,
  ApiFailure,
  IndexedLocalStore,
  yuanToMicros,
  formatMoney,
} from '../src/index.js';
const id = '11111111-1111-4111-8111-111111111111';
function session(username = 'test_user') {
  return AuthResponse.parse({
    user: {
      userId: username === 'test_user' ? id : '22222222-2222-4222-8222-222222222222',
      username,
      role: 'user',
      profileCompleted: false,
      createdAt: '2026-10-05T12:00:00.000Z',
    },
    session: {
      sessionId: id,
      kind: 'app',
      token: 'CANARY-TOKEN-' + username.padEnd(32, 'x'),
      expiresAt: '2027-01-01T00:00:00.000Z',
    },
  });
}
const store = () => new IndexedLocalStore('weiban-test', new IDBFactory());
it('两个连接原子竞争注销权，结束与重试只匹配当前尝试', async () => {
  const factory = new IDBFactory();
  const a = new IndexedLocalStore('weiban-overlap', factory);
  const b = new IndexedLocalStore('weiban-overlap', factory);
  const auth = session();
  await new ApiClient(a).authenticate(auth);
  const owner = { userId: auth.user.userId, sessionId: auth.session.sessionId };
  const attempts = [crypto.randomUUID(), crypto.randomUUID()];
  const claims = await Promise.all(
    [a, b].map((store, index) => store.beginDeletion(owner, attempts[index]!)),
  );
  expect(claims.sort()).toEqual(['pending', 'started']);
  const first = (await a.deletionIntent())!.attempt;
  const second = crypto.randomUUID();
  expect(await b.beginDeletion(owner, second, first)).toBe('pending');
  expect(await a.updateDeletion(first, { active: false })).toBe(true);
  expect(await b.beginDeletion(owner, second)).toBe('pending');
  expect(await b.beginDeletion(owner, second, first)).toBe('started');
  expect(await a.updateDeletion(first, null)).toBe(false);
  expect(await a.updateDeletion(first, { active: false })).toBe(false);
  expect(await a.deletionIntent()).toMatchObject({ attempt: second, active: true });
  const legacy = crypto.randomUUID();
  await a.set('account-deletion-intent', {
    ...owner,
    attempt: legacy,
    invalidated: false,
    pushPaused: false,
    cleaned: false,
  });
  expect(await b.deletionIntent()).toMatchObject({ attempt: legacy, active: false });
  expect(await b.beginDeletion(owner, crypto.randomUUID(), legacy)).toBe('started');
});
it('会话清除原子保留必要的注销标记，迟到的同账号旧会话不能再清新草稿', async () => {
  const factory = new IDBFactory();
  const storeA = new IndexedLocalStore('weiban-test', factory);
  const storeB = new IndexedLocalStore('weiban-test', factory);
  const a = new ApiClient(storeA);
  const b = new ApiClient(storeB);
  const old = session();
  const owner = { userId: old.user.userId, sessionId: old.session.sessionId };
  const attempt = crypto.randomUUID();
  await a.authenticate(old);
  await b.restore();
  expect(await storeA.beginDeletion(owner, attempt)).toBe('started');
  expect(await storeA.deletionIntent()).toEqual({
    ...owner,
    attempt,
    invalidated: false,
    pushPaused: false,
    cleaned: false,
    active: true,
  });
  await a.forgetIf(owner);
  expect(await storeB.deletionIntent()).toMatchObject({ ...owner, attempt, invalidated: true });
  expect(await storeB.get('session')).toBeUndefined();

  await a.authenticate({
    ...old,
    session: { ...old.session, sessionId: crypto.randomUUID() },
  });
  await storeA.set('test-draft', '新会话草稿');
  await b.forgetIf(owner);
  expect(await storeB.get('test-draft')).toBe('新会话草稿');
  expect(await storeB.deletionIntent()).toBeUndefined();
});
it('角色预热保留经过的时间，过期、旧格式、未来时间均不会当成刚缓存', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const db = store();
    const profile = {
      characterId: id,
      kind: 'preset',
      name: '小满',
      aliases: ['小满同学'],
      works: [],
      intro: '',
      avatar: {
        image: null,
        display: { supportColors: [], avatarText: null, avatarPattern: 'star', themeColor: null },
      },
      tagline: '',
      tags: [],
      categoryId: null,
      basis: 'fictional',
      added: true,
      birthday: null,
      fanName: null,
      classification: {
        basis: 'fictional',
        realPersonKind: null,
        ageSetting: 'adult',
        childAppearance: false,
        childFeaturesDetected: false,
        derived: {
          isMinor: false,
          adultModeEligible: true,
          romanceAllowed: true,
          portraitPolicy: 'allowed',
          publicStatementGuard: false,
        },
      },
      showPublicSourceNotice: false,
      personaVersion: 1,
      personaUpdatedUnseen: false,
    };
    const endpoint = CharacterEndpoints.getProfile;
    const params = { params: { characterId: id } };
    const fetcher = vi.fn(async () => Response.json(profile));
    const first = new ApiClient(db, fetcher);
    await first.authenticate(session());
    const saved = await first.call(endpoint, params);
    const key = `${id}:GET:/api/v1/characters/${id}`;
    expect(await db.get(key)).toMatchObject({ avatar: profile.avatar });
    async function reopen() {
      const client = new ApiClient(db, fetcher);
      await client.restore();
      return client;
    }
    vi.setSystemTime(Date.now() + 12_345);
    const warm = await reopen();
    await warm.primeMany([[endpoint, params]]);
    expect(warm.peek(endpoint, params)).toMatchObject({ value: saved, ageMs: 12_345 });
    const single = await reopen();
    await expect(single.cached(endpoint, params)).resolves.toEqual(saved);
    expect(single.peek(endpoint, params)?.ageMs).toBe(12_345);
    vi.setSystemTime(Date.now() + 60_000);
    const expired = await reopen();
    await expired.prime(endpoint, params);
    expect(expired.peek(endpoint, params)?.ageMs).toBe(72_345);
    for (const raw of [profile, { ...profile, __weibanFetchedAt: Date.now() + 1 }]) {
      await db.set(key, raw);
      const next = await reopen();
      await next.prime(endpoint, params);
      expect(next.peek(endpoint, params)).toBeUndefined();
      expect(next.peek(endpoint, params, { allowStale: true })?.value).toEqual(saved);
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it('仅已登录普通 GET 写盘，变更请求直接返回且不回读历史响应', async () => {
  const db = store();
  const auth = session();
  const client = new ApiClient(db, async () => Response.json(auth.user));
  await client.authenticate(auth);
  const writes = vi.spyOn(db, 'setAndGet');
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
    const operation = { ...IdentityEndpoints.me, method };
    await expect(client.call(operation)).resolves.toEqual(auth.user);
    await expect(client.cached(operation)).resolves.toBeUndefined();
    expect(client.peek(operation)).toBeUndefined();
  }
  await client.call(IdentityEndpoints.me, { networkOnly: true });
  expect(writes).not.toHaveBeenCalled();
  await client.call(IdentityEndpoints.me);
  expect(writes).toHaveBeenCalledTimes(1);
});
it('旧网页组件没有 URLSearchParams.size 时仍带上查询参数', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(URLSearchParams.prototype, 'size');
  Object.defineProperty(URLSearchParams.prototype, 'size', {
    value: undefined,
    configurable: true,
  });
  try {
    let requested = '';
    const fetcher = vi.fn(async (input: URL | RequestInfo) => {
      requested = String(input);
      return Response.json({ items: [], unreadCount: 0 });
    });
    const client = new ApiClient(store(), fetcher);
    await client.authenticate(session());
    await expect(
      client.call(AnnouncementEndpoints.listAnnouncements, {
        query: { platform: 'android' },
        networkOnly: true,
      }),
    ).resolves.toEqual({ items: [], unreadCount: 0 });
    expect(requested).toBe('/api/v1/announcements?platform=android');
  } finally {
    if (descriptor) Object.defineProperty(URLSearchParams.prototype, 'size', descriptor);
  }
});
it('较旧网页组件没有组合取消接口时，带取消信号的请求仍然发出', async () => {
  const auth = session();
  const fetcher = vi.fn(async () => Response.json(auth.user));
  const client = new ApiClient(store(), fetcher);
  await client.authenticate(auth);
  const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any')!;
  Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
  try {
    await expect(
      client.call(IdentityEndpoints.me, {
        networkOnly: true,
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual(auth.user);
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    Object.defineProperty(AbortSignal, 'any', descriptor);
  }
});
it('运行记录观察器仅收到技术模板；不传正文、令牌，且遥测失败不递归', async () => {
  const observer = vi.fn();
  const client = new ApiClient(store(), async () =>
    Response.json(
      { error: { code: 'internal_error', message: 'CANARY_CHAT', requestId: id } },
      { status: 500, headers: { 'x-request-id': id } },
    ),
  );
  client.observeFailures(observer);
  await client.authenticate(session());
  await expect(client.call(IdentityEndpoints.me, { networkOnly: true })).rejects.toBeInstanceOf(
    ApiFailure,
  );
  expect(observer).toHaveBeenCalledTimes(1);
  expect(observer.mock.calls[0]?.[0]).toEqual({
    route: '/api/v1/me',
    method: 'GET',
    status: 500,
    code: 'server_error',
    durationMs: expect.any(Number),
    requestId: id,
  });
  expect(JSON.stringify(observer.mock.calls)).not.toContain('CANARY');
  await expect(
    client.call(ClientLogEndpoints.report, {
      body: { sessionId: id, appKind: 'web', version: '1.0.0', build: '123', events: [] },
    }),
  ).rejects.toBeInstanceOf(ApiFailure);
  expect(observer).toHaveBeenCalledTimes(1);
});
it('账号观察器在退出和切换时立即获知归属，观察器故障不影响会话', async () => {
  const owners: Array<string | null> = [];
  const client = new ApiClient(store());
  client.observeOwner((id) => {
    owners.push(id);
  });
  await client.restore();
  await client.authenticate(session());
  await client.authenticate(session('another_user'));
  await client.forget();
  expect(owners).toEqual([null, null, id, null, '22222222-2222-4222-8222-222222222222', null]);
  client.observeOwner(() => {
    throw new Error('telemetry only');
  });
  await expect(client.authenticate(session())).resolves.toBeUndefined();
});
it('保留服务器的错误说明和逐项拒绝原因', async () => {
  const details = { rejected: [{ id, reason: 'health_label' }] };
  const client = new ApiClient(store(), async () =>
    Response.json(
      {
        error: {
          code: 'share_content_not_allowed',
          message: '所选内容不能分享',
          requestId: id,
          details,
        },
      },
      { status: 422 },
    ),
  );
  await client.authenticate(session());
  await expect(
    client.call(IdentityEndpoints.getProfile, { networkOnly: true }),
  ).rejects.toMatchObject({
    code: 'share_content_not_allowed',
    message: '所选内容不能分享',
    status: 422,
    details,
  });
});
it('令牌只存本地库；请求头携带，路径不带；响应先落库；断网从本地读', async () => {
  const db = store();
  const auth = session();
  let offline = false;
  let requested = '';
  let headers = new Headers();
  const client = new ApiClient(db, async (url, init) => {
    if (offline) throw new TypeError('offline');
    requested = String(url);
    headers = new Headers(init?.headers);
    return Response.json(auth.user);
  });
  await client.authenticate(auth);
  expect(await client.call(IdentityEndpoints.me)).toEqual(auth.user);
  expect(headers.get('Authorization')).toBe(`Bearer ${auth.session.token}`);
  expect(requested).not.toContain(auth.session.token);
  expect(await client.cached(IdentityEndpoints.me)).toEqual(auth.user);
  offline = true;
  expect(await client.call(IdentityEndpoints.me)).toEqual(auth.user);
  await client.forget();
  expect(await db.get('session')).toBeUndefined();
  expect(await client.cached(IdentityEndpoints.me)).toBeUndefined();
});
it('invalid_credentials与未知错误不清登录；只按unauthenticated清理', async () => {
  const db = store();
  let code = 'invalid_credentials';
  let status = 403;
  let expired = 0;
  const client = new ApiClient(
    db,
    async () => Response.json({ error: { code, message: '未完成', requestId: 'req' } }, { status }),
    () => {
      expired++;
    },
  );
  await client.authenticate(session());
  await expect(
    client.call(IdentityEndpoints.deleteAccount, {
      body: { password: 'valid password', confirm: 'DELETE' },
    }),
  ).rejects.toMatchObject({ code: 'invalid_credentials' });
  expect(await db.get('session')).toBeDefined();
  code = 'new_server_error';
  await expect(client.call(IdentityEndpoints.me)).rejects.toMatchObject({ code: 'unsupported' });
  expect(expired).toBe(0);
  code = 'unauthenticated';
  await expect(client.call(IdentityEndpoints.me)).rejects.toBeInstanceOf(ApiFailure);
  expect(expired).toBe(0);
  status = 401;
  await expect(client.call(IdentityEndpoints.me)).rejects.toBeInstanceOf(ApiFailure);
  expect(expired).toBe(1);
  expect(await db.get('session')).toBeUndefined();
});
it('退出/换账号后，迟到的旧响应不能变成新账号缓存或清掉新会话', async () => {
  const db = store();
  let release!: (value: Response) => void;
  const client = new ApiClient(
    db,
    async () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await client.authenticate(session());
  const response = client.call(IdentityEndpoints.me);
  await client.authenticate(session('another_user'));
  release(Response.json(session().user));
  await expect(response).rejects.toMatchObject({ code: 'session_changed' });
  expect(await client.cached(IdentityEndpoints.me)).toBeUndefined();
  expect(AuthResponse.parse(await db.get('session')).user.username).toBe('another_user');
});
it('后台模式不缓存响应；损坏服务器资料不写入本地', async () => {
  const db = store();
  const admin = new ApiClient(
    db,
    async () => Response.json(session().user),
    () => {},
    false,
  );
  await admin.authenticate(session());
  await admin.call(IdentityEndpoints.me);
  expect(await admin.cached(IdentityEndpoints.me)).toBeUndefined();
  const client = new ApiClient(db, async () => Response.json({ username: 'invalid' }));
  await client.restore();
  await expect(client.call(IdentityEndpoints.me)).rejects.toThrow();
  expect(await client.cached(IdentityEndpoints.me)).toBeUndefined();
});
it('微元输入保留六位小数并拒绝科学计数、负数和额外小数', () => {
  expect(yuanToMicros('0.000001')).toBe(1);
  expect(yuanToMicros('12.345678')).toBe(12345678);
  expect(formatMoney(-1000000)).toBe('¥ -1.00');
  for (const bad of ['-1', '1e3', '0.0000001', 'NaN']) expect(() => yuanToMicros(bad)).toThrow();
});
it('浏览器原生fetch保持全局接收者；更新用户状态不改变会话归属', async () => {
  const db = store();
  const client = new ApiClient(db, async function (this: unknown) {
    expect(this).toBe(globalThis);
    return Response.json(session().user);
  });
  await client.authenticate(session());
  await client.call(IdentityEndpoints.me);
  await client.updateUser({ ...session().user, profileCompleted: true });
  expect((await client.restore())?.user.profileCompleted).toBe(true);
  await expect(client.updateUser(session('another_user').user)).rejects.toMatchObject({
    code: 'session_changed',
  });
});
it('同步请求断网不能返回旧游标；networkOnly也不覆盖页面缓存', async () => {
  const db = store();
  let offline = false;
  let profileCompleted = false;
  const client = new ApiClient(db, async () => {
    if (offline) throw new TypeError('offline');
    return Response.json({ ...session().user, profileCompleted });
  });
  await client.authenticate(session());
  await client.call(IdentityEndpoints.me);
  profileCompleted = true;
  expect((await client.call(IdentityEndpoints.me, { networkOnly: true })).profileCompleted).toBe(
    true,
  );
  expect((await client.cached(IdentityEndpoints.me))?.profileCompleted).toBe(false);
  offline = true;
  await expect(client.call(IdentityEndpoints.me, { networkOnly: true })).rejects.toMatchObject({
    code: 'no_response',
  });
  expect((await client.call(IdentityEndpoints.me)).profileCompleted).toBe(false);
});
it('可缓存响应在同一个已提交事务中写入和读回', async () => {
  const auth = session();
  const client = new ApiClient(store(), async () => Response.json(auth.user));
  await client.authenticate(auth);
  const transactions = vi.spyOn(IDBDatabase.prototype, 'transaction');
  try {
    expect(await client.call(IdentityEndpoints.me)).toEqual(auth.user);
    expect(transactions.mock.calls.map(([, mode]) => mode)).toEqual(['readwrite']);
  } finally {
    transactions.mockRestore();
  }
});
it('同一 GET 的实时和离线读取并发时，只允许普通读取回退缓存', async () => {
  const auth = session();
  let offline = false;
  const fetcher = vi.fn(async () => {
    if (offline) throw new TypeError('offline');
    return Response.json(auth.user);
  });
  const client = new ApiClient(store(), fetcher);
  await client.authenticate(auth);
  await client.call(IdentityEndpoints.me);
  offline = true;
  fetcher.mockClear();
  const results = await Promise.allSettled([
    client.call(IdentityEndpoints.me),
    client.call(IdentityEndpoints.me),
    client.call(IdentityEndpoints.me, { networkOnly: true }),
  ]);
  expect(results).toMatchObject([
    { status: 'fulfilled', value: auth.user },
    { status: 'fulfilled', value: auth.user },
    { status: 'rejected', reason: { code: 'no_response' } },
  ]);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it('显式禁止离线回退的预热只和同策略合并，不能放宽 networkOnly 或跨账号落盘', async () => {
  const db = store();
  const auth = session();
  const endpoint = IdentityEndpoints.me;
  const fetcher = vi.fn(async () => Response.json(auth.user));
  const client = new ApiClient(db, fetcher);
  await client.authenticate(auth);
  const refresh = { skipOfflineFallback: true };
  await client.call(endpoint, refresh);
  expect(await client.cached(endpoint)).toEqual(auth.user);
  fetcher.mockClear().mockRejectedValue(new TypeError('offline'));
  expect(
    await Promise.allSettled([
      client.call(endpoint),
      client.call(endpoint, refresh),
      client.call(endpoint, refresh),
      client.call(endpoint, { networkOnly: true }),
    ]),
  ).toMatchObject([
    { status: 'fulfilled', value: auth.user },
    { status: 'rejected', reason: { code: 'no_response' } },
    { status: 'rejected', reason: { code: 'no_response' } },
    { status: 'rejected', reason: { code: 'no_response' } },
  ]);
  expect(fetcher).toHaveBeenCalledTimes(3);
  const changed = { ...auth.user, profileCompleted: true };
  fetcher.mockResolvedValueOnce(Response.json(changed));
  await client.call(endpoint, { ...refresh, networkOnly: true });
  expect(await client.cached(endpoint)).toEqual(auth.user);
  let release!: (response: Response) => void;
  fetcher.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const pending = client.call(endpoint, refresh);
  await client.authenticate(session('another_user'));
  release(Response.json(changed));
  await expect(pending).rejects.toMatchObject({ code: 'session_changed' });
  expect(await client.cached(endpoint)).toBeUndefined();
});
it('停止同步驱动会取消请求，不回退缓存，也不保存迟到响应', async () => {
  const db = store();
  let late = false;
  const controller = new AbortController();
  const client = new ApiClient(db, async () => {
    if (late) throw new Error('已经取消，不能调用 fetch');
    return Response.json(session().user);
  });
  await client.authenticate(session());
  await client.call(IdentityEndpoints.me);
  late = true;
  controller.abort();
  await expect(
    client.call(IdentityEndpoints.me, { signal: controller.signal }),
  ).rejects.toMatchObject({ code: 'request_cancelled' });
  expect((await client.cached(IdentityEndpoints.me))?.profileCompleted).toBe(false);
  const failed = new ApiClient(db, async () => {
    throw new TypeError('aborted');
  });
  await failed.restore();
  await expect(
    failed.call(IdentityEndpoints.me, { signal: controller.signal }),
  ).rejects.toMatchObject({ code: 'request_cancelled' });
});
it('同步持久化事务核对账号和会话，清库与迟到写交错不恢复旧数据', async () => {
  const db = store();
  const client = new ApiClient(db);
  const auth = session();
  const owner = { userId: auth.user.userId, sessionId: auth.session.sessionId };
  await client.authenticate(auth);
  expect(await db.setOwned(owner, 'sync-state', { cursor: 10, outbox: ['pending'] })).toBe(true);
  expect(await db.get('sync-state')).toEqual({ cursor: 10, outbox: ['pending'] });
  await Promise.all([client.forget(), db.setOwned(owner, 'sync-state', { cursor: 11 })]);
  expect(await db.get('sync-state')).toBeUndefined();
  expect(await db.setOwned(owner, 'sync-state', { cursor: 12 })).toBe(false);
  await client.authenticate(session('another_user'));
  expect(await db.setOwned(owner, 'sync-state', { cursor: 13 })).toBe(false);
  await client.authenticate({
    ...auth,
    session: { ...auth.session, sessionId: '33333333-3333-4333-8333-333333333333' },
  });
  expect(await db.setOwned(owner, 'sync-state', { cursor: 14 })).toBe(false);
  await expect(db.setOwned(owner, 'session', auth)).rejects.toThrow('驱动不能改写');
  expect(await db.get('sync-state')).toBeUndefined();
});
it('旧连接的unauthenticated不会退出后来登录的新会话', async () => {
  const db = store();
  const expired = vi.fn();
  const client = new ApiClient(db, fetch, expired);
  const auth = session();
  await client.authenticate(auth);
  await client.authenticate(session('another_user'));
  expect(
    await client.forgetIf({ userId: auth.user.userId, sessionId: auth.session.sessionId }),
  ).toBe(false);
  expect((await client.restore())?.user.username).toBe('another_user');
  expect(expired).not.toHaveBeenCalled();
  const current = session('another_user');
  expect(
    await client.forgetIf({ userId: current.user.userId, sessionId: current.session.sessionId }),
  ).toBe(true);
  expect(await db.get('session')).toBeUndefined();
  expect(expired).toHaveBeenCalledOnce();
});

it('账号UI多记录事务失败全部回滚，旧会话也不能清除新账号草稿', async () => {
  const db = store();
  const auth = session();
  await db.set('session', auth);
  const owner = { userId: auth.user.userId, sessionId: auth.session.sessionId };
  await db.setOwnedValues(owner, {
    'ui:onboarding': true,
    'ui:onboardingDraft': { greeting: '保留' },
  });
  await expect(
    db.setOwnedValues(owner, { 'ui:onboarding': false, 'ui:onboardingDraft': () => {} }),
  ).rejects.toThrow();
  expect(await db.get('ui:onboarding')).toBe(true);
  expect(await db.get('ui:onboardingDraft')).toEqual({ greeting: '保留' });
  const replacement = session('other_user');
  await db.set('session', replacement);
  expect(
    await db.setOwnedValues(owner, { 'ui:onboarding': false, 'ui:onboardingDraft': null }),
  ).toBe(false);
  expect(await db.get('ui:onboardingDraft')).toEqual({ greeting: '保留' });
  await expect(
    db.setOwnedValues(owner, { session: auth, 'ui:onboarding': false }),
  ).rejects.toThrow();
  expect(await db.get('session')).toEqual(replacement);
});

it('引导完成后同账号迟到草稿写入也不能复原，标记与清草稿同事务提交', async () => {
  const db = store();
  const auth = session();
  await db.set('session', auth);
  const owner = { userId: auth.user.userId, sessionId: auth.session.sessionId };
  await db.setOwnedValues(owner, {
    'ui:onboarding': true,
    'ui:onboardingDraft': { greeting: '你好' },
  });
  expect(
    await db.setOwnedValues(owner, { 'ui:onboarding': false, 'ui:onboardingDraft': null }),
  ).toBe(true);
  expect(
    await db.setOwnedValues(
      owner,
      { 'ui:onboardingDraft': { greeting: '迟到' } },
      { key: 'ui:onboarding', value: true },
    ),
  ).toBe(false);
  expect(await db.get('ui:onboarding')).toBe(false);
  expect(await db.get('ui:onboardingDraft')).toBeNull();
});
it('U8：prime 把本机结果读进内存，只有 allowStale 才拿到；超过 4 分钟的结果也只给 allowStale', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const db = store();
    const auth = session();
    let served = 0;
    const fetcher = async () => {
      served++;
      return Response.json(auth.user);
    };
    const first = new ApiClient(db, fetcher);
    await first.authenticate(auth);
    await first.call(IdentityEndpoints.me);
    // 重新打开：内存是空的，本机库里有上次的结果。
    const next = new ApiClient(db, fetcher);
    await next.restore();
    expect(next.peek(IdentityEndpoints.me)).toBeUndefined();
    expect(await next.prime(IdentityEndpoints.me)).toBe(true);
    expect(next.peek(IdentityEndpoints.me)).toBeUndefined();
    expect(next.peek(IdentityEndpoints.me, {}, { allowStale: true })).toMatchObject({
      value: auth.user,
      stale: true,
    });
    expect(served).toBe(1);
    // networkOnly 从不读内存，也不能 prime。
    expect(await next.prime(IdentityEndpoints.me, { networkOnly: true })).toBe(false);
    expect(
      next.peek(IdentityEndpoints.me, { networkOnly: true }, { allowStale: true }),
    ).toBeUndefined();
    // 回源后是新结果；过了 4 分钟默认不给，allowStale 仍可先画。
    await next.call(IdentityEndpoints.me);
    expect(next.peek(IdentityEndpoints.me)?.stale).toBe(false);
    vi.setSystemTime(Date.now() + 5 * 60 * 1000);
    expect(next.peek(IdentityEndpoints.me)).toBeUndefined();
    expect(next.peek(IdentityEndpoints.me, {}, { allowStale: true })?.stale).toBe(true);
    // 换账号清空内存。
    await next.authenticate(session('another_user'));
    expect(next.peek(IdentityEndpoints.me, {}, { allowStale: true })).toBeUndefined();
    expect(await next.prime(IdentityEndpoints.me)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('批量预热只读有效的 GET，跳过坏缓存、失效签名和重复键', async () => {
  const db = store(),
    auth = session();
  const fetcher = vi.fn();
  const client = new ApiClient(db, fetcher);
  await client.authenticate(auth);
  const mediaId = crypto.randomUUID();
  const media = { params: { mediaId } };
  await db.set(`${id}:GET:/api/v1/me`, auth.user);
  await db.set(`${id}:GET:/api/v1/me/alias`, { username: null });
  await db.set(`${id}:GET:/api/v1/media/${mediaId}`, {
    mediaId,
    purpose: 'chat_image',
    mimeType: 'image/png',
    sizeBytes: 1,
    width: 1,
    height: 1,
    url: 'https://fixture.invalid/image',
    createdAt: new Date().toISOString(),
    urlExpiresAt: new Date(Date.now() + 1000).toISOString(),
  });
  const batched = vi.spyOn(db, 'getMany');
  await expect(
    client.primeMany([
      [IdentityEndpoints.getAlias],
      [MediaEndpoints.getMedia, media],
      [MediaEndpoints.getMedia],
      [IdentityEndpoints.me],
      [IdentityEndpoints.me],
      [IdentityEndpoints.logout],
      [IdentityEndpoints.login],
      [{ ...IdentityEndpoints.getProfile, auth: 'none' }],
      [IdentityEndpoints.getProfile, { networkOnly: true }],
    ]),
  ).resolves.toBe(true);
  expect(batched.mock.calls).toEqual([
    [[`${id}:GET:/api/v1/me/alias`, `${id}:GET:/api/v1/media/${mediaId}`, `${id}:GET:/api/v1/me`]],
  ]);
  expect(client.peek(IdentityEndpoints.me, {}, { allowStale: true })?.value).toEqual(auth.user);
  expect(client.peek(IdentityEndpoints.getAlias, {}, { allowStale: true })).toBeUndefined();
  expect(client.peek(MediaEndpoints.getMedia, media, { allowStale: true })).toBeUndefined();
  await expect(client.prime(IdentityEndpoints.me)).resolves.toBe(true);
  expect(batched).toHaveBeenCalledTimes(1);
  expect(fetcher).not.toHaveBeenCalled();
});

it('批量读盘中的网络更新和换会话优先于旧缓存', async () => {
  const db = store(),
    auth = session();
  const newest = { ...auth.user, profileCompleted: true };
  const client = new ApiClient(db, async () => Response.json(newest));
  await client.authenticate(auth);
  let finish!: (values: unknown[]) => void;
  vi.spyOn(db, 'getMany').mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const warming = client.primeMany([[IdentityEndpoints.me]]);
  await client.call(IdentityEndpoints.me);
  finish([auth.user]);
  await warming;
  expect(client.peek(IdentityEndpoints.me)?.value).toEqual(newest);
  const obsolete = client.primeMany([[IdentityEndpoints.getAlias]]);
  await client.authenticate({
    ...auth,
    session: { ...auth.session, sessionId: crypto.randomUUID() },
  });
  finish([{ username: auth.user.username, nextChangeAt: null }]);
  await expect(obsolete).resolves.toBe(false);
  expect(client.peek(IdentityEndpoints.getAlias, {}, { allowStale: true })).toBeUndefined();
});

it('批量预热复用 300 项内存上限，且不把预热数据再写回本机', async () => {
  const db = store(),
    client = new ApiClient(db);
  await client.authenticate(session());
  const options = Array.from({ length: 301 }, () => ({ params: { mediaId: crypto.randomUUID() } }));
  vi.spyOn(db, 'getMany').mockResolvedValue(
    options.map(({ params }) => ({
      ...params,
      purpose: 'chat_image',
      mimeType: 'image/png',
      sizeBytes: 1,
      width: 1,
      height: 1,
      url: 'https://fixture.invalid/image',
      createdAt: new Date().toISOString(),
      urlExpiresAt: new Date(Date.now() + 300_000).toISOString(),
    })),
  );
  const writes = vi.spyOn(IDBDatabase.prototype, 'transaction');
  try {
    await client.primeMany(options.map((item) => [MediaEndpoints.getMedia, item]));
    const cached = options.map((item) =>
      client.peek(MediaEndpoints.getMedia, item, { allowStale: true }),
    );
    expect(cached.filter(Boolean)).toHaveLength(300);
    expect(cached[0]).toBeUndefined();
    expect(cached.at(-1)?.value.mediaId).toBe(options.at(-1)?.params.mediaId);
    expect(writes.mock.calls.some(([, mode]) => mode === 'readwrite')).toBe(false);
  } finally {
    writes.mockRestore();
  }
});

it('没有批读接口的旧存储仍可按键预热，一项读取失败不影响另一项', async () => {
  const db = store(),
    auth = session();
  const legacy = {
    get: (key: string) => {
      if (key.endsWith('/alias')) throw new Error('synthetic read failure');
      return db.get(key);
    },
    set: db.set.bind(db),
    clear: db.clear.bind(db),
  };
  const client = new ApiClient(legacy);
  await client.authenticate(auth);
  await db.set(`${id}:GET:/api/v1/me`, auth.user);
  await expect(
    client.primeMany([[IdentityEndpoints.getAlias], [IdentityEndpoints.me]]),
  ).resolves.toBe(true);
  expect(client.peek(IdentityEndpoints.me, {}, { allowStale: true })?.value).toEqual(auth.user);
  expect(client.peek(IdentityEndpoints.getAlias, {}, { allowStale: true })).toBeUndefined();
});

it('两个标签保存各自的气泡后仍能重启恢复；一个标签的 ACK 不清除另一个标签的气泡', async () => {
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  try {
    const factory = new IDBFactory(),
      a = new IndexedLocalStore('shared', factory),
      b = new IndexedLocalStore('shared', factory);
    const auth = session(),
      owner = { userId: auth.user.userId, sessionId: auth.session.sessionId };
    await a.set('session', auth);
    const envelope = (text: string): ClientPendingSend => ({
      conversationId: id,
      body: { clientMsgId: crypto.randomUUID(), content: { type: 'text', text }, quietBatch: true },
      failures: 0,
      retryAt: 5000,
      state: 'pending',
    });
    const x = envelope('甲'),
      y = envelope('乙'),
      state = emptyClientSyncState();
    await Promise.all([
      a.saveChatState(owner, 'sync', { ...state, outbox: [x] }, []),
      b.saveChatState(owner, 'sync', { ...state, outbox: [y] }, []),
    ]);
    expect((await a.savedOutbox(owner)).map((row) => row.body.clientMsgId).sort()).toEqual(
      [x.body.clientMsgId, y.body.clientMsgId].sort(),
    );
    await b.saveChatState(owner, 'sync', state, [y]);
    expect(await new IndexedLocalStore('shared', factory).savedOutbox(owner)).toEqual([x]);
    await a.clear();
    expect(await b.saveChatState(owner, 'sync', { ...state, outbox: [y] }, [])).toBe(false);
    expect(await b.savedOutbox(owner)).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([6, 7])('注销接受 %i 位旧密码并发送一次 DELETE', async (length) => {
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({ status: 'deleting' }, { status: 202 }),
  );
  const client = new ApiClient(store(), fetcher);
  await client.authenticate(session());
  await client.call(IdentityEndpoints.deleteAccount, {
    body: { password: 'x'.repeat(length), confirm: 'DELETE' },
    networkOnly: true,
  });
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/me',
    expect.objectContaining({ method: 'DELETE' }),
  );
});

it('非法确认和密码在发送前拦截，新密码的长度继续独立校验', async () => {
  const fetcher = vi.fn<typeof fetch>();
  const client = new ApiClient(store(), fetcher);
  await client.authenticate(session());
  for (const password of ['', 'x'.repeat(129)]) {
    await expect(
      client.call(IdentityEndpoints.deleteAccount, { body: { password, confirm: 'DELETE' } }),
    ).rejects.toMatchObject({ name: 'ZodError' });
  }
  expect(RegisterRequest.shape.password.safeParse('1234567').success).toBe(false);
  expect(RegisterRequest.shape.password.safeParse('12345678').success).toBe(true);
  expect(fetcher).not.toHaveBeenCalled();
});

it.each(['AbortError', 'TypeError', 'TimeoutError'])(
  '本机计时优先于浏览器异常名称 %s',
  async (name) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const observe = vi.fn();
      const fetcher = vi.fn<typeof fetch>(
        async (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject({ name, message: 'PRIVATE' }));
          }),
      );
      const client = new ApiClient(store(), fetcher);
      await client.authenticate(session());
      client.observeFailures(observe);
      const result = expect(
        client.call(IdentityEndpoints.deleteAccount, {
          body: { password: '123456', confirm: 'DELETE' },
        }),
      ).rejects.toMatchObject({ code: 'timeout', outcomeUnknown: true });
      await vi.advanceTimersByTimeAsync(20_000);
      await result;
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(observe).toHaveBeenCalledWith(expect.objectContaining({ code: 'timeout', status: 0 }));
      expect(JSON.stringify(observe.mock.calls)).not.toContain('PRIVATE');
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  [202, '<html>PRIVATE</html>', 'invalid_response', 'invalid_response', true],
  [202, '{}', 'invalid_response', 'invalid_response', true],
  [401, '<html>PRIVATE</html>', 'invalid_response', undefined, false],
  [502, '<html>PRIVATE</html>', 'invalid_response', 'server_error', true],
] as const)(
  'HTTP %i 响应异常保留状态码、结果是否已知和诊断分类',
  async (status, body, code, logCode, outcomeUnknown) => {
    const storeData = store();
    const observer = vi.fn();
    const client = new ApiClient(storeData, async () => new Response(body, { status }), vi.fn());
    await client.authenticate(session());
    client.observeFailures(observer);
    await expect(
      client.call(IdentityEndpoints.deleteAccount, {
        body: { password: '123456', confirm: 'DELETE' },
      }),
    ).rejects.toMatchObject({ code, status, outcomeUnknown });
    if (logCode)
      expect(observer).toHaveBeenCalledWith(expect.objectContaining({ code: logCode, status }));
    else expect(observer).not.toHaveBeenCalled();
    expect(JSON.stringify(observer.mock.calls)).not.toContain('PRIVATE');
    expect(await storeData.get('session')).toBeDefined();
  },
);

it('注销回执可晚于当前会话下线，但旧回执不能清掉新会话', async () => {
  const db = store();
  const expired = vi.fn();
  const auth = session();
  const owner = { userId: auth.user.userId, sessionId: auth.session.sessionId };
  let reply!: (response: Response) => void;
  const client = new ApiClient(
    db,
    async () =>
      new Promise((resolve) => {
        reply = resolve;
      }),
    expired,
  );
  const remove = () =>
    client.call(IdentityEndpoints.deleteAccount, {
      body: { password: '123456', confirm: 'DELETE' },
    });
  const receipt = () => Response.json({ status: 'deleting' }, { status: 202 });
  await client.authenticate(auth);
  const first = remove();
  await client.forgetIf(owner);
  reply(receipt());
  await expect(first).resolves.toEqual({ status: 'deleting' });
  await expect(client.clearAfterDeletion(owner)).resolves.toBeUndefined();
  expect(expired).toHaveBeenCalledTimes(1);
  expect(await db.get('session')).toBeUndefined();

  await client.authenticate(auth);
  const second = remove();
  await client.authenticate(session('another_user'));
  reply(receipt());
  await expect(second).rejects.toMatchObject({ code: 'session_changed' });
  expect(client.clearAfterDeletion(owner)).toBeUndefined();
  expect(await db.get('session')).toMatchObject({ user: { username: 'another_user' } });
});

it('离线只读上次缓存，恢复后可以更新；坏响应和写操作不读缓存', async () => {
  const db = store();
  const auth = session();
  const observer = vi.fn();
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(auth.user));
  const client = new ApiClient(db, fetcher);
  await client.authenticate(auth);
  client.observeFailures(observer);
  await client.call(IdentityEndpoints.me);
  const setAndGet = vi.spyOn(db, 'setAndGet');
  vi.stubGlobal('navigator', { onLine: false });
  try {
    fetcher.mockRejectedValueOnce({ name: 'NetworkError' });
    await expect(client.call(IdentityEndpoints.me)).resolves.toEqual(auth.user);
    expect(setAndGet).not.toHaveBeenCalled();
    expect(observer).toHaveBeenCalledWith(expect.objectContaining({ code: 'network_error' }));
    fetcher.mockResolvedValueOnce(Response.json({ bad: true }));
    await expect(client.call(IdentityEndpoints.me)).rejects.toMatchObject({
      code: 'invalid_response',
    });
    expect(setAndGet).not.toHaveBeenCalled();
    fetcher.mockRejectedValueOnce(new TypeError('offline'));
    await expect(
      client.call(IdentityEndpoints.deleteAccount, {
        body: { password: '123456', confirm: 'DELETE' },
      }),
    ).rejects.toMatchObject({ code: 'network_error', outcomeUnknown: true });
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(setAndGet).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
  const updated = { ...auth.user, profileCompleted: true };
  fetcher.mockResolvedValueOnce(Response.json(updated));
  await expect(client.call(IdentityEndpoints.me)).resolves.toEqual(updated);
  expect(await client.cached(IdentityEndpoints.me)).toEqual(updated);
});
