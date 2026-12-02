import { Inject, Injectable } from '@nestjs/common';
import type {
  AdminChannelQuery,
  AdminChannelStatus,
  ChannelId,
  IdentityDirectoryPort,
} from '@weiban/contracts';
import {
  APP_CONFIG,
  CLOCK,
  DATABASE,
  type AppConfig,
  type Clock,
  type Database,
} from '../../../platform/index.js';
import { IDENTITY_DIRECTORY_PORT } from '../../identity/index.js';
import { channelRuntimeConfig } from './channel-config.js';

interface ConnectionRecord {
  id: string;
  user_id: string;
  source: 'native' | 'legacy';
  channel: ChannelId;
  state: AdminChannelStatus;
  character_id: string | null;
  character_name: string | null;
  last_check_at: Date | null;
  last_activity_at: Date | null;
  updated_at: Date;
}

@Injectable()
export class AdminChannelConnections {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(IDENTITY_DIRECTORY_PORT) private readonly directory: IdentityDirectoryPort,
  ) {}

  async list({ channel, status, userId, page, pageSize }: AdminChannelQuery) {
    // Project only operational metadata. The outbound cursor and mapping update time are
    // not a heartbeat; for relays only accepted incoming traffic is known here.
    const { rows } = await this.db.query<
      ConnectionRecord & { total: number; bound_users: number; bound_connections: number }
    >(
      `WITH attempts AS (
        SELECT id,user_id,channel,character_id,character_name,updated_at
          FROM channels.bind_attempts
         WHERE channel='wechat' AND status IN ('creating','wait','scanned') AND expires_at>$1
      ), candidates AS (
        SELECT coalesce(b.id,a.id) id, coalesce(b.user_id,a.user_id) user_id,
               coalesce(b.channel,a.channel) channel, 'native' source,
               CASE WHEN b.status='active' THEN CASE WHEN b.last_error IS NULL THEN 'bound' ELSE 'issue' END
                    WHEN a.id IS NOT NULL THEN 'pending'
                    WHEN b.status='unbound' AND q.pairing_hash IS NOT NULL AND q.pairing_expires_at>$1 AND q.pairing_failures<10
                    THEN CASE WHEN b.last_error IS NULL THEN 'pending' ELSE 'pairing_issue' END
                    WHEN q.binding_id IS NOT NULL AND b.status='unbound' THEN 'expired'
                    WHEN b.status='revoked' THEN 'revoked' ELSE 'unbound' END state,
               CASE WHEN b.status='active' THEN b.character_id ELSE coalesce(a.character_id,b.character_id) END character_id,
               CASE WHEN b.status='active' THEN b.character_name ELSE coalesce(a.character_name,b.character_name) END character_name,
               b.last_poll_at last_check_at,
               CASE WHEN b.status<>'active' OR b.last_event_at>=b.bound_at THEN b.last_event_at END last_activity_at,
               greatest(b.updated_at,a.updated_at) updated_at
          FROM channels.bindings b FULL JOIN attempts a USING(user_id,channel)
          LEFT JOIN channels.qq_sessions q ON q.binding_id=b.id AND q.generation=b.generation
        UNION ALL
        SELECT l.id,l.user_id,l.channel,'legacy',
               CASE WHEN l.user_disabled THEN 'unbound'
                    WHEN NOT l.enabled OR l.channel='weibo' OR EXISTS (
                      SELECT 1 FROM channels.bindings b
                       WHERE b.user_id=l.user_id AND b.channel=l.channel AND b.status='active'
                    ) THEN 'paused' ELSE 'bound' END,
               l.character_id,NULL,NULL,NULL,l.updated_at
          FROM channels.legacy_bindings l
      ), filtered AS (
        SELECT * FROM candidates
         WHERE ($2::text IS NULL OR channel=$2) AND ($3::text IS NULL OR state=$3)
           AND ($4::uuid IS NULL OR user_id=$4)
      ), page AS (
        SELECT *,CASE state WHEN 'issue' THEN 0 WHEN 'pairing_issue' THEN 0 WHEN 'bound' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END AS priority FROM filtered
        ORDER BY priority,updated_at DESC,id,source
        LIMIT $5 OFFSET $6
      )
      SELECT totals.*, p.id,p.user_id,p.channel,p.source,p.state,p.character_id,p.character_name,
             p.last_check_at,coalesce(p.last_activity_at,receipt.created_at) last_activity_at,p.updated_at
        FROM (SELECT count(*)::int total,
                     (count(DISTINCT user_id) FILTER(WHERE state IN ('bound','issue')))::int bound_users,
                     (count(*) FILTER(WHERE state IN ('bound','issue')))::int bound_connections
                FROM filtered) totals LEFT JOIN page p ON true
        LEFT JOIN LATERAL (
          SELECT m.created_at FROM channels.inbound_messages m
           WHERE p.source='legacy' AND m.user_id=p.user_id AND m.binding_id=p.id AND m.outcome='accepted'
           ORDER BY m.created_at DESC LIMIT 1
        ) receipt ON true
        ORDER BY p.priority,p.updated_at DESC,p.id,p.source`,
      [
        this.clock.now(),
        channel ?? null,
        status ?? null,
        userId ?? null,
        pageSize,
        (page - 1) * pageSize,
      ],
    );
    const records = rows.filter((row) => row.id !== null);
    const labels = await this.directory.getUserLabels([
      ...new Set(records.map((row) => row.user_id)),
    ]);
    return {
      total: rows[0]?.total ?? 0,
      boundUsers: rows[0]?.bound_users ?? 0,
      boundConnections: rows[0]?.bound_connections ?? 0,
      items: records.map((row) => ({
        id: row.id,
        userId: row.user_id,
        user: labels[row.user_id] ?? null,
        channel: row.channel,
        source: row.source,
        status: row.state,
        integration: channelRuntimeConfig(this.config, row.channel, row.user_id).integration,
        characterId: row.character_id,
        characterName: row.character_name,
        lastCheckAt: row.last_check_at?.toISOString() ?? null,
        lastActivityAt: row.last_activity_at?.toISOString() ?? null,
        updatedAt: row.updated_at.toISOString(),
      })),
    };
  }
}
