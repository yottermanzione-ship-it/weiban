import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ClientLogAdminEndpoints,
  IdentityAdminEndpoints,
  PlazaAdminEndpoints,
  PushAdminEndpoints,
  RoleRequestAdminEndpoints,
  SupportAdminEndpoints,
  type ClientLogIssue,
} from '@weiban/contracts';
import { api } from '../data/client.js';
import { settle } from '../data/use-async.js';
import { useVisibleRefresh } from './use-visible-refresh.js';

export interface TodoCounts {
  roleRequests?: number;
  support?: number;
  reports?: number;
  deletions?: number;
  alerts?: number;
  clientIssues?: number;
}

interface TodoState {
  counts: TodoCounts;
  clientIssues?: ClientLogIssue[];
  clientIssuesHasMore: boolean;
  syncedAt?: Date;
  loading: boolean;
  partial: boolean;
  refresh: () => void;
}

const INITIAL = { counts: {}, clientIssuesHasMore: false, loading: true, partial: false };
const TodoContext = createContext<TodoState>({ ...INITIAL, refresh: () => {} });

/** 导航徽标和驾驶舱共用待处理问题中发生次数最高的一页。 */
export function TodoProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<Omit<TodoState, 'refresh'>>(INITIAL);
  const refresh = useVisibleRefresh(60_000, async (signal) => {
    const [requests, support, reports, deletions, alerts, issues] = await Promise.all([
      settle(
        api.call(RoleRequestAdminEndpoints.list, {
          query: { status: 'pending', limit: 1 },
          signal,
        }),
      ),
      settle(api.call(SupportAdminEndpoints.list, { query: { status: 'open', limit: 1 }, signal })),
      settle(api.call(PlazaAdminEndpoints.pendingReportCount, { signal })),
      settle(api.call(IdentityAdminEndpoints.pendingDeletionCount, { signal })),
      settle(
        api.call(PushAdminEndpoints.listAdminAlerts, {
          query: { status: 'open', view: 'actionable', limit: 1 },
          signal,
        }),
      ),
      settle(
        api.call(ClientLogAdminEndpoints.list, {
          query: { status: 'open', sort: 'count_desc', limit: 30 },
          signal,
        }),
      ),
    ]);
    if (signal.aborted) return;
    const partial = [requests, support, reports, deletions, alerts, issues].some(
      (value) => value === undefined,
    );
    setState((previous) => ({
      counts: {
        roleRequests: requests?.pendingCount,
        support: support?.openCount,
        reports: reports?.total,
        deletions: deletions?.total,
        alerts: alerts?.openCount,
        clientIssues: issues?.items.length,
      },
      clientIssues: issues?.items,
      clientIssuesHasMore: Boolean(issues?.nextCursor),
      loading: false,
      partial,
      syncedAt: partial ? previous.syncedAt : new Date(),
    }));
  });

  useEffect(() => {
    const events = [
      'weiban-admin:alerts-changed',
      'weiban-admin:role-requests-changed',
      'weiban-admin:client-issues-changed',
    ];
    events.forEach((event) => window.addEventListener(event, refresh));
    return () => {
      events.forEach((event) => window.removeEventListener(event, refresh));
    };
  }, [refresh]);

  const value = useMemo(() => ({ ...state, refresh }), [state, refresh]);
  return <TodoContext.Provider value={value}>{children}</TodoContext.Provider>;
}

export function useTodos() {
  return useContext(TodoContext);
}
