import type { ClientRuntimeEvent } from './http/client-logs.js';
/** 日志路由词表：未知片段一律视为 ID，绝不记录查询、搜索词或自由输入。 */
const segments = new Set(
  'api v1 admin me auth login register logout refresh profile settings security privacy about help support tickets replies seen feedback complaints users accounts characters contacts conversations messages groups members timeline episodes memories moments posts comments likes calls sessions token devices push sync updates media upload download assets stickers pets library favorites collections plaza works search candidates import export billing balance budgets ledger prices models model providers upstreams usage plans membership subscriptions orders roles requests public releases announcements status health growth play reminders focus letters wishlist daily-question notifications alerts client-logs realtime ws avatar cover banners read unread hidden clear recall forward retry resolve reopen receipts detail list code password phone email verify send bind unbind reset preferences theme backgrounds account delete chat discover'.split(
    ' ',
  ),
);
export function clientLogRoute(path: string): string {
  const clean = path.split(/[?#]/, 1)[0] ?? '/';
  return (
    '/' +
    clean
      .split('/')
      .filter(Boolean)
      .slice(0, 12)
      .map((s) => (segments.has(s) ? s : ':id'))
      .join('/')
  ).slice(0, 180);
}
/** Public code identifiers only; never use this as a privacy redactor. */
export function clientLogCodeId(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// Only these public element types can become resource fingerprints. Never hash a media URL.
const resourceLabels = {
  img: '图片加载失败',
  audio: '音频加载失败',
  video: '视频加载失败',
  source: '媒体源加载失败',
  script: '脚本文件加载失败',
  link: '页面链接资源加载失败',
  other: '页面资源加载失败',
} as const;
const resourceIds = new Map(
  Object.entries(resourceLabels).map(([tag, label]) => [clientLogCodeId(`resource:${tag}`), label]),
);
export function clientLogResourceId(tag: string): string {
  return clientLogCodeId(`resource:${Object.hasOwn(resourceLabels, tag) ? tag : 'other'}`);
}
function knownLabels(labels: Record<string, string>) {
  return new Map(Object.entries(labels).map(([key, label]) => [clientLogCodeId(key), label]));
}
const diagnosticStages = knownLabels({
  'browser:resize_observer': '页面布局观察器循环',
  'auth:storage_check': '登录前检查存储',
  'auth:device': '登记登录设备',
  'auth:request': '登录请求',
  'auth:session_save': '保存登录状态',
  'microphone:capture': '打开麦克风',
  'microphone:encoder_start': '启动录音',
  'microphone:encoder_run': '录音',
  'microphone:encoder_stop': '结束录音',
  'microphone:empty': '检查录音',
});
const diagnosticReasons = knownLabels({
  'auth:quota_exceeded': '存储空间不足',
  'auth:storage_denied': '存储权限受限',
  'auth:storage_unavailable': '存储暂不可用',
  'auth:invalid_data': '数据格式异常',
  'auth:type_error': '数据类型异常',
  NotAllowedError: '未获麦克风权限',
  PermissionDeniedError: '未获麦克风权限',
  NotFoundError: '没有麦克风设备',
  DevicesNotFoundError: '没有麦克风设备',
  NotReadableError: '无法读取设备',
  TrackStartError: '设备启动失败',
  NotSupportedError: '设备不支持',
  EmptyRecordingError: '录音为空',
});
export function clientLogDiagnosticLabel(
  event: Pick<ClientRuntimeEvent, 'kind' | 'components'>,
): string | undefined {
  const [stage, reason] = event.components ?? [];
  if (!stage) return undefined;
  if (event.kind === 'chunk_load_error') return resourceIds.get(stage);
  if (event.kind !== 'js_error') return undefined;
  const label = diagnosticStages.get(stage);
  const detail = reason && diagnosticReasons.get(reason);
  return label && detail ? `${label} · ${detail}` : label;
}
