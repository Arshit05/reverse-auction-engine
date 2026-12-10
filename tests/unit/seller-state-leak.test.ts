// T19: sellers never see a reserve-related state name or field (FR-60, FR-61, SEC-031).
import { describe, expect, it } from 'vitest';
import { sellerHome } from '../../src/server/api/routes/auctions.ts';
import { loadAuctionData, snapshotFor, type AuctionData } from '../../src/server/engine/snapshot.ts';
import { publish } from '../../src/server/realtime/broadcast.ts';
import { sellerVisibleState } from '../../src/shared/rules.ts';
import type { AuctionState, AuctionUpdate } from '../../src/shared/types.ts';
import { auctionPath, stateLabel } from '../../src/web/pages/setup/format.ts';

const AUCTION = '11111111-1111-4111-8111-111111111111';
const BUYER = '22222222-2222-4222-8222-222222222222';
const S1 = '33333333-3333-4333-8333-333333333333';
const S2 = '44444444-4444-4444-8444-444444444444';
const RESERVE = 87_654;
const END_STATES: AuctionState[] = ['no_bids', 'reserve_not_met'];

const inv = (sellerId: string, status: 'approved' | 'pending', n: number) => ({
  invitation_id: `0000000${n}-0000-4000-8000-000000000000`, seller_id: sellerId, accepted: true, active: true,
  rules_ok: true, status, reject_reason: null, company_name: `Co ${n}`, gstin: `27AAAAA000${n}A1Z5`,
  contact_name: `C${n}`, contact_phone: `+91980000000${n}`, email: `s${n}@example.com`,
});

const data = (state: AuctionState): AuctionData => ({
  auction: {
    id: AUCTION, buyer_id: BUYER, product: 'Steel', qty: 10, unit: 'kg', delivery_terms: 'FOB', state,
    start_at: new Date('2026-12-06T10:00:00Z'), end_at: new Date('2026-12-06T10:30:00Z'), ext_count: 0,
    seq: '42', ceiling_paise: '100000', reserve_paise: String(RESERVE), step_paise: '100',
    cancel_reason: null, tc_version: 'tc-v1', l1_paise: null, now: new Date('2026-12-06T10:40:00Z'),
  },
  invitations: [inv(S1, 'approved', 1), inv(S2, 'pending', 2)],
  standings: [],
  feed: [],
});

describe('seller-visible state mapping (FR-60, FR-61)', () => {
  it('maps both reserve-related end states to closed_no_winner and leaves the rest alone', () => {
    expect(sellerVisibleState('no_bids')).toBe('closed_no_winner');
    expect(sellerVisibleState('reserve_not_met')).toBe('closed_no_winner');
    for (const s of ['draft', 'scheduled', 'live', 'closed', 'cancelled', 'awarded'] as const) {
      expect(sellerVisibleState(s)).toBe(s);
    }
  });

  it('UI label and route for sellers', () => {
    expect(stateLabel('closed_no_winner')).toBe('Closed, no winner');
    expect(auctionPath('seller', AUCTION, 'closed_no_winner')).toMatch(/\/result$/);
  });
});

describe.each(END_STATES)('leak check, real state %s', (real) => {
  const leaks = (value: unknown) => {
    const json = JSON.stringify(value);
    expect(json).not.toContain('no_bids');
    expect(json).not.toContain('reserve_not_met');
    expect(json.toLowerCase()).not.toContain('reserve');
    expect(json).not.toContain(String(RESERVE));
  };

  it('snapshot (HTTP + socket join path) for approved and pending sellers', () => {
    for (const id of [S1, S2]) {
      const s = snapshotFor(data(real), { id, role: 'seller' })!;
      expect(s.state).toBe('closed_no_winner');
      leaks(s);
    }
  });

  it('socket broadcast to seller rooms shows closed_no_winner; buyer room keeps the real state', () => {
    const sent: [string, AuctionUpdate][] = [];
    publish(data(real), { size: () => 1, emit: (r, u) => void sent.push([r, u]) });
    const buyer = sent.filter(([, u]) => u.snapshot.view === 'buyer');
    const sellers = sent.filter(([, u]) => u.snapshot.view !== 'buyer');
    expect(buyer).toHaveLength(1);
    expect(buyer[0]![1].snapshot.state).toBe(real);
    expect(sellers).toHaveLength(2);
    for (const [, u] of sellers) {
      expect(u.snapshot.state).toBe('closed_no_winner');
      leaks(u);
    }
  });

  it('seller home list item (HTTP)', () => {
    const row = {
      id: AUCTION, product: 'Steel', qty: 10, unit: 'kg', delivery_terms: 'FOB', state: real,
      start_at: new Date('2026-12-06T10:00:00Z'), end_at: new Date('2026-12-06T10:30:00Z'),
      approval_status: 'approved' as const, buyer_id: BUYER,
    };
    const item = sellerHome(row);
    expect(item.state).toBe('closed_no_winner');
    leaks(item);
  });
});

it('loadAuctionData is unaffected (buyer snapshot keeps real state)', () => {
  expect(typeof loadAuctionData).toBe('function');
  expect(snapshotFor(data('reserve_not_met'), { id: BUYER, role: 'buyer' })!.state).toBe('reserve_not_met');
});
