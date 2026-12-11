import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { OwnerIntegrationsPage } from '@/pages/OwnerIntegrationsPage';
import { connectGithub, createApiKey, revokeApiKey } from '@/lib/api';

vi.mock('@/lib/config', () => ({
  frontendRuntimeConfig: { supabaseUrl: 'https://example.supabase.co', supabasePublishableKey: 'sb_publishable_test' },
}));

vi.mock('@/lib/api', () => ({
  listMyProjects: vi.fn().mockResolvedValue([{ id: 'p1', name: 'Acme', slug: 'acme' }]),
  getGithubIntegration: vi.fn().mockResolvedValue(null),
  listApiKeys: vi.fn().mockResolvedValue([
    { id: 'k1', name: 'Support backend', key_prefix: 'vsk_AbC123', created_at: '2026-12-01T00:00:00Z' },
    { id: 'k2', name: 'Old key', key_prefix: 'vsk_ZzZ999', created_at: '2026-11-01T00:00:00Z', revoked_at: '2026-11-02T00:00:00Z' },
  ]),
  connectGithub: vi.fn().mockResolvedValue({ repository: 'acme/app' }),
  disconnectGithub: vi.fn(),
  createApiKey: vi.fn().mockResolvedValue({ key: 'vsk_AbC123' + 'x'.repeat(40), keyId: 'k3', prefix: 'vsk_AbC123' }),
  revokeApiKey: vi.fn().mockResolvedValue(undefined),
  apiErrorMessage: vi.fn((err: unknown) => (err instanceof Error ? err.message : 'Something went wrong')),
}));

function renderPage() {
  localStorage.removeItem('vensaos.activeProjectId');
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/app/integrations']}>
        <OwnerIntegrationsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

test('shows the widget snippet and the ingestion endpoint for the active board', async () => {
  renderPage();
  expect(await screen.findByText(/data-project="acme"/)).toBeVisible();
  expect(screen.getByText(/example\.supabase\.co\/functions\/v1\/ingest-feedback/)).toBeVisible();
  expect(screen.getByText(/example\.supabase\.co\/functions\/v1\/mcp"/)).toBeVisible();
});

test('lists only active API keys and shows a new key once', async () => {
  renderPage();
  expect(await screen.findByText('Support backend')).toBeVisible();
  expect(screen.queryByText('Old key')).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Key name'), { target: { value: 'CI' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create key' }));
  await waitFor(() => expect(createApiKey).toHaveBeenCalledWith('p1', 'CI'));
  expect(await screen.findByText(/will not be shown again/i)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  await waitFor(() => expect(revokeApiKey).toHaveBeenCalledWith('k1'));
});

test('connects a GitHub repository with a token', async () => {
  renderPage();
  fireEvent.change(await screen.findByLabelText(/Repository/), { target: { value: 'acme/app' } });
  fireEvent.change(screen.getByLabelText('Access token'), { target: { value: 'github_pat_secret' } });
  fireEvent.click(screen.getByRole('button', { name: 'Connect repository' }));
  await waitFor(() => expect(connectGithub).toHaveBeenCalledWith('p1', 'acme/app', 'github_pat_secret'));
});
