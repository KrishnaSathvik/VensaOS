import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/api/supabaseClient';

/** Tables in the `supabase_realtime` publication. RLS limits events to the owner's own rows. */
export const REALTIME_TABLES = [
  'feedback_submissions',
  'issues',
  'issue_reports',
  'duplicate_suggestions',
  'reporter_messages',
  'activity_events',
] as const;

const QUERY_ROOTS = new Set([
  'inbox',
  'issues',
  'projects',
  'notification-deliveries',
  'issue',
  'issue-report',
  'activity',
  'reporter-messages',
]);

const POLL_MS = 15_000;

function invalidateOwnerQueries(queryClient: ReturnType<typeof useQueryClient>) {
  void queryClient.invalidateQueries({
    predicate: (query) => {
      const root = query.queryKey[0];
      return typeof root === 'string' && QUERY_ROOTS.has(root);
    },
  });
}

/**
 * Keeps owner dashboard queries fresh via Supabase Realtime (postgres_changes) + visible-tab polling.
 */
export function useOwnerRealtime(enabled: boolean) {
  const queryClient = useQueryClient();
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    if (!enabled) return;

    const refresh = () => {
      if (!enabledRef.current) return;
      invalidateOwnerQueries(queryClient);
    };

    let channel = supabase.channel(`owner-changes-${Math.random().toString(36).slice(2)}`);
    for (const table of REALTIME_TABLES) {
      channel = channel.on('postgres_changes', { event: '*', schema: 'public', table }, refresh);
    }
    channel.subscribe();

    const onFocus = () => refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);

    const pollId = window.setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, POLL_MS);

    return () => {
      void supabase.removeChannel(channel);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(pollId);
    };
  }, [enabled, queryClient]);
}
