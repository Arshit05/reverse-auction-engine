import { describe, expect, it } from 'vitest';
import type { SellerResult } from '../../src/shared/types.ts';
import { noResultMessage, overrideErrorMessage, sellerHeadline } from '../../src/web/pages/result/format.ts';

const base: SellerResult = {
  auction: { id: 'x', product: 'p', qty: 1, unit: 'kg', deliveryTerms: 'd', startAt: '', endAt: '', state: 'awarded' },
  outcome: 'won', rank: 1, bidPlaced: true, changeableUntil: null, changedAt: null, wonBySelection: false, cancelReason: null,
};

describe('override error messages (409 codes)', () => {
  it('maps every conflict code to its own sentence', () => {
    const codes: [string, string][] = [
      ['form', 'not_awarded'], ['form', 'already_overridden'], ['form', 'window_closed'],
      ['sellerId', 'same_winner'], ['sellerId', 'not_approved'], ['sellerId', 'no_bid'], ['sellerId', 'above_reserve'],
    ];
    const messages = codes.map(([k, v]) => overrideErrorMessage({ error: 'conflict', fields: { [k]: v } }));
    expect(new Set(messages).size).toBe(codes.length);
    for (const m of messages) expect(m).not.toMatch(/Reload the page|wrong/);
  });
  it('handles reason, auth and unknown errors', () => {
    expect(overrideErrorMessage({ error: 'invalid_input', fields: { reason: 'reason_length' } })).toMatch(/10 characters/);
    expect(overrideErrorMessage({ error: 'forbidden' })).toMatch(/not available/);
    expect(overrideErrorMessage({ error: 'internal_error' })).toMatch(/Something went wrong/);
    expect(noResultMessage({ error: 'conflict', fields: { form: 'no_result_yet' } })).toMatch(/not ended/);
  });
});

describe('seller headline', () => {
  it('uses words for every outcome', () => {
    expect(sellerHeadline(base)).toBe('You won this auction.');
    expect(sellerHeadline({ ...base, outcome: 'not_won', changedAt: 't' })).toBe('Not won: the buyer changed the award.');
    expect(sellerHeadline({ ...base, outcome: 'not_won' })).toBe('Not won.');
    expect(sellerHeadline({ ...base, outcome: 'no_winner' })).toBe('Closed, no winner.');
    expect(sellerHeadline({ ...base, outcome: 'cancelled' })).toBe('This auction was cancelled.');
  });
});
