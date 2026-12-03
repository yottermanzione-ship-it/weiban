import { z } from 'zod';
import { API_PREFIX, Id, Timestamp, defineEndpoint, tolerantEnum } from '../common.js';
import { AdminUserLabel } from './admin-users.js';
import { ChannelId, ChannelIntegrationStatus } from './channels.js';

export const AdminChannelStatus = z.enum([
  'bound',
  'issue',
  'pending',
  'pairing_issue',
  'expired',
  'revoked',
  'unbound',
  'paused',
]);
export type AdminChannelStatus = z.infer<typeof AdminChannelStatus>;

export const AdminChannelQuery = z.object({
  channel: ChannelId.optional(),
  status: AdminChannelStatus.optional(),
  userId: Id.optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type AdminChannelQuery = z.infer<typeof AdminChannelQuery>;

export const AdminChannelConnection = z.object({
  id: Id,
  userId: Id,
  user: AdminUserLabel.nullable(),
  channel: tolerantEnum(ChannelId),
  source: tolerantEnum(z.enum(['native', 'legacy'])),
  status: tolerantEnum(AdminChannelStatus),
  integration: tolerantEnum(ChannelIntegrationStatus),
  characterId: Id.nullable(),
  characterName: z.string().nullable(),
  lastCheckAt: Timestamp.nullable(),
  lastActivityAt: Timestamp.nullable(),
  updatedAt: Timestamp,
});
export type AdminChannelConnection = z.infer<typeof AdminChannelConnection>;

export const AdminChannelEndpoints = {
  list: defineEndpoint({
    method: 'GET',
    path: API_PREFIX + '/admin/channels/connections',
    auth: 'admin',
    query: AdminChannelQuery,
    response: z.object({
      items: z.array(AdminChannelConnection),
      total: z.number().int().nonnegative(),
      boundUsers: z.number().int().nonnegative(),
      boundConnections: z.number().int().nonnegative(),
    }),
    summary: '分页查看新版及原站转接的渠道绑定、最近检查与通信记录',
  }),
} as const;
