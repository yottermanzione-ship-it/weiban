/** 只有这一条受控线路可以使用聚合器。路径不从请求、网页或环境变量推导。 */
export const FREE_GATEWAY_BASE = 'https://free.weiban.internal/v1';
export const FREE_GATEWAY_MODEL = 'auto:weiban-free';
export const FREE_MODEL_KEY = 'weiban/v1-free';

export const FREE_TEXT_BOUNDS = {
  contextTokens: 32768,
  maxOutputTokens: 4096,
  outputParameter: 'max_tokens',
  totalOutputIncludesReasoning: true,
  maxImages: 4,
} as const;

export function isFreeGateway(baseUrl: string) {
  return baseUrl === FREE_GATEWAY_BASE || baseUrl === FREE_GATEWAY_BASE + '/';
}
export function isFreeRoute(baseUrl: string, model: string) {
  return isFreeGateway(baseUrl) && model === FREE_GATEWAY_MODEL;
}
export function validFreeRoute(
  modelKey: string,
  mode: string | undefined | null,
  route: { baseUrl: string; kind: string; upstreamModelId: string },
  bounds?: {
    contextTokens: number;
    maxOutputTokens: number;
    outputParameter: string;
    totalOutputIncludesReasoning: boolean;
    maxImages: number;
  },
) {
  const dedicated =
    isFreeGateway(route.baseUrl) ||
    route.upstreamModelId === FREE_GATEWAY_MODEL ||
    modelKey === FREE_MODEL_KEY;
  if (!dedicated) return true;
  return (
    modelKey === FREE_MODEL_KEY &&
    isFreeRoute(route.baseUrl, route.upstreamModelId) &&
    route.kind === 'openai_compatible' &&
    mode === 'single_system' &&
    bounds !== undefined &&
    Object.entries(FREE_TEXT_BOUNDS).every(
      ([k, v]) => bounds[k as keyof typeof FREE_TEXT_BOUNDS] === v,
    )
  );
}
