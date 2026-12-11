/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  /** Optional override of the linked Supabase project URL. */
  readonly VITE_SUPABASE_URL?: string;
  /** Optional override of the linked Supabase publishable key. */
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string;
  /** Vercel deployment environment, used only to prevent preview indexing. */
  readonly VITE_VERCEL_ENV?: 'production' | 'preview' | 'development';
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
