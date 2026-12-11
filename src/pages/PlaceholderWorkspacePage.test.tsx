import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { PlaceholderWorkspacePage } from '@/pages/PlaceholderWorkspacePage';
import { listMyProjects, updateProjectSettings, deleteProject, createTeamInvite, getTeam } from '@/lib/api';

const session = vi.hoisted(() => ({ user: { id: 'u1', email: 'owner@example.com' } }));
vi.mock('@/lib/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: session.user, isLoading: false, isAuthenticated: true }),
}));

vi.mock('@/lib/appUrls', () => ({
  publicBoardUrl: vi.fn((slug: string) => `https://vensaos.com/f/${slug}`),
}));

vi.mock('@/lib/api', () => ({
  listMyProjects: vi.fn().mockResolvedValue([
    {
      id: 'p1',
      name: 'Acme',
      slug: 'acme',
      owner_id: 'u1',
      product_url: 'https://acme.test',
      description: 'Product feedback',
      allow_anonymous: true,
      feedback_types_enabled: ['bug', 'feature', 'general'],
      collect_reporter_email: true,
    },
    {
      id: 'p2',
      name: 'Groceries',
      slug: 'groceries',
      owner_id: 'u1',
      product_url: 'https://groceries.test',
      description: 'Shopping lists',
      allow_anonymous: true,
      feedback_types_enabled: ['bug', 'feature', 'general'],
      collect_reporter_email: true,
    },
  ]),
  updateProjectSettings: vi.fn(),
  deleteProject: vi.fn(),
  updateNotificationSettings: vi.fn(),
  getTeam: vi.fn().mockResolvedValue({ isOwner: true, ownerEmail: 'owner@example.com', members: [], invitations: [] }),
  createTeamInvite: vi.fn().mockResolvedValue({ url: 'https://vensaos.com/join#' + 'a'.repeat(43), expiresAt: '2026-12-18T00:00:00Z' }),
  revokeTeamInvite: vi.fn(),
  removeTeamMember: vi.fn(),
  leaveProject: vi.fn(),
  apiErrorMessage: vi.fn((err: unknown) => (err instanceof Error ? err.message : 'Something went wrong')),
}));

function renderSettings() {
  localStorage.removeItem('vensaos.activeProjectId');
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/app/settings']}>
        <PlaceholderWorkspacePage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

test('renders editable project identity without a settings project switcher', async () => {
  renderSettings();
  expect(await screen.findByLabelText('Product name')).toHaveValue('Acme');
  expect(screen.getByRole('button', { name: 'Save settings' })).toBeEnabled();
  expect(screen.getByText('https://vensaos.com/f/acme')).toBeVisible();
  expect(screen.getByText(/Editing/i)).toBeVisible();
  expect(screen.getByText(/Switch boards from the sidebar/i)).toBeVisible();
  expect(screen.queryByLabelText('Project')).not.toBeInTheDocument();
  expect(screen.queryByText(/Email delivery/i)).not.toBeInTheDocument();
});

test('saves identity fields for the active project', async () => {
  vi.mocked(updateProjectSettings).mockResolvedValue({} as never);
  renderSettings();
  await screen.findByLabelText('Product name');
  fireEvent.change(screen.getByLabelText('Product name'), { target: { value: 'Acme Labs' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
  await waitFor(() =>
    expect(updateProjectSettings).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ name: 'Acme Labs' }),
    ),
  );
});

test('reporter follow-ups are off by default and can be turned on', async () => {
  vi.mocked(updateProjectSettings).mockResolvedValue({} as never);
  renderSettings();
  const toggle = await screen.findByLabelText(/Ask reporters for missing details/i);
  expect(toggle).not.toBeChecked();
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
  await waitFor(() =>
    expect(updateProjectSettings).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ reporterClarificationsEnabled: true }),
    ),
  );
});

test('shows onboarding when no projects exist', async () => {
  vi.mocked(listMyProjects).mockResolvedValueOnce([]);
  renderSettings();
  expect(await screen.findByRole('heading', { name: 'Create your first feedback board' })).toBeVisible();
});

test('requires typing the project name before deleting the active board', async () => {
  vi.mocked(deleteProject).mockResolvedValue({
    success: true,
    projectId: 'p1',
    projectName: 'Acme',
    removedRecords: 3,
  });
  renderSettings();
  fireEvent.click(await screen.findByRole('button', { name: 'Delete project…' }));
  expect(await screen.findByRole('dialog', { name: 'Delete project' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Delete project' })).toBeDisabled();

  vi.mocked(listMyProjects).mockResolvedValue([
    {
      id: 'p2',
      name: 'Groceries',
      slug: 'groceries',
      product_url: 'https://groceries.test',
      description: 'Shopping lists',
      allow_anonymous: true,
      feedback_types_enabled: ['bug', 'feature', 'general'],
      collect_reporter_email: true,
    },
  ] as never);

  fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Acme' } });
  expect(screen.getByRole('button', { name: 'Delete project' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Delete project' }));
  await waitFor(() => expect(deleteProject).toHaveBeenCalledWith('p1', 'Acme'));
});


function onlyAcmeProject() {
  vi.mocked(listMyProjects).mockResolvedValue([{
    id: 'p1', name: 'Acme', slug: 'acme', owner_id: 'u1', allow_anonymous: true,
    feedback_types_enabled: ['bug', 'feature', 'general'], collect_reporter_email: true,
  }] as never);
}

test('owners create a single-use team invitation link', async () => {
  onlyAcmeProject();
  session.user = { id: 'u1', email: 'owner@example.com' };
  renderSettings();
  fireEvent.click(await screen.findByRole('button', { name: 'Create invitation link' }));
  await waitFor(() => expect(createTeamInvite).toHaveBeenCalledWith('p1'));
  expect(await screen.findByText(/vensaos\.com\/join#/)).toBeVisible();
});

test('team members see the team instead of owner settings', async () => {
  onlyAcmeProject();
  session.user = { id: 'u2', email: 'member@example.com' };
  vi.mocked(getTeam).mockResolvedValueOnce({
    isOwner: false, ownerEmail: 'owner@example.com',
    members: [{ userId: 'u2', email: 'member@example.com', joinedAt: '2026-12-01T00:00:00Z' }], invitations: [],
  });
  try {
    renderSettings();
    expect(await screen.findByRole('button', { name: 'Leave project' })).toBeVisible();
    expect(screen.getByText('People on Acme')).toBeVisible();
    expect(screen.queryByLabelText('Product name')).not.toBeInTheDocument();
    expect(screen.queryByText('Delete this project')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create invitation link' })).not.toBeInTheDocument();
  } finally {
    session.user = { id: 'u1', email: 'owner@example.com' };
  }
});
