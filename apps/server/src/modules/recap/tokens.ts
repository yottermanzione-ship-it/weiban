/**
 * recap 模块对外部能力的端口令牌。
 * recap 位于中层，不能直接 import 上层 ai-runtime；年度来信写作器由 AppModule 装配绑定。
 */
export const RECAP_ANNUAL_LETTER_WRITER = Symbol('weiban.recap.annual-letter-writer');
