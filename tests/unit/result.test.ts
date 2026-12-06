// T11: result builders (PRD 3.4 table, FR-16, FR-60), seller leak checks (SEC-031, PRD rev 4),
// override error mapping and CSV injection defence (SEC-045).
import { describe, expect, it } from 'vitest';
import { csvCell, exportCells, toCsv, type ExportRow } from '../../src/server/engine/export.ts';
import { buyerResult, sellerResult, type ResultData } from '../../src/server/engine/result.ts';
import type { AuctionState } from '../../src/shared/types.ts';

const AUCTION = '11111111-1111-4111-8111-111111111111';
const BUYER = '22222222-2222-4222-8222-222222222222';
const S1 = '33333333-3333-4333-8333-333333333333'; // L1, auto winner
const S2 = '44444444-4444-4444-8444-444444444444'; // L2, selected by override
const S3 = '55555555-5555-4555-8555-555555555555'; // L3, above reserve
const S4 = '66666666-6666-4666-8666-666666666666'; // invited, no bid
const AUTO_ID = '77777777-7777-4777-8777-777777777777';
const OVR_ID = '88888888-8888-4888-8888-888888888888';
const RESERVE = 87_654;
const REASON = 'Better delivery record SECRET-REASON';
const CLOSED = new Date('2026-12-06T10:30:00Z');
const DEADLINE = new Date('2026-12-07T10:30:00Z');
const OVERRIDE_AT = new Date('2026-12-06T12:00:00Z');

const standings = [
  { sellerId: S1, bestPaise: 80_000, bestSeq: 5, rank: 1, approved: true, companyName: 'Alpha Steel' },
  { sellerId: S2, bestPaise: 85_000, bestSeq: 4, rank: 2, approved: true, companyName: 'Beta Metals' },
  { sellerId: S3, bestPaise: 90_000, bestSeq: 3, rank: 3, approved: true, companyName: 'Gamma Iron' },
];
const auto = {
  id: AUTO_ID, seller_id: S1, amount_paise: '80000', kind: 'auto' as const, reason: null,
  created_at: CLOSED, company_name: 'Alpha Steel',
};
const ovr = {
  id: OVR_ID, seller_id: S2, amount_paise: '85000', kind: 'override' as const, reason: REASON,
  created_at: OVERRIDE_AT, company_name: 'Beta Metals',
};

function data(opts: { state?: AuctionState; overridden?: boolean; now?: Date; bids?: boolean } = {}): ResultData {
  const state = opts.state ?? 'awarded';
  const awarded = state === 'awarded';
  const overridden = opts.overridden ?? false;
  return {
    auction: {
      id: AUCTION, buyer_id: BUYER, product: 'Steel', qty: 10, unit: 'kg', delivery_terms: 'FOB', state,
      start_at: new Date('2026-12-06T10:00:00Z'), end_at: CLOSED, ceiling_paise: '100000',
      reserve_paise: String(RESERVE), cancel_reason: state === 'cancelled' ? 'Specification changed' : null,
      override_deadline: awarded ? DEADLINE : null, overridden,
      current_award_id: awarded ? (overridden ? OVR_ID : AUTO_ID) : null,
      now: opts.now ?? new Date('2026-12-06T11:00:00Z'),
    },
    awards: awarded ? (overridden ? [auto, ovr] : [auto]) : [],
    standings: opts.bids === false ? [] : standings,
  };
}
const AFTER_WINDOW = new Date('2026-12-08T00:00:00Z');

describe('sellerResult, PRD 3.4 table', () => {
  it('during the window, no override', () => {
    const d = data();
    expect(sellerResult(d, S1)).toMatchObject({
      outcome: 'won', rank: 1, changeableUntil: DEADLINE.toISOString(), changedAt: null, wonBySelection: false,
    });
    expect(sellerResult(d, S2)).toMatchObject({ outcome: 'not_won', rank: 2, changeableUntil: DEADLINE.toISOString() });
    expect(sellerResult(d, S4)).toMatchObject({ outcome: 'not_won', rank: null, bidPlaced: false, changeableUntil: null });
  });

  it('after the window, no override', () => {
    const d = data({ now: AFTER_WINDOW });
    expect(sellerResult(d, S1)).toMatchObject({ outcome: 'won', rank: 1, changeableUntil: null, changedAt: null });
    expect(sellerResult(d, S3)).toMatchObject({ outcome: 'not_won', rank: 3, changeableUntil: null });
  });

  it('after override: original winner keeps rank 1, sees the change time; new winner by selection', () => {
    const d = data({ overridden: true });
    expect(sellerResult(d, S1)).toMatchObject({
      outcome: 'not_won', rank: 1, changedAt: OVERRIDE_AT.toISOString(), changeableUntil: null, wonBySelection: false,
    });
    expect(sellerResult(d, S2)).toMatchObject({ outcome: 'won', rank: 2, wonBySelection: true, changedAt: null });
    expect(sellerResult(d, S3)).toMatchObject({ outcome: 'not_won', rank: 3, changedAt: null, wonBySelection: false });
  });

  it('cancelled shows the reason and no rank', () => {
    expect(sellerResult(data({ state: 'cancelled' }), S1)).toMatchObject({
      outcome: 'cancelled', rank: null, cancelReason: 'Specification changed', auction: { state: 'cancelled' },
    });
  });

  it('no result before the end', () => {
    for (const state of ['draft', 'scheduled', 'live'] as const) {
      expect(sellerResult(data({ state }), S1)).toBeNull();
      expect(buyerResult(data({ state }))).toBeNull();
    }
  });
});

describe('sellerResult leak checks (SEC-031, PRD rev 4)', () => {
  const assertClean = (value: unknown, self: string) => {
    const json = JSON.stringify(value);
    for (const other of [S1, S2, S3, S4, BUYER].filter((id) => id !== self)) expect(json).not.toContain(other);
    for (const name of ['Alpha', 'Beta', 'Gamma']) expect(json).not.toContain(name);
    for (const price of ['80000', '85000', '90000', String(RESERVE)]) expect(json).not.toContain(price);
    expect(json.toLowerCase()).not.toContain('reserve');
    expect(json).not.toContain('no_bids');
    expect(json).not.toContain('SECRET-REASON');
    expect(json).not.toContain(OVR_ID);
    expect(json).not.toContain(AUTO_ID);
  };

  it('no other identity, price, reserve or override reason in any seller view', () => {
    for (const d of [data(), data({ overridden: true }), data({ now: AFTER_WINDOW }), data({ state: 'cancelled' }),
      data({ state: 'reserve_not_met' }), data({ state: 'no_bids', bids: false })]) {
      for (const s of [S1, S2, S3, S4]) assertClean(sellerResult(d, s), s);
    }
  });

  it('No Bids and Reserve Price Not Met give identical payloads: "Closed, no winner", no rank', () => {
    for (const s of [S1, S2, S3, S4]) {
      const missed = sellerResult(data({ state: 'reserve_not_met' }), s);
      const none = sellerResult(data({ state: 'no_bids' }), s);
      expect(missed).toMatchObject({ outcome: 'no_winner', rank: null, auction: { state: 'closed_no_winner' } });
      // Only bidPlaced may differ: the seller knows whether they bid.
      expect({ ...missed, bidPlaced: null }).toEqual({ ...none, bidPlaced: null });
    }
  });

  it('copies allow-listed keys only', () => {
    expect(Object.keys(sellerResult(data(), S1)!).sort()).toEqual([
      'auction', 'bidPlaced', 'cancelReason', 'changeableUntil', 'changedAt', 'outcome', 'rank', 'wonBySelection',
    ]);
    expect(Object.keys(sellerResult(data(), S1)!.auction).sort()).toEqual([
      'deliveryTerms', 'endAt', 'id', 'product', 'qty', 'startAt', 'state', 'unit',
    ]);
  });
});

describe('buyerResult (FR-16)', () => {
  it('awarded within the window: winner, savings, eligible candidates only', () => {
    const r = buyerResult(data())!;
    expect(r.auction.state).toBe('awarded');
    expect(r.award).toMatchObject({ sellerId: S1, companyName: 'Alpha Steel', amountPaise: 80_000, kind: 'auto' });
    expect(r.originalAward).toBeNull();
    expect(r.savingsPaise).toBe(20_000);
    expect(r.overrideDeadline).toBe(DEADLINE.toISOString());
    // S1 is the winner, S3 is above the reserve.
    expect(r.candidates).toEqual([{ sellerId: S2, companyName: 'Beta Metals', bestPaise: 85_000, rank: 2 }]);
  });

  it('unapproved bidders are not candidates', () => {
    const d = data();
    d.standings = d.standings.map((s) => (s.sellerId === S2 ? { ...s, approved: false } : s));
    expect(buyerResult(d)!.candidates).toEqual([]);
  });

  it('after override: current and original award, reason for the buyer, no candidates', () => {
    const r = buyerResult(data({ overridden: true }))!;
    expect(r.award).toMatchObject({ sellerId: S2, amountPaise: 85_000, kind: 'override', reason: REASON });
    expect(r.originalAward).toMatchObject({ sellerId: S1, amountPaise: 80_000, kind: 'auto' });
    expect(r.savingsPaise).toBe(15_000);
    expect(r.overridden).toBe(true);
    expect(r.candidates).toEqual([]);
  });

  it('after the window: no candidates', () => {
    expect(buyerResult(data({ now: AFTER_WINDOW }))!.candidates).toEqual([]);
  });

  it('buyer sees the real end state', () => {
    for (const state of ['no_bids', 'reserve_not_met', 'cancelled'] as const) {
      const r = buyerResult(data({ state }))!;
      expect(r.auction.state).toBe(state);
      expect(r.award).toBeNull();
      expect(r.overrideDeadline).toBeNull();
      expect(r.candidates).toEqual([]);
    }
  });
});

describe('CSV (SEC-045)', () => {
  it('neutralises formula cells and quotes per RFC 4180', () => {
    for (const bad of ['=1+1', '+1', '-1', '@SUM(A1)', '\tx', '\rx']) {
      expect(csvCell(bad).startsWith(`"'`)).toBe(true);
    }
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell('a,b\r\nc')).toBe('"a,b\r\nc"');
    expect(csvCell(null)).toBe('""');
    expect(csvCell('Alpha Steel')).toBe('"Alpha Steel"');
  });

  it('maps an override row with both sellers, both prices and the reason', () => {
    const row: ExportRow = {
      id: '9', type: 'award_override', created_at: OVERRIDE_AT,
      data: { sellerId: S2, amountPaise: 85_000, originalSellerId: S1, originalAmountPaise: 80_000, reason: REASON, tcVersion: 'v0' },
      seller_company: 'Beta Metals', seller_gstin: '27AAAAA0000A1Z5', previous_company: 'Alpha Steel',
    };
    expect(exportCells(row)).toEqual([
      '9', OVERRIDE_AT.toISOString(), 'award_override', 'Beta Metals', '27AAAAA0000A1Z5', '850.00',
      'Alpha Steel', '800.00', REASON, 'buyer override, T&C v0',
    ]);
  });

  it('a malicious company name cannot become a formula', () => {
    const row: ExportRow = {
      id: '1', type: 'bid_accepted', created_at: CLOSED, data: { sellerId: S1, amountPaise: 80_000 },
      seller_company: '=cmd|"/c calc"!A1', seller_gstin: null, previous_company: null,
    };
    const line = toCsv([row]).split('\r\n')[1]!;
    expect(line).toContain(`"'=cmd|""/c calc""!A1"`);
    expect(line).not.toMatch(/(^|,)"=/);
  });
});
