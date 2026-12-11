import { FunctionsFetchError, FunctionsHttpError } from '@supabase/supabase-js';
import { afterEach, expect, test, vi } from 'vitest';
import { supabase } from '@/api/supabaseClient';
import { ApiError, apiErrorMessage, fromRow, submitFeedback, uploadFeedbackAttachment } from '@/lib/api';

vi.mock('@/api/supabaseClient', async () => (await import('@/test/supabaseMock')).supabaseModuleMock());
const invoke = supabase.functions.invoke as unknown as ReturnType<typeof vi.fn>;

afterEach(() => vi.clearAllMocks());

test('function errors surface the safe server message and status', async () => {
  const response = new Response(JSON.stringify({ error: 'Project not found' }), { status: 404 });
  invoke.mockResolvedValueOnce({ data: null, error: new FunctionsHttpError(response) });
  const failure = await submitFeedback({ projectSlug: 'x', submissionKey: crypto.randomUUID(), type: 'bug', description: 'Broken' }).catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(ApiError);
  expect((failure as ApiError).status).toBe(404);
  expect(apiErrorMessage(failure)).toBe('Project not found');
});

test('network failures become a friendly connection message', async () => {
  invoke.mockResolvedValueOnce({ data: null, error: new FunctionsFetchError(new Error('offline')) });
  const failure = await submitFeedback({ projectSlug: 'x', submissionKey: crypto.randomUUID(), type: 'bug', description: 'Broken' }).catch((e: unknown) => e);
  expect(apiErrorMessage(failure)).toMatch(/connection/);
});

test('screenshots are sent as multipart form data with JSON metadata', async () => {
  invoke.mockResolvedValueOnce({ data: { attachmentId: 'a1', duplicate: false }, error: null });
  const file = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
  await uploadFeedbackAttachment({ projectSlug: 'acme', submissionKey: 's', attachmentKey: 'a', source: 'browse', file });
  const body = (invoke.mock.calls[0] as unknown[])[1] as { body: FormData };
  expect(body.body).toBeInstanceOf(FormData);
  expect(body.body.get('file')).toBeInstanceOf(File);
  expect(JSON.parse(String(body.body.get('metadata')))).toMatchObject({ projectSlug: 'acme', purpose: 'initial_report' });
});

test('rows drop SQL nulls so optional fields stay undefined', () => {
  expect(fromRow<{ a?: string; b: number }>({ a: null, b: 1 })).toEqual({ b: 1 });
  expect(() => fromRow(null)).toThrow(ApiError);
});
