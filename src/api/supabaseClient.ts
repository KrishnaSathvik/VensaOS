import { createClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/database.types';
import { frontendRuntimeConfig } from '@/lib/config';

export const supabase = createClient<Database>(frontendRuntimeConfig.supabaseUrl, frontendRuntimeConfig.supabasePublishableKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'pkce' },
});
