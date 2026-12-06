// T08 unit tests: snapshot allow-lists (SEC-013, SEC-030..032), room publishing, coalescing, rate bucket.
import type { IncomingMessage } from 'node:http';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { buyerSnapshot, sellerSnapshot, snapshotFor, type AuctionData } from '../../src/server/engine/snapshot.ts';
import { buyerRoom, createBroadcaster, publish, sellerRoom } from '../../src/server/realtime/broadcast.ts';
import { clientIp } from '../../src/server/realtime/index.ts';
import { TokenBucket } from '../../src/server/realtime/rate.ts';
import { createLogger } from '../../src/server/logger.ts';
import type { AuctionUpdate } from '../../src/shared/types.ts';

const AUCTION = '11111111-1111-4111-8111-111111111111';
const BUYER = '22222222-2222-4222-8222-222222222222';
const S1 = '33333333-3333-4333-8333-333333333333';
const S2 = '44444444-4444-4444-8444-444444444444';
const S3 = '55555555-5555-4555-8555-555555555555';
const S4 = '66666666-6666-4666-8666-666666666666';
const RESERVE = 87_654;

const invitation = (sellerId: string | null, status: 'pending' | 'approved' | 'rejected' | null, n: number) => ({
  invitation_id: `0000000${n}-0000-4000-8000-000000000000`,
  seller_id: sellerId,
  accepted: sellerId !== null,
  active: true,
  rules_ok: true,
  status,
  reject_reason: status === 'rejected' ? 'GSTIN does not match records' : null,
  company_name: sellerId ? `Company ${n}` : null,
  gstin: sellerId ? `27AAAAA000${n}A1Z5` : null,
  contact_name: sellerId ? `Contact ${n}` : null,
  contact_phone: sellerId ? `+91980000000${n}` : null,
  email: sellerId ? `seller${n}@example.com` : null,
});

function data(state: AuctionData['auction']['state'] = 'live'): AuctionData {
  return {
    auction: {
      id: AUCTION, buyer_id: BUYER, product: 'Steel', qty: 10, unit: 'kg', delivery_terms: 'FOB',
      state, start_at: new Date('2026-12-06T10:00:00Z'), end_at: new Date('2026-12-06T10:30:00Z'), ext_count: 1,
      seq: '42', ceiling_paise: '100000', reserve_paise: String(RESERVE), step_paise: '100',
      cancel_reason: null, tc_version: 'tc-v1', l1_paise: '90000', now: new Date('2026-12-06T10:10:00Z'),
    },
    invitations: [
      invitation(S1, 'approved', 1), invitation(S2, 'approved', 2), invitation(S3, 'pending', 3),
      invitation(S4, 'rejected', 4), invitation(null, null, 5),
    ],
    standings: [
      { sellerId: S1, bestPaise: 90_000, bestSeq: 40, rank: 1 },
      { sellerId: S2, bestPaise: 95_000, bestSeq: 41, rank: 2 },
    ],
    feed: [{ amountPaise: 90_000, at: '2026-12-06T10:09:00.000Z' }, { amountPaise: 95_000, at: '2026-12-06T10:08:00.000Z' }],
  };
}

const forbiddenValues = (d: AuctionData, self: string) => [
  String(RESERVE),
  ...d.invitations.filter((i) => i.seller_id !== self).flatMap((i) =>
    [i.seller_id, i.company_name, i.gstin, i.contact_name, i.contact_phone, i.email, i.invitation_id]),
].filter((v): v is string => typeof v === 'string');

describe('seller snapshot allow-list (SEC-030, SEC-031)', () => {
  it('approved seller: exact key set, own standing, L1, gap, next valid, amount-only feed', () => {
    const s = sellerSnapshot(data(), S2)!;
    expect(Object.keys(s).sort()).toEqual([
      'approvalStatus', 'buyerId', 'cancelReason', 'ceilingPaise', 'deliveryTerms', 'endAt', 'extCount', 'feed',
      'gapPaise', 'id', 'l1Paise', 'nextValidPaise', 'ownBestPaise', 'ownRank', 'product', 'qty', 'rulesAccepted',
      'seq', 'serverTime', 'startAt', 'state', 'stepPaise', 'tcVersion', 'unit', 'view',
    ]);
    expect(s).toMatchObject({
      view: 'seller', ownBestPaise: 95_000, ownRank: 2, l1Paise: 90_000, gapPaise: 5_000, nextValidPaise: 89_900,
      seq: 42, ceilingPaise: 100_000,
    });
    if (s.view !== 'seller') throw new Error('expected seller view');
    expect(s.feed.every((f) => Object.keys(f).sort().join() === 'amountPaise,at')).toBe(true);
  });

  it('never contains another seller identity or the reserve, in any state', () => {
    for (const state of ['scheduled', 'live', 'awarded', 'no_bids', 'reserve_not_met', 'cancelled'] as const) {
      for (const self of [S1, S2, S3, S4]) {
        const d = data(state);
        const text = JSON.stringify(sellerSnapshot(d, self));
        for (const value of forbiddenValues(d, self)) expect(text, `${state} ${self} ${value}`).not.toContain(value);
      }
    }
  });

  it('pending and rejected sellers get no price, rank or feed fields (SEC-013)', () => {
    for (const self of [S3, S4]) {
      const s = sellerSnapshot(data(), self)!;
      expect(s.view).toBe('seller_restricted');
      expect(Object.keys(s).sort()).toEqual([
        'approvalStatus', 'buyerId', 'cancelReason', 'deliveryTerms', 'endAt', 'extCount', 'id', 'product', 'qty',
        'rejectReason', 'seq', 'serverTime', 'startAt', 'state', 'unit', 'view',
      ]);
      expect(JSON.stringify(s)).not.toMatch(/Paise|feed|rank/i);
    }
    expect(sellerSnapshot(data(), S4)).toMatchObject({ rejectReason: 'GSTIN does not match records' });
    expect(sellerSnapshot(data(), S3)).toMatchObject({ rejectReason: null, approvalStatus: 'pending' });
  });

  it('hides L1, gap, next valid and feed once bidding is over', () => {
    const s = sellerSnapshot(data('awarded'), S2)!;
    expect(s).toMatchObject({ l1Paise: null, gapPaise: null, nextValidPaise: null, feed: [], ownRank: 2 });
  });

  it('no access: uninvited seller, other buyer, or a draft', () => {
    expect(sellerSnapshot(data(), '77777777-7777-4777-8777-777777777777')).toBeNull();
    expect(sellerSnapshot(data('draft'), S1)).toBeNull();
    expect(snapshotFor(data(), { id: S1, role: 'buyer' })).toBeNull();
    expect(snapshotFor(data(), { id: BUYER, role: 'buyer' })?.view).toBe('buyer');
  });
});

describe('buyer snapshot (FR-07, SEC-032)', () => {
  it('shows reserve, savings, ranking with details, and not-yet-accepted invitations', () => {
    const b = buyerSnapshot(data());
    expect(b).toMatchObject({ reservePaise: RESERVE, l1Paise: 90_000, savingsPaise: 10_000, approvedCount: 2 });
    expect(b.sellers).toHaveLength(5);
    expect(b.sellers[1]).toMatchObject({ sellerId: S2, companyName: 'Company 2', bestPaise: 95_000, rank: 2, status: 'approved' });
    expect(b.sellers[4]).toMatchObject({ sellerId: null, status: 'invited', email: null });
  });

  it('omits expired, unaccepted invitations', () => {
    const d = data();
    d.invitations[4]!.active = false;
    expect(buyerSnapshot(d).sellers).toHaveLength(4);
  });
});

describe('publish (rooms)', () => {
  it('emits only to occupied rooms, each with its own filtered payload', () => {
    const occupied = new Set([buyerRoom(AUCTION), sellerRoom(AUCTION, S1), sellerRoom(AUCTION, S3)]);
    const sent: [string, AuctionUpdate][] = [];
    publish(data(), { size: (r) => (occupied.has(r) ? 1 : 0), emit: (r, u) => void sent.push([r, u]) });
    expect(sent.map(([r]) => r)).toEqual([...occupied]);
    expect(sent.map(([, u]) => u.snapshot.view)).toEqual(['buyer', 'seller', 'seller_restricted']);
    expect(sent.every(([, u]) => u.seq === 42 && u.serverTime === u.snapshot.serverTime)).toBe(true);
  });
});

describe('broadcaster', () => {
  it('coalesces commits that arrive during a broadcast into one follow-up read', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith('SELECT a.id')) {
        await gate;
        return { rows: [] };
      }
      return { rows: [] };
    });
    const client = { query, release: vi.fn() };
    const pool = { connect: vi.fn(async () => client) } as unknown as pg.Pool;
    const b = createBroadcaster(pool, { size: () => 0, emit: vi.fn() }, createLogger({ write: () => undefined }));
    const first = b.notify(AUCTION);
    await b.notify(AUCTION);
    await b.notify(AUCTION);
    release();
    await first;
    expect(pool.connect).toHaveBeenCalledTimes(2);
  });

  it('logs and survives a failed read', async () => {
    const lines: string[] = [];
    const pool = { connect: vi.fn(async () => { throw Object.assign(new Error('db down'), { code: 'ECONNREFUSED' }); }) };
    const b = createBroadcaster(pool as unknown as pg.Pool, { size: () => 1, emit: vi.fn() },
      createLogger({ write: (l: string) => void lines.push(l) }));
    await expect(b.notify(AUCTION)).resolves.toBeUndefined();
    expect(lines.join()).toContain('broadcast failed');
    expect(lines.join()).not.toContain('db down');
  });
});

describe('TokenBucket (SEC-046)', () => {
  it('allows the burst, then refills at the rate', () => {
    let t = 0;
    const bucket = new TokenBucket(5, 10, () => t);
    const taken = Array.from({ length: 12 }, () => bucket.take());
    expect(taken.filter(Boolean)).toHaveLength(10);
    t += 200; // one token at 5/s
    expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(false);
  });
});

describe('clientIp', () => {
  const req = (xff: string | undefined, remote = '10.0.0.1') =>
    ({ headers: xff ? { 'x-forwarded-for': xff } : {}, socket: { remoteAddress: remote } }) as unknown as IncomingMessage;
  it('uses the right-most forwarded address (trust proxy 1), else the socket address', () => {
    expect(clientIp(req('1.1.1.1, 203.0.113.9'))).toBe('203.0.113.9');
    expect(clientIp(req('not-an-ip'))).toBe('10.0.0.1');
    expect(clientIp(req(undefined))).toBe('10.0.0.1');
  });
});
