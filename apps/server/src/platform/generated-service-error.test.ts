import { describe, expect, it } from 'vitest';
import { generatedServiceError, rejectedServiceOutput } from './generated-service-error.js';

const incident =
  '本站仅限主流 Coding 客户端/CLI 使用，支持：Codex、Claude Code、OpenCode、Magpie、DeepSeek Harness、ZCode、Pi、Oh My Pi。当前客户端不支持。';
describe('service errors embedded in generated output', () => {
  it.each([
    incident,
    '当前客户端不支持。',
    '本接口只允许受支持的 API 客户端调用。',
    'This service is restricted to coding clients.',
    'Unsupported client: please use the approved CLI.',
    'Error: 503 Service Unavailable',
    'Internal server error',
    '上游服务异常，请稍后重试。',
    '报错：模型不存在',
    '无可用渠道，请联系管理员。',
    '{"error":{"code":"invalid_api_key","message":"bad credential"}}',
    '{"success":false,"message":"service unavailable"}',
    '<html><head><title>502 Bad Gateway</title></head><body>' +
      'x'.repeat(18000) +
      '</body></html>',
  ])('blocks a standalone technical failure: %s', (text) => {
    expect(generatedServiceError(text)).not.toBeNull();
  });
  it.each([
    '今天程序报错了，修了一下午终于好了。',
    '我不支持你熬夜，快去休息。',
    'Error 这个词是错误的意思。',
    '这里不支持手机支付，要用现金。',
    '你看到的“当前客户端不支持”说明软件版本需要升级。',
    '“本站仅限主流 Coding 客户端/CLI 使用”是网站的提示。',
    '示例 {"error":{"code":"invalid_api_key"}}',
    '{"error":"考试有两个错误","text":"下次加油"}',
    '{"message":"没有错误","success":true}',
    '{"title":"Error","text":"我的日常"}',
    '今天看到了一段网页：<html><title>500 Error</title></html>',
  ])('allows normal discussion and quoted errors: %s', (text) => {
    expect(generatedServiceError(text)).toBeNull();
  });
  it('redacts a credential and URL secrets and bounds the failed output', () => {
    const text = rejectedServiceOutput(
      'Error: bad key raw-secret api_key=another Bearer abcdefgh sk-123456789012345 https://provider.invalid/path?token=private#x ' +
        'a'.repeat(8000),
      'raw-secret',
    );
    for (const secret of ['raw-secret', 'another', 'abcdefgh', 'sk-123456789012345', 'private'])
      expect(text).not.toContain(secret);
    expect(text.length).toBeLessThan(4120);
  });
});
