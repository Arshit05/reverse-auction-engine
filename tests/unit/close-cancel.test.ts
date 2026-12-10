// T07 pure rules: cancel state rule, reason length, HTTP status mapping.
import { describe, expect, it } from 'vitest';
import { statusFor } from '../../src/server/api/routes/cancel.ts';
import { cancelDenial, isValidReason } from '../../src/server/engine/cancel.ts';
import type { AuctionState } from '../../src/shared/types.ts';

describe('cancelDenial (PRD 3.3, FR-17)', () => {
  it('allows draft, scheduled and live before the end time', () => {
    for (const state of ['draft', 'scheduled', 'live'] as const) expect(cancelDenial(state, false)).toBeNull();
  });

  it('blocks scheduled and live at or after the end time', () => {
    expect(cancelDenial('live', true)).toBe('conflict');
    expect(cancelDenial('scheduled', true)).toBe('conflict');
  });

  it('allows a draft whatever its planned end time', () => {
    expect(cancelDenial('draft', true)).toBeNull();
  });

  it('blocks every end state', () => {
    const ended: AuctionState[] = ['closed', 'cancelled', 'awarded', 'no_bids', 'reserve_not_met'];
    for (const state of ended) {
      expect(cancelDenial(state, false)).toBe('conflict');
      expect(cancelDenial(state, true)).toBe('conflict');
    }
  });
});

describe('isValidReason (SEC-047)', () => {
  it('accepts 10 to 500 characters', () => {
    expect(isValidReason('a'.repeat(10))).toBe(true);
    expect(isValidReason('a'.repeat(500))).toBe(true);
  });

  it('rejects shorter or longer', () => {
    expect(isValidReason('a'.repeat(9))).toBe(false);
    expect(isValidReason('a'.repeat(501))).toBe(false);
  });

  it('counts characters, not UTF-16 units, as the DB does', () => {
    expect(isValidReason('\u{1F600}'.repeat(5))).toBe(false); // 10 UTF-16 units, 5 characters
    expect(isValidReason('\u{1F600}'.repeat(10))).toBe(true);
    expect(isValidReason('\u{1F600}'.repeat(300))).toBe(true); // 600 units, 300 characters
  });
});

describe('statusFor', () => {
  it('maps engine errors to HTTP status codes', () => {
    expect(statusFor('invalid_input')).toBe(400);
    expect(statusFor('forbidden')).toBe(403);
    expect(statusFor('not_found')).toBe(404);
    expect(statusFor('conflict')).toBe(409);
    expect(statusFor('internal_error')).toBe(500);
  });
});
