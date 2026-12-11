import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { User } from '@supabase/supabase-js';
import { supabase } from '@/api/supabaseClient';

/** The signed-in owner. `email` is always present for password accounts. */
export type CurrentUser = User & { email: string };

/**
 * Resolves the current authenticated user, or null when unauthenticated.
 * `getUser()` validates the session with Supabase Auth rather than trusting local storage.
 */
export function useCurrentUser() {
  const queryClient = useQueryClient();
  const query = useQuery<CurrentUser | null>({
    queryKey: ['currentUser'],
    queryFn: async () => {
      const { data, error } = await supabase.auth.getUser();
      if (error || !data.user?.email) return null;
      return data.user as CurrentUser;
    },
    staleTime: 60_000,
  });

  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'USER_UPDATED') {
        void queryClient.invalidateQueries({ queryKey: ['currentUser'] });
      }
    });
    return () => data.subscription.unsubscribe();
  }, [queryClient]);

  return {
    user: query.data ?? null,
    isLoading: query.isLoading,
    isAuthenticated: !!query.data,
  };
}
