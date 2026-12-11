export interface FrontendRuntimeConfig { supabaseUrl: string; supabasePublishableKey: string; }

/** The single `vensaos` Supabase project. Both values are public by design; RLS and Edge Functions enforce access. */
export const LINKED_SUPABASE_URL = 'https://lawtqzgithbdfgxhxufd.supabase.co';
export const LINKED_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_cEQ79wixZJ2jombZfvI9XA_CLSDWYic';

function isLocalUrl(value: string) { try { const url = new URL(value); return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname); } catch { return false; } }

export function validateFrontendConfig(input: { supabaseUrl?: string; publishableKey?: string; development: boolean }): FrontendRuntimeConfig {
  const supabaseUrl = input.supabaseUrl?.trim();
  const supabasePublishableKey = input.publishableKey?.trim();
  if (!supabaseUrl || !supabasePublishableKey) throw new Error('Supabase configuration is missing.');
  let url: URL;
  try { url = new URL(supabaseUrl); } catch { throw new Error('Supabase URL is invalid.'); }
  if (url.protocol !== 'https:' && !(input.development && isLocalUrl(supabaseUrl))) {
    throw new Error('Supabase URL must use HTTPS outside local development.');
  }
  if (supabasePublishableKey.startsWith('sb_secret_')) throw new Error('A secret key must never be shipped to the browser.');
  return { supabaseUrl: url.origin, supabasePublishableKey };
}

export const frontendRuntimeConfig = validateFrontendConfig({
  supabaseUrl: import.meta.env.VITE_SUPABASE_URL ?? LINKED_SUPABASE_URL,
  publishableKey: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? LINKED_SUPABASE_PUBLISHABLE_KEY,
  development: import.meta.env.DEV,
});
