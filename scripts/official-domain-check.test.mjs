import { expect, test } from 'vitest';
import { validateOfficialDomainConfiguration } from './official-domain-check.mjs';

test('repository configuration locks the official domain and keeps it independent of the Supabase API origin', () => {
  expect(validateOfficialDomainConfiguration()).toEqual([]);
});
