import { describe, expect, it } from 'vitest';
import { auctionInputSchema, startTimeSchema } from '../../src/shared/schemas.ts';
import {
  auctionPath,
  errorMessage,
  fieldErrors,
  formatIST,
  istInputToIso,
  publishErrorMessage,
  serverFieldErrors,
  startTimeRequest,
} from '../../src/web/pages/setup/format.ts';

describe('setup page helpers', () => {
  it('reads and shows times in IST', () => {
    expect(istInputToIso('2026-12-07T10:30')).toBe('2026-12-07T10:30:00+05:30');
    expect(istInputToIso('')).toBe('');
    expect(formatIST('2026-12-07T05:00:00Z')).toMatch(/7 Dec 2026.*10:30.*IST/);
  });

  it('maps schema issues to input names', () => {
    const errors = fieldErrors(auctionInputSchema, {
      product: 'Rice',
      qty: 0,
      unit: 'kg',
      deliveryTerms: 'Door',
      ceiling: '100',
      reserve: null,
      step: 'abc',
      startAt: '',
      durationMin: 30,
    });
    expect(Object.keys(errors).sort()).toEqual(['qty', 'startAt', 'step']);
  });

  it('maps dotted server field keys and never shows raw codes', () => {
    expect(serverFieldErrors({ error: 'invalid_input', fields: { 'profile.gstin': 'invalid_gstin' } })).toEqual({
      gstin: 'Enter a valid 15 character GSTIN.',
    });
    expect(serverFieldErrors({ error: 'invalid_input', fields: { other: 'zzz' } })).toEqual({
      other: 'This entry is not valid. Correct it and try again.',
    });
  });

  it('builds the change-start-time request in IST and flags an empty or bad value', () => {
    expect(startTimeRequest('2026-12-07T10:30', startTimeSchema, 'startAt-1')).toEqual({
      body: { startAt: '2026-12-07T10:30:00+05:30' },
    });
    const empty = startTimeRequest('', startTimeSchema, 'startAt-1');
    expect(empty).toHaveProperty('errors.startAt-1', expect.stringMatching(/future \(IST\)/));
    expect(startTimeSchema.safeParse({ startAt: '2026-12-07T10:30:00+05:30', product: 'x' }).success).toBe(false);
  });

  it('links drafts nowhere, open auctions to the room and ended ones to the result', () => {
    expect(auctionPath('buyer', 'a', 'draft')).toBeNull();
    expect(auctionPath('seller', 'a', 'live')).toBe('/seller/auctions/a/live');
    expect(auctionPath('seller', 'a', 'cancelled')).toBe('/seller/auctions/a/result');
  });
});

describe('sign-up messages', () => {
  it('explains password reasons and a duplicate email without raw codes', () => {
    expect(serverFieldErrors({ error: 'invalid_input', fields: { password: 'too_common' } }).password).toMatch(/too common/);
    expect(serverFieldErrors({ error: 'invalid_input', fields: { password: 'too_short' } }).password).toMatch(/12/);
    expect(errorMessage('email_taken')).toBe('This email is already registered. Log in.');
    expect(errorMessage('draft_cap')).toMatch(/limit of draft auctions/);
    expect(errorMessage('invite_cap')).toMatch(/limit of unused invite links/);
    expect(errorMessage('draft_cap', 'You have 10 draft auctions.')).toBe('You have 10 draft auctions.');
    expect(errorMessage('invite_cap', 'You have 50 unused invite links.')).toBe('You have 50 unused invite links.');
    expect(errorMessage('email_taken', 'ignored server text')).toBe('This email is already registered. Log in.');
  });

  it('explains publish field errors on the card', () => {
    expect(publishErrorMessage({ error: 'invalid_input', fields: { startAt: 'start_in_past' } })).toBe(
      'The start time has already passed. Use Change start time, or create a new auction.',
    );
    expect(publishErrorMessage({ error: 'conflict', fields: { invites: 'too_few_invites' } })).toBe(
      'Invite at least 3 sellers before publishing.',
    );
    expect(publishErrorMessage({ error: 'invalid_input', fields: { zzz: 'weird' } })).toMatch(/not valid/);
    expect(publishErrorMessage({ error: 'conflict' })).toBeNull();
  });

  it('shows the start_in_past message under the start field of the create form', () => {
    expect(serverFieldErrors({ error: 'invalid_input', fields: { startAt: 'start_in_past' } }).startAt).toMatch(
      /already passed/,
    );
  });
});
