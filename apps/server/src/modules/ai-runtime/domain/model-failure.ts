/** Only stable gateway reason codes may enter task history. Provider messages can contain input text. */
const MODEL_CAUSES = new Set([
  'interrupted',
  'timeout_deadline',
  'account_rate_limited',
  'account_concurrency_limited',
  'upstream_cooldown',
  'concurrency_limited',
  'account_limited',
  'request_too_large',
  'no_route',
  'no_matching_route_bounds',
  'route_unavailable_or_busy',
  'insufficient_fallback_time',
  'rate_limited',
  'quota_exhausted',
  'invalid_key',
  'truncated_reasoning',
]);

const WAKE_CAUSES = new Set([
  'truncated_whitespace',
  'truncated_repeat',
  'truncated',
  'empty_output',
  'provider_error',
  'provider_reported_error',
  'stream_incomplete',
  'response_parse_error',
  'response_too_large',
  'permission_denied',
  'permission_unconfirmed',
  'auth_check_unavailable',
  'non_retryable_response',
]);

export function modelFailureReason(
  result: { error: string; message?: string },
  roleWakeDecision = false,
): string {
  const reason = result.message;
  return reason && (MODEL_CAUSES.has(reason) || (roleWakeDecision && WAKE_CAUSES.has(reason)))
    ? reason
    : result.error;
}
