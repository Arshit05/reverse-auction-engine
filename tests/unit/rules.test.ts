import { describe, expect, it } from 'vitest';
import { MAX_PAISE } from '../../src/shared/money.ts';
import {
  applyExtension,
  checkOverride,
  isUnusualBid,
  nextValidBid,
  rankStandings,
  resolveEndState,
  rules,
  validateBid,
} from '../../src/shared/rules.ts';
import type { PriceContext } from '../../src/shared/types.ts';

const ctx = (over: Partial<PriceContext> = {}): PriceContext => ({
  ceilingPaise: 100_000,
  stepPaise: 1_000,
  ownBestPaise: null,
  l1Paise: null,
  ...over,
});
const bid = (amountPaise: number, over: Partial<PriceContext> = {}, confirmedUnusual = false) =>
  validateBid({ ...ctx(over), amountPaise, confirmedUnusual });

describe('validateBid', () => {
  it('rejects malformed amounts (SEC-040 defence in depth)', () => {
    for (const amount of [0, -1, 1.5, Number.NaN, MAX_PAISE + 1]) {
      expect(bid(amount)).toBe('invalid_input');
    }
  });

  it('AR-1: ceiling itself is allowed, one paisa above is rejected', () => {
    expect(bid(100_000)).toBeNull();
    expect(bid(100_001)).toBe('above_ceiling');
  });

  it('AR-2: must beat own last bid by at least step', () => {
    const own = { ownBestPaise: 90_000 };
    expect(bid(89_000, own)).toBeNull();
    expect(bid(89_001, own)).toBe('own_step');
    expect(bid(90_000, own)).toBe('own_step');
  });

  it('AR-3: equal to L1 rejected; within step of L1 rejected; exactly step below accepted', () => {
    const l1 = { l1Paise: 80_000 };
    expect(bid(80_000, l1)).toBe('equals_l1');
    expect(bid(79_001, l1)).toBe('l1_step');
    expect(bid(79_000, l1)).toBeNull();
  });

  it('AR-3: a bid above L1 (improving own rank only) is allowed', () => {
    expect(bid(85_000, { l1Paise: 80_000, ownBestPaise: 90_000 })).toBeNull();
  });

  it('AR-2 and AR-3 when the bidder is L1', () => {
    const self = { l1Paise: 80_000, ownBestPaise: 80_000 };
    expect(bid(79_500, self)).toBe('own_step');
    expect(bid(79_000, self)).toBeNull();
  });

  it('AR-6: more than 10% below L1 needs confirmation; exactly 10% does not', () => {
    const l1 = { l1Paise: 80_000 };
    expect(bid(72_000, l1)).toBeNull(); // exactly 10% below
    expect(bid(71_999, l1)).toBe('needs_confirmation');
    expect(bid(71_999, l1, true)).toBeNull();
  });

  it('AR-6: no L1 means nothing is unusual', () => {
    expect(bid(1)).toBeNull();
  });
});

describe('isUnusualBid', () => {
  it('uses integer maths at the boundary and at the money maximum', () => {
    expect(isUnusualBid(9, 10)).toBe(false);
    expect(isUnusualBid(8, 10)).toBe(true);
    expect(isUnusualBid(1, null)).toBe(false);
    expect(isUnusualBid(MAX_PAISE * 0.9, MAX_PAISE)).toBe(false);
    expect(isUnusualBid(MAX_PAISE * 0.9 - 1, MAX_PAISE)).toBe(true);
  });
});

describe('nextValidBid', () => {
  it('is the ceiling with no L1 and no own bid', () => {
    expect(nextValidBid(ctx())).toBe(100_000);
  });
  it('is L1 - step when L1 exists', () => {
    expect(nextValidBid(ctx({ l1Paise: 80_000, ownBestPaise: 95_000 }))).toBe(79_000);
  });
  it('never exceeds own - step', () => {
    expect(nextValidBid(ctx({ ownBestPaise: 50_000 }))).toBe(49_000);
    expect(nextValidBid(ctx({ l1Paise: 80_000, ownBestPaise: 80_000 }))).toBe(79_000);
  });
  it('is null when it would be zero or below', () => {
    expect(nextValidBid(ctx({ l1Paise: 1_000 }))).toBeNull();
    expect(nextValidBid(ctx({ l1Paise: 1_001 }))).toBe(1);
  });
  it('always passes validateBid on price (confirmed if unusual)', () => {
    const c = ctx({ l1Paise: 80_000, ownBestPaise: 82_000 });
    const next = nextValidBid(c);
    expect(next).not.toBeNull();
    expect(validateBid({ ...c, amountPaise: next!, confirmedUnusual: true })).toBeNull();
  });
});

describe('rankStandings (AR-4)', () => {
  it('orders by amount then earlier sequence and ranks 1..n', () => {
    const input = [
      { sellerId: 'c', bestPaise: 70_000, bestSeq: 9 },
      { sellerId: 'b', bestPaise: 60_000, bestSeq: 5 },
      { sellerId: 'a', bestPaise: 60_000, bestSeq: 3 },
    ];
    const ranked = rankStandings(input);
    expect(ranked.map((r) => [r.sellerId, r.rank])).toEqual([['a', 1], ['b', 2], ['c', 3]]);
    expect(input[0]?.sellerId).toBe('c'); // input not mutated
  });
  it('handles an empty list', () => {
    expect(rankStandings([])).toEqual([]);
  });
});

describe('applyExtension (AR-5)', () => {
  const endAt = new Date('2026-12-07T10:00:00.000Z');
  const at = (msBeforeEnd: number) => new Date(endAt.getTime() - msBeforeEnd);
  const run = (msBeforeEnd: number, extCount = 0, l1Changed = true) =>
    applyExtension({ now: at(msBeforeEnd), endAt, extCount, l1Changed });

  it('extends by 2 minutes from the current end on an L1 change inside the last 2 minutes', () => {
    const result = run(60_000);
    expect(result.endAt.toISOString()).toBe('2026-12-07T10:02:00.000Z');
    expect(result.extCount).toBe(1);
  });
  it('does not extend with exactly 2 minutes left', () => {
    expect(run(120_000).extCount).toBe(0);
    expect(run(119_999).extCount).toBe(1);
  });
  it('does not extend without an L1 change', () => {
    expect(run(1_000, 0, false)).toEqual({ endAt, extCount: 0 });
  });
  it('allows the 10th extension and refuses the 11th', () => {
    expect(run(1_000, 9).extCount).toBe(10);
    expect(run(1_000, 10)).toEqual({ endAt, extCount: 10 });
  });
  it('does not extend at or after end time', () => {
    expect(run(0).extCount).toBe(0);
    expect(run(-1).extCount).toBe(0);
  });
  it('returns a new Date, not the input instance', () => {
    expect(run(1_000, 10).endAt).not.toBe(endAt);
  });
});

describe('resolveEndState (AR-8)', () => {
  it('no bids', () => {
    expect(resolveEndState({ bestPaise: null, reservePaise: 50_000 })).toBe('no_bids');
  });
  it('awarded with no reserve, at reserve, below reserve; not met above reserve', () => {
    expect(resolveEndState({ bestPaise: 90_000, reservePaise: null })).toBe('awarded');
    expect(resolveEndState({ bestPaise: 50_000, reservePaise: 50_000 })).toBe('awarded');
    expect(resolveEndState({ bestPaise: 49_999, reservePaise: 50_000 })).toBe('awarded');
    expect(resolveEndState({ bestPaise: 50_001, reservePaise: 50_000 })).toBe('reserve_not_met');
  });
});

describe('checkOverride (PRD 3.4)', () => {
  const deadline = new Date('2026-12-08T10:00:00.000Z');
  const base = {
    state: 'awarded' as const,
    overridden: false,
    now: new Date(deadline.getTime() - 1),
    deadline,
    reason: 'Better delivery record',
    currentWinnerId: 'w',
    targetId: 't',
    targetApproved: true,
    targetBestPaise: 50_000,
    reservePaise: 50_000 as number | null,
  };

  it('allows a valid override, including target exactly at reserve', () => {
    expect(checkOverride(base)).toBeNull();
    expect(checkOverride({ ...base, reservePaise: null, targetBestPaise: 99_999 })).toBeNull();
  });
  it('only from awarded', () => {
    for (const state of ['no_bids', 'reserve_not_met', 'cancelled', 'live'] as const) {
      expect(checkOverride({ ...base, state })).toBe('not_awarded');
    }
  });
  it('once only', () => {
    expect(checkOverride({ ...base, overridden: true })).toBe('already_overridden');
  });
  it('window closes at the deadline', () => {
    expect(checkOverride({ ...base, now: deadline })).toBe('window_closed');
  });
  it('reason needs 10 characters after trimming', () => {
    expect(checkOverride({ ...base, reason: '123456789' })).toBe('reason_too_short');
    expect(checkOverride({ ...base, reason: '   123456789   ' })).toBe('reason_too_short');
    expect(checkOverride({ ...base, reason: '1234567890' })).toBeNull();
  });
  it('target rules: different, approved, has a bid, at or below reserve', () => {
    expect(checkOverride({ ...base, targetId: 'w' })).toBe('same_winner');
    expect(checkOverride({ ...base, targetApproved: false })).toBe('not_approved');
    expect(checkOverride({ ...base, targetBestPaise: null })).toBe('no_bid');
    expect(checkOverride({ ...base, targetBestPaise: 50_001 })).toBe('above_reserve');
  });
});

describe('rules object', () => {
  it('implements the shared Rules contract', () => {
    expect(rules.validateBid).toBe(validateBid);
    expect(Object.keys(rules)).toHaveLength(7);
  });
});
