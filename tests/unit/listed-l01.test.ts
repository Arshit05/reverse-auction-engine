// L01 (rev 9) pure rules: Listed start decision, no Listed lazy promotion, cancel from Waiting,
// per-auction participation status and the seller-visible Waiting state (FR-77, FR-78, SEC-098, SEC-100).
import { describe, expect, it } from 'vitest';
import { ELIGIBLE_SQL } from '../../src/server/api/setup-db.ts';
import { checkEligibility } from '../../src/server/engine/bid.ts';
import { cancelDenial } from '../../src/server/engine/cancel.ts';
import { MIN_LISTED_PARTICIPANTS, startState } from '../../src/server/engine/close.ts';
import { participantStatus } from '../../src/server/engine/snapshot.ts';
import { sellerVisibleState } from '../../src/shared/rules.ts';
import { auctionPath, stateLabel } from '../../src/web/pages/setup/format.ts';

const ok = { invited: true, eligible: true, rules_ok: true, started: true, before_end: true };

describe('start decision (FR-78)', () => {
  it('Private always goes Live; Listed needs at least 2 approved', () => {
    expect(MIN_LISTED_PARTICIPANTS).toBe(2);
    expect(startState('private', 0)).toBe('live');
    expect(startState('listed', 0)).toBe('waiting');
    expect(startState('listed', 1)).toBe('waiting');
    expect(startState('listed', 2)).toBe('live');
    expect(startState('listed', 7)).toBe('live');
  });
});

describe('bid eligibility (SEC-100: no Listed lazy promotion)', () => {
  it('Scheduled Listed after its start and Waiting answer not_started', () => {
    expect(checkEligibility({ state: 'scheduled', visibility: 'listed' }, ok)).toBe('not_started');
    expect(checkEligibility({ state: 'waiting', visibility: 'listed' }, ok)).toBe('not_started');
  });

  it('Scheduled Private after its start is still accepted (lazy start unchanged); Live Listed bids', () => {
    expect(checkEligibility({ state: 'scheduled', visibility: 'private' }, ok)).toBeNull();
    expect(checkEligibility({ state: 'live', visibility: 'listed' }, ok)).toBeNull();
  });

  it('access checks come first: not invited, then not eligible for this auction', () => {
    expect(checkEligibility({ state: 'live', visibility: 'listed' }, { ...ok, invited: false, eligible: false }))
      .toBe('not_invited');
    expect(checkEligibility({ state: 'live', visibility: 'listed' }, { ...ok, eligible: false })).toBe('not_approved');
  });
});

describe('cancel from Waiting (ARCH 16.4)', () => {
  it('is allowed with no end-time check, like Draft', () => {
    expect(cancelDenial('waiting', true)).toBeNull();
    expect(cancelDenial('waiting', false)).toBeNull();
    expect(cancelDenial('scheduled', true)).toBe('conflict');
  });
});

describe('per-auction participation status (ARCH 16.4a)', () => {
  it('eligible means approved whatever the pair says; otherwise the pair status', () => {
    expect(participantStatus({ eligible: true, status: null })).toBe('approved');
    expect(participantStatus({ eligible: true, status: 'pending' })).toBe('approved');
    expect(participantStatus({ eligible: false, status: 'rejected' })).toBe('rejected');
    expect(participantStatus({ eligible: false, status: null })).toBe('pending');
  });

  it('the shared SQL rule needs an accepted invitation and an approved pair or request for this auction', () => {
    const sql = ELIGIBLE_SQL.replace(/\s+/g, ' ');
    expect(sql.startsWith("(i.used_at IS NOT NULL AND (p.status = 'approved' OR EXISTS (")).toBe(true);
    expect(sql).toContain("jr.auction_id = i.auction_id AND jr.seller_id = i.seller_id AND jr.status = 'approved'");
    expect(sql).not.toContain('i.kind'); // keyed on the request, not on the invitation kind (R9-6)
  });
});

describe('Waiting as sellers and the web see it', () => {
  it('passes through to sellers and opens the live room', () => {
    expect(sellerVisibleState('waiting')).toBe('waiting');
    expect(stateLabel('waiting')).toBe('Waiting for a new start time');
    expect(auctionPath('seller', 'x', 'waiting')).toBe('/seller/auctions/x/live');
  });
});
