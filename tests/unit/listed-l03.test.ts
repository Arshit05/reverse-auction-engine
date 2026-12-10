// L03 (rev 9) pure parts: business-name rules (SEC-106), request/reschedule schemas, the listing and
// request allow-list mappings (SEC-095, SEC-099), per-user limits (SEC-104).
import { describe, expect, it } from 'vitest';
import { parseInput } from '../../src/server/api/http.ts';
import {
  buyerJoinRequest, sellerAuctionStatus, sellerJoinRequest, type OwnRequestRow, type OwnerRequestRow,
} from '../../src/server/api/routes/join-requests.ts';
import { listingStatus, sellerListing, type ListingRow } from '../../src/server/api/routes/listed.ts';
import { createUserLimiter } from '../../src/server/auth/user-limits.ts';
import {
  accountUpdateSchema, auctionInputSchema, joinRequestSchema, normaliseDisplayName, rejectRequestSchema,
} from '../../src/shared/schemas.ts';

const PROFILE = { companyName: 'Co', gstin: '27AAPFU0939F1ZV', contactName: 'N', contactPhone: '+919800000000' };

describe('business name (SEC-106)', () => {
  const name = (displayName: unknown) => parseInput(accountUpdateSchema, { displayName });

  it('trims and collapses inner whitespace', () => {
    expect(normaliseDisplayName('  Acme \t  Traders  ')).toBe('Acme Traders');
    const r = name(' Acme   Traders ');
    expect(r.ok && r.data.displayName).toBe('Acme Traders');
  });

  it('rejects @, control, zero-width and format characters, empty and > 80 code points', () => {
    expect(name('sales@acme.in')).toMatchObject({ ok: false, error: { fields: { displayName: 'invalid_at_sign' } } });
    for (const bad of ['Acme\u200BTraders', 'Acme\u0007', 'Acme\nTraders', '\uFEFFAcme', 'Acme\u202E']) {
      expect(name(bad)).toMatchObject({ ok: false, error: { fields: { displayName: 'invalid_characters' } } });
    }
    expect(name('   ')).toMatchObject({ ok: false, error: { fields: { displayName: 'invalid_length' } } });
    expect(name('a'.repeat(81))).toMatchObject({ ok: false, error: { fields: { displayName: 'invalid_length' } } });
    expect(name('\u{1F600}'.repeat(80)).ok).toBe(true); // 80 code points, 160 UTF-16 units
    expect(name('<script>alert(1)</script>').ok).toBe(true); // stored as text; React renders it escaped
  });

  it('is strict: unknown keys are rejected', () => {
    expect(parseInput(accountUpdateSchema, { displayName: 'Acme', role: 'seller' }).ok).toBe(false);
  });
});

describe('rev 9 request schemas', () => {
  it('join request: consent:true always; profile optional; strict', () => {
    expect(parseInput(joinRequestSchema, { consent: true }).ok).toBe(true);
    expect(parseInput(joinRequestSchema, { profile: PROFILE, consent: true }).ok).toBe(true);
    for (const consent of [undefined, false, 'true']) {
      expect(parseInput(joinRequestSchema, { profile: PROFILE, consent })).toMatchObject({
        ok: false, error: { fields: { consent: 'consent_required' } },
      });
    }
    expect(parseInput(joinRequestSchema, { consent: true, email: 'x@example.com' }).ok).toBe(false);
    expect(parseInput(joinRequestSchema, { consent: true, profile: { ...PROFILE, gstin: 'bad' } }).ok).toBe(false);
  });

  it('reject needs a 10..500 character reason', () => {
    expect(parseInput(rejectRequestSchema, {}).ok).toBe(false);
    expect(parseInput(rejectRequestSchema, { reason: 'too short' }).ok).toBe(false);
    expect(parseInput(rejectRequestSchema, { reason: 'Not a fit for this lot' }).ok).toBe(true);
  });

  it('auction input accepts visibility private|listed only', () => {
    const base = {
      product: 'Steel', qty: 1, unit: 'kg', deliveryTerms: 'FOB', ceiling: '100', reserve: null, step: '1',
      startAt: '2030-01-01T00:00:00Z', durationMin: 10,
    };
    expect(parseInput(auctionInputSchema, base).ok).toBe(true);
    expect(parseInput(auctionInputSchema, { ...base, visibility: 'listed' }).ok).toBe(true);
    expect(parseInput(auctionInputSchema, { ...base, visibility: 'public' }).ok).toBe(false);
  });
});

describe('listing allow-list (SEC-095)', () => {
  const row: ListingRow = {
    id: 'a1', display_name: 'Acme', product: 'Steel', qty: 5, unit: 'kg', start_at: new Date('2030-01-01T10:00:00Z'),
    duration_min: 30, requests_close_at: new Date('2030-01-01T09:45:00Z'), my_invite: null, my_request: null,
  };

  it('maps to exactly the allow-listed keys, even if the row carries more', () => {
    const item = sellerListing({ ...row, ceiling_paise: 1, buyer_email: 'b@x.in' } as ListingRow);
    expect(Object.keys(item).sort()).toEqual([
      'auctionId', 'buyerName', 'durationMin', 'myStatus', 'product', 'qty', 'requestsCloseAt', 'startAt', 'unit',
    ]);
    expect(item).toMatchObject({ requestsCloseAt: '2030-01-01T09:45:00.000Z', myStatus: 'none' });
  });

  it('myStatus describes only the caller', () => {
    expect(listingStatus('link', null)).toBe('invited');
    expect(listingStatus('link', 'requested')).toBe('invited');
    expect(listingStatus(null, 'requested')).toBe('requested');
    expect(listingStatus('request', 'approved')).toBe('approved');
    expect(listingStatus(null, 'rejected')).toBe('not_approved');
    expect(listingStatus(null, 'lapsed')).toBe('not_approved');
    expect(listingStatus(null, null)).toBe('none');
  });
});

describe('join request views', () => {
  const own: OwnRequestRow = {
    auction_id: 'a1', display_name: 'Acme', product: 'Steel', qty: 5, unit: 'kg', start_at: new Date('2030-01-01T10:00:00Z'),
    duration_min: 30, status: 'rejected', reject_reason: 'Not a fit for this lot', state: 'scheduled',
  };

  it('seller view: rejected shows its reason; lapsed is not_approved with no reason', () => {
    expect(sellerJoinRequest(own)).toMatchObject({ status: 'not_approved', rejectReason: 'Not a fit for this lot', auctionStatus: 'open' });
    expect(sellerJoinRequest({ ...own, status: 'lapsed', reject_reason: null, state: 'live' }))
      .toMatchObject({ status: 'not_approved', rejectReason: null, auctionStatus: 'started' });
    expect(Object.keys(sellerJoinRequest(own)).sort()).toEqual([
      'auctionId', 'auctionStatus', 'buyerName', 'durationMin', 'product', 'qty', 'rejectReason', 'startAt', 'status', 'unit',
    ]);
  });

  it('auction status mapping', () => {
    expect(sellerAuctionStatus('waiting')).toBe('waiting_new_time');
    expect(sellerAuctionStatus('cancelled')).toBe('cancelled');
    for (const s of ['live', 'awarded', 'no_bids', 'reserve_not_met', 'closed'] as const) expect(sellerAuctionStatus(s)).toBe('started');
  });

  it('owner view has the request details and no seller id or email', () => {
    const row: OwnerRequestRow = {
      id: 'r1', status: 'requested', created_at: new Date('2030-01-01T00:00:00Z'), decided_at: null, reject_reason: null,
      already_invited: false, pair_status: null, company_name: 'Co', gstin: '27AAPFU0939F1ZV', contact_name: 'N', contact_phone: '1',
    };
    const item = buyerJoinRequest(row);
    expect(Object.keys(item).sort()).toEqual([
      'alreadyInvited', 'createdAt', 'decidedAt', 'id', 'pairStatus', 'profile', 'rejectReason', 'status',
    ]);
    expect(Object.keys(item.profile).sort()).toEqual(['companyName', 'contactName', 'contactPhone', 'gstin']);
  });
});

describe('per-user limits (SEC-104)', () => {
  it('10 per hour and 30 per day, per key', () => {
    let t = 0;
    const limiter = createUserLimiter({ perHour: 10, perDay: 30 }, () => t);
    for (let i = 0; i < 10; i++) expect(limiter.reserve('s1')).not.toBeNull();
    expect(limiter.reserve('s1')).toBeNull(); // 11th in the hour
    expect(limiter.reserve('s2')).not.toBeNull(); // others unaffected
    for (let hour = 1; hour <= 2; hour++) {
      t = hour * 3_600_000;
      for (let i = 0; i < 10; i++) expect(limiter.reserve('s1')).not.toBeNull();
    }
    t = 3 * 3_600_000;
    expect(limiter.reserve('s1')).toBeNull(); // 31st in the day
    t = 24 * 3_600_000;
    expect(limiter.reserve('s1')).not.toBeNull();
  });

  it('day-only limit', () => {
    const limiter = createUserLimiter({ perDay: 5 }, () => 0);
    for (let i = 0; i < 5; i++) limiter.reserve('b');
    expect(limiter.reserve('b')).toBeNull();
  });

  it('a refund gives back one use, once, and never from a later window', () => {
    let t = 0;
    const limiter = createUserLimiter({ perHour: 1, perDay: 5 }, () => t);
    const refund = limiter.reserve('s')!;
    refund();
    refund();
    const again = limiter.reserve('s')!;
    expect(limiter.reserve('s')).toBeNull();
    t = 3_600_000;
    expect(limiter.reserve('s')).not.toBeNull();
    again(); // belongs to the previous hour
    expect(limiter.reserve('s')).toBeNull();
  });
});
