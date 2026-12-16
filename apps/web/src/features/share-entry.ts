import type { NavigateFunction } from 'react-router-dom';
import type { z } from 'zod';
import type { ShareSource as ShareSourceSchema } from '@weiban/contracts';

export type ShareSource = z.infer<typeof ShareSourceSchema>;

export const SHARE_REJECT_TEXT = '成人模式 / 健康相关的消息不能生成分享图';

export function openShare(navigate: NavigateFunction, source: ShareSource) {
  navigate('/share', { state: { source } });
}
