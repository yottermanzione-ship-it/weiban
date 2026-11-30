/** Detect service failures masquerading as generated content, without treating ordinary disagreement as an error. */
export function generatedServiceError(raw: string): string | null {
  const text = raw.trim().slice(0, 16000);
  if (!text) return null;
  // Quoted examples and explanations are valid chat content.
  if (
    /^(?:[`“「『]|例如|比如|示例|举例|你看到的|这个错误|这个报错|报错的原因|我今天|今天我)/u.test(
      text,
    )
  )
    return null;
  if (
    /^(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(text) &&
    /(?:\b(?:error|forbidden|unavailable|access denied|bad gateway)\b|访问被拒绝|服务不可用)/i.test(
      text,
    )
  )
    return 'html_error';
  if (text.startsWith('{')) {
    try {
      const value: unknown = JSON.parse(text);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        const error = record.error;
        const failed =
          record.success === false ||
          record.status === 'error' ||
          (typeof record.status === 'number' && record.status >= 400 && record.status <= 599);
        const details =
          error && typeof error === 'object' ? (error as Record<string, unknown>) : record;
        const code = details.code ?? details.type;
        const technicalCode =
          typeof code === 'string' &&
          /^(?:invalid_api_key|authentication_error|permission_denied|insufficient_quota|insufficient_balance|quota_exceeded|rate_limit_exceeded|rate_limit_error|server_error|internal_server_error|service_unavailable|overloaded_error|unsupported_client)$/i.test(
            code,
          );
        const message = typeof error === 'string' ? error : details.message;
        if (
          technicalCode ||
          (failed && typeof message === 'string' && generatedServiceError(message))
        )
          return 'json_error';
      }
    } catch {
      /* Truncated JSON is handled by the protocol adapter. */
    }
  }
  const restriction =
    /^(?:(?:通知|提示|错误|访问受限)[：:]\s*)?(?:本站|本平台|本服务|本接口|当前接口|此接口)[\s\S]{0,120}(?:仅限|仅支持|只允许|只支持)[\s\S]{0,140}(?:客户端|CLI|API|调用|访问)/iu;
  const unsupported =
    /^(?:(?:错误|提示)[：:]\s*)?(?:当前|该|此|您(?:所)?使用的)(?:客户端|请求客户端|API客户端)(?:暂)?不(?:受支持|支持|被支持|允许)[\s\S]*$/iu;
  const englishRestriction =
    /^(?:this (?:service|endpoint|api|platform|site) (?:is )?(?:only (?:available|accessible|supported)|restricted)|(?:unsupported|unauthorized) (?:api )?client\b|(?:the |your |current )?client (?:is )?not supported\b)/iu;
  if (restriction.test(text) || unsupported.test(text) || englishRestriction.test(text))
    return 'client_restriction';
  if (
    /^(?:(?:错误|报错|请求失败|调用失败|服务异常|error|api error|provider error|request failed|HTTP\s*[45]\d\d)[：:\s-]*)?(?:invalid[_ ]api[_ ]key|incorrect api key|authentication[_ ]error|permission[_ ]denied|insufficient[_ ](?:quota|balance)|quota[_ ]exceeded|rate[_ ]limit(?:ed|[_ ]exceeded)?|too many requests|internal server error|bad gateway|service unavailable|gateway timeout|upstream (?:request |connection )?(?:error|timeout|failed)|no available (?:channel|route|provider)|无可用(?:渠道|通道|线路)|(?:API\s*)?密钥(?:无效|失效)|鉴权失败|认证失败|(?:账户|账号|API)余额不足|(?:请求|调用)(?:过于频繁|超出(?:频率|速率|配额)限制)|(?:上游|服务器|服务端|服务商)(?:服务)?(?:错误|异常|不可用|超时)|网关(?:错误|超时))(?:\b|[\s，。！：:,.(]|$)/iu.test(
      text,
    )
  )
    return 'service_failure';
  if (
    /^(?:error|错误|报错)[：:]\s*(?:[45]\d\d\b|\[(?:[45]\d\d|[A-Z_]+)\]|(?:模型|接口|渠道|客户端)[^。\n]{0,36}(?:不可用|不存在|不支持|拒绝|未授权))/iu.test(
      text,
    )
  )
    return 'error_message';
  return null;
}

/** Only rejected machine output is logged. Bound it and remove credentials before it leaves the adapter's key scope. */
export function rejectedServiceOutput(raw: string, secret?: string): string {
  let text = secret ? raw.split(secret).join('[redacted]') : raw;
  text = text
    .replace(/\b(?:sk|sess|token)[-_][a-z0-9_-]{10,}/giu, '[redacted]')
    .replace(/\bBearer\s+[^\s"',;<>]+/giu, 'Bearer [redacted]')
    .replace(
      /((?:api[_-]?key|access[_-]?token|authorization|password|secret|cookie)["']?\s*[:=]\s*["']?)[^\s"',;<>]+/giu,
      '$1[redacted]',
    )
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s<>]*/giu, '$1?[redacted]')
    // Strip terminal control bytes from the diagnostic excerpt.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, '');
  return text.length > 4096 ? text.slice(0, 4096) + '…[truncated]' : text;
}
