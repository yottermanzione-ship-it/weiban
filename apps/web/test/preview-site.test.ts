import { afterEach, describe, expect, it, vi } from 'vitest';
describe('测试入口只携带同源口令', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  it('测试站的接口、头像及地区有口令，外站和其他端口没有', async () => {
    vi.stubGlobal('location', new URL('https://test.weiban.online/chat/'));
    const { previewCredentials, previewFetch } = await import('../src/data/preview-site.js');
    for (const input of [
      '/api/v1/auth/phone/status',
      new URL('https://test.weiban.online/regions/test.json'),
      new Request('https://test.weiban.online/avatar'),
    ]) {
      expect(previewCredentials(input)).toBe('same-origin');
    }
    for (const input of [
      'https://app.weiban.online',
      'https://test.weiban.online.other.test',
      '//test.weiban.online:9443/img',
      'http://test.weiban.online',
      'data:text/plain,example',
    ])
      expect(previewCredentials(input)).toBe('omit');
    const fn = vi.fn().mockResolvedValue(Response.json({}));
    vi.stubGlobal('fetch', fn);
    await previewFetch('/api/v1/me/phone', { credentials: 'omit', method: 'GET' });
    expect(fn).toHaveBeenCalledWith('/api/v1/me/phone', {
      credentials: 'same-origin',
      method: 'GET',
    });
  });
  it('正式站、开发站保持原有策略', async () => {
    for (const url of [
      'https://app.weiban.online/',
      'http://127.0.0.1:5173',
      'https://test.weiban.online:8888/',
    ]) {
      vi.resetModules();
      vi.stubGlobal('location', new URL(url));
      const { previewCredentials, isPreviewSite } = await import('../src/data/preview-site.js');
      expect(isPreviewSite).toBe(false);
      expect(previewCredentials('/api/v1/me')).toBe('omit');
    }
  });
});
