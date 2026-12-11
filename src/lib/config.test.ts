import { expect, test } from 'vitest';
import { LINKED_SUPABASE_PUBLISHABLE_KEY, LINKED_SUPABASE_URL, validateFrontendConfig } from '@/lib/config';

test('production requires an HTTPS Supabase URL and a publishable key', () => {
  expect(validateFrontendConfig({ supabaseUrl: LINKED_SUPABASE_URL, publishableKey: LINKED_SUPABASE_PUBLISHABLE_KEY, development: false }))
    .toEqual({ supabaseUrl: LINKED_SUPABASE_URL, supabasePublishableKey: LINKED_SUPABASE_PUBLISHABLE_KEY });
  expect(() => validateFrontendConfig({ supabaseUrl: 'http://example.com', publishableKey: 'sb_publishable_x', development: false })).toThrow(/HTTPS/);
  expect(() => validateFrontendConfig({ supabaseUrl: LINKED_SUPABASE_URL, development: false })).toThrow(/missing/);
});

test('local development may use a localhost Supabase stack', () => {
  expect(validateFrontendConfig({ supabaseUrl: 'http://127.0.0.1:54321', publishableKey: 'sb_publishable_x', development: true }).supabaseUrl).toBe('http://127.0.0.1:54321');
  expect(() => validateFrontendConfig({ supabaseUrl: 'http://127.0.0.1:54321', publishableKey: 'sb_publishable_x', development: false })).toThrow(/HTTPS/);
});

test('secret keys are refused in the browser bundle', () => {
  expect(() => validateFrontendConfig({ supabaseUrl: LINKED_SUPABASE_URL, publishableKey: 'sb_secret_abc', development: false })).toThrow(/secret/);
});
