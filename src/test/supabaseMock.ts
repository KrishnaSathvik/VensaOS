import { vi } from 'vitest';

/** A stand-in for `@/api/supabaseClient` in component tests: no network, realtime channels are inert. */
export function createSupabaseMock() {
  const channel = {
    on: vi.fn(() => channel),
    subscribe: vi.fn(() => channel),
  };
  const ok = { data: { user: null, session: null }, error: null };
  return {
    channel: vi.fn(() => channel),
    removeChannel: vi.fn(() => Promise.resolve('ok')),
    auth: {
      getUser: vi.fn(() => Promise.resolve(ok)),
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
      signInWithPassword: vi.fn(() => Promise.resolve(ok)),
      signUp: vi.fn(() => Promise.resolve(ok)),
      verifyOtp: vi.fn(() => Promise.resolve(ok)),
      signOut: vi.fn(() => Promise.resolve({ error: null })),
    },
    functions: { invoke: vi.fn(() => Promise.resolve({ data: null, error: null })) },
    from: vi.fn(),
    _channel: channel,
  };
}

export function supabaseModuleMock() {
  return { supabase: createSupabaseMock() };
}
