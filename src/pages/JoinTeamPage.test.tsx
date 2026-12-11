import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { vi } from 'vitest';
import { AcceptInvitationPage, JoinInvitationRedirect } from '@/pages/JoinTeamPage';
import { acceptTeamInvite } from '@/lib/api';
import { readPendingInvite } from '@/lib/pendingInvite';

vi.mock('@/lib/api', () => ({
  acceptTeamInvite: vi.fn(),
  apiErrorMessage: vi.fn((err: unknown) => (err instanceof Error ? err.message : 'Something went wrong')),
}));

const TOKEN = 'b'.repeat(43);

function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/join" element={<JoinInvitationRedirect />} />
          <Route path="/app/join" element={<AcceptInvitationPage />} />
          <Route path="/app/overview" element={<p>Overview</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  localStorage.clear();
  window.location.hash = '';
});

test('the public join link stores the token from the fragment and accepts it after sign-in', async () => {
  vi.mocked(acceptTeamInvite).mockResolvedValue({ projectId: 'p9', projectName: 'Acme' });
  window.location.hash = `#${TOKEN}`;
  renderAt('/join');
  expect(await screen.findByText('Overview')).toBeVisible();
  expect(acceptTeamInvite).toHaveBeenCalledWith(TOKEN);
  expect(localStorage.getItem('vensaos.activeProjectId')).toBe('p9');
  expect(readPendingInvite()).toBeNull();
});

test('an incomplete link explains itself and a refused invitation shows the reason', async () => {
  renderAt('/join');
  expect(screen.getByText('This invitation link is incomplete')).toBeVisible();

  localStorage.setItem('vensaos.pendingInvite', TOKEN);
  vi.mocked(acceptTeamInvite).mockRejectedValue(new Error('This invitation is invalid or has expired'));
  renderAt('/app/join');
  expect(await screen.findByText('This invitation is invalid or has expired')).toBeVisible();
  await waitFor(() => expect(readPendingInvite()).toBeNull());
});
