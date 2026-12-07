// L04: pure helpers behind the buyer's listed-auction screens.
import { describe, expect, it } from 'vitest';
import { accountUpdateSchema } from '../../src/shared/schemas.ts';
import { errorMessage, fieldErrors, publishErrorMessage, serverFieldErrors } from '../../src/web/pages/setup/format.ts';
import { canDecide, requestCountText, requestNotes, requestStatusLabel } from '../../src/web/pages/setup/listed-format.ts';

describe('buyer listed screens', () => {
  it('labels requests and notes what the buyer should know', () => {
    expect(requestStatusLabel({ status: 'approved', alreadyInvited: false })).toBe('Approved (request)');
    expect(requestStatusLabel({ status: 'approved', alreadyInvited: true })).toBe('Request approved');
    expect(requestNotes({ pairStatus: null, alreadyInvited: false })).toEqual([]);
    expect(requestNotes({ pairStatus: 'approved', alreadyInvited: true })).toHaveLength(2);
    expect(requestCountText(1)).toBe('1 join request to review');
    expect(requestCountText(2)).toBe('2 join requests to review');
  });

  it('offers decisions only while scheduled or waiting', () => {
    expect([canDecide('scheduled'), canDecide('waiting'), canDecide('live')]).toEqual([true, true, false]);
  });

  it('shows server errors in plain words', () => {
    expect(publishErrorMessage({ error: 'invalid_input', fields: { startAt: 'start_too_soon' } })).toMatch(
      /more than 15 minutes/,
    );
    expect(serverFieldErrors({ error: 'invalid_input', fields: { startAt: 'start_too_soon' } }).startAt).toMatch(
      /more than 15 minutes/,
    );
    expect(fieldErrors(accountUpdateSchema, { displayName: 'a@b.com' }).displayName).toMatch(/Do not use @/);
    expect(fieldErrors(accountUpdateSchema, { displayName: '   ' }).displayName).toMatch(/1 to 80/);
    expect(errorMessage('listed_cap', 'You have 20 listed auctions.')).toBe('You have 20 listed auctions.');
    for (const code of ['display_name_taken', 'already_decided', 'decision_closed'] as const) {
      expect(errorMessage(code)).not.toMatch(/Something went wrong/);
    }
  });
});
