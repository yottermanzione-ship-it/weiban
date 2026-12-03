import { describe, expect, it, vi } from 'vitest';
import { ModelAccessAdminEndpoints, PlannerAdminEndpoints, UpstreamKind } from '@weiban/contracts';
import { CatalogService } from './catalog.js';
import { ModelTestService } from './model-test.js';
import { UpstreamService } from './upstreams.js';

describe('专用决策服务退役', () => {
  it('历史协议仍可读取，不能注册、修改或为行为规划指定专用模型', () => {
    const body = { name: '共享账号', baseUrl: 'https://relay.example/v1', apiKey: 'sample-secret' };
    const create = ModelAccessAdminEndpoints.createUpstream.body!;
    expect(UpstreamKind.parse('jev')).toBe('jev');
    expect(create.safeParse({ ...body, kind: 'openai_compatible' }).success).toBe(true);
    expect(create.safeParse({ ...body, kind: 'jev' }).success).toBe(false);
    expect(ModelAccessAdminEndpoints.updateUpstream.body!.safeParse({ kind: 'jev' }).success).toBe(
      false,
    );
    const config = {
      implementation: 'rules_model',
      modelKey: null,
      confidenceThreshold: 0.55,
      evalReportId: null,
    };
    const update = PlannerAdminEndpoints.updateConfig.body!;
    expect(update.safeParse(config).success).toBe(true);
    expect(update.safeParse({ ...config, implementation: 'jev' }).success).toBe(false);
    expect(update.safeParse({ ...config, modelKey: 'jev/jev-latest' }).success).toBe(false);
  });

  it('已存在的旧账号在解密或发请求前停止，后台测试不会接触供应商', async () => {
    const accounts = Object.create(UpstreamService.prototype) as UpstreamService;
    const open = vi.fn(),
      test = vi.fn();
    Object.assign(accounts, { clock: { nowMs: () => 0 }, crypto: { open }, probe: { test } });
    vi.spyOn(accounts, 'get').mockResolvedValue({
      kind: 'jev',
      baseUrl: 'https://relay.example/v1',
    } as never);
    const request = vi.fn();
    await expect(accounts.withApiKey('old', request)).rejects.toThrow('专用决策协议已停用');
    await expect(accounts.test('admin', 'old')).rejects.toThrow('专用决策协议已停用');
    await expect(accounts.rotateKey('admin', 'old', 'sample-secret')).rejects.toThrow(
      '专用决策协议已停用',
    );
    await expect(
      accounts.create('admin', {
        name: '旧协议',
        kind: 'jev',
        baseUrl: 'https://relay.example/v1',
        apiKey: 'sample-secret',
      }),
    ).rejects.toThrow('专用决策协议已停用');
    expect(open).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(test).not.toHaveBeenCalled();
  });

  it('目录禁用专用模型，包括共享账号上改名的专用线路', async () => {
    const catalog = Object.create(CatalogService.prototype) as CatalogService;
    await expect(
      catalog.upsert('admin', 'jev/jev-latest', { upstreamModelId: 'any' } as never),
    ).rejects.toThrow('专用决策模型已停用');
    await expect(
      catalog.replaceRoutes('admin', 'alias/model', [{ upstreamModelId: 'jev-1.13.0' }] as never),
    ).rejects.toThrow('专用决策模型已停用');
    const tester = Object.create(ModelTestService.prototype) as ModelTestService;
    expect(await tester.test('admin', 'jev/jev-latest')).toMatchObject({
      enabled: false,
      routes: [],
      skipped: '专用决策模型已停用',
    });
  });
});
