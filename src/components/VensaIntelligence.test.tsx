import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { VensaIntelligence } from '@/components/VensaIntelligence';
import { askVensa } from '@/lib/api';

vi.mock('@/lib/api', () => ({
  getInsights: vi.fn().mockResolvedValue([
    { kind: 'regression', title: 'FI-ABC123 came back after it was resolved', detail: 'Export broken.', issueId: 'i1', publicCode: 'FI-ABC123' },
    { kind: 'spike', title: 'More reports about Billing', detail: '4 reports this week, compared with 1 the week before.' },
  ]),
  askVensa: vi.fn().mockResolvedValue({
    answer: 'FI-ABC123 is the export problem.',
    mode: 'ai',
    issues: [{ id: 'i1', publicCode: 'FI-ABC123', title: 'CSV export broken', status: 'reopened', severity: 'high', priorityScore: 70, reportCount: 3 }],
  }),
  apiErrorMessage: vi.fn(() => 'Something went wrong'),
}));

function renderPanel() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <VensaIntelligence projectId="p1" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

test('shows proactive insights, linking those about an issue', async () => {
  renderPanel();
  const regression = await screen.findByText('FI-ABC123 came back after it was resolved');
  expect(regression.closest('a')).toHaveAttribute('href', '/app/issues/i1');
  expect(screen.getByText('More reports about Billing').closest('a')).toBeNull();
});

test('asks Vensa and lists the cited issues', async () => {
  renderPanel();
  const ask = screen.getByRole('button', { name: /ask/i });
  expect(ask).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Ask about your feedback'), { target: { value: 'What is wrong with export?' } });
  fireEvent.click(ask);
  await waitFor(() => expect(askVensa).toHaveBeenCalledWith('p1', 'What is wrong with export?'));
  expect(await screen.findByText('FI-ABC123 is the export problem.')).toBeVisible();
  expect(screen.getByText('CSV export broken').closest('a')).toHaveAttribute('href', '/app/issues/i1');
});
