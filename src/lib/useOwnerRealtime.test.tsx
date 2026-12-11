import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, test, vi } from 'vitest';
import type { ReactNode } from 'react';
import { REALTIME_TABLES, useOwnerRealtime } from '@/lib/useOwnerRealtime';
import { supabase } from '@/api/supabaseClient';

vi.mock('@/api/supabaseClient', async () => (await import('@/test/supabaseMock')).supabaseModuleMock());

type MockClient = ReturnType<typeof import('@/test/supabaseMock').createSupabaseMock>;
const mock = supabase as unknown as MockClient;

afterEach(() => vi.clearAllMocks());

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

test('subscribes to every owner table when enabled and removes the channel on unmount', () => {
  const client = new QueryClient();
  const { unmount } = renderHook(() => useOwnerRealtime(true), { wrapper: wrapper(client) });
  expect(mock.channel).toHaveBeenCalledTimes(1);
  const tables = mock._channel.on.mock.calls.map((call) => (call as unknown[])[1] as { table: string });
  expect(tables.map((filter) => filter.table)).toEqual([...REALTIME_TABLES]);
  expect(mock._channel.subscribe).toHaveBeenCalled();
  unmount();
  expect(mock.removeChannel).toHaveBeenCalledWith(mock._channel);
});

test('does not subscribe when disabled', () => {
  const client = new QueryClient();
  renderHook(() => useOwnerRealtime(false), { wrapper: wrapper(client) });
  expect(mock.channel).not.toHaveBeenCalled();
});
