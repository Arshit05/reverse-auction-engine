import { describe, expect, it } from 'vitest';
import { auctionInputSchema } from '../../src/shared/schemas.ts';
import {
  auctionPath,
  fieldErrors,
  formatIST,
  istInputToIso,
  serverFieldErrors,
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

  it('links drafts nowhere, open auctions to the room and ended ones to the result', () => {
    expect(auctionPath('buyer', 'a', 'draft')).toBeNull();
    expect(auctionPath('seller', 'a', 'live')).toBe('/seller/auctions/a/live');
    expect(auctionPath('seller', 'a', 'cancelled')).toBe('/seller/auctions/a/result');
  });
});
