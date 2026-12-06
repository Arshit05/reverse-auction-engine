// T06 acceptance against Postgres. Needs TEST_DATABASE_URL (skipped without it); uses a throwaway schema.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';
import { placeBid } from '../../src/server/engine/bid.ts';
import type { Actor, BidOutcome, EngineDeps, Id } from '../../src/shared/types.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const HASH = '$argon2id$not-a-real-hash';
const TC = 'tc-v1';

describe.skipIf(!url)('bid engine (T06)', () => {
  const schema = `t06_${randomBytes(6).toString('hex')}`;
  let pool: pg.Pool;
  let deps: EngineDeps;
  let committed: Id[];
  let buyerId: Id;

  const addUser = async (role: 'buyer' | 'seller') => {
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, $3) RETURNING id`,
      [`${randomBytes(6).toString('hex')}@example.com`, HASH, role],
    );
    return r.rows[0]!.id;
  };

  /** Times are offsets in seconds from the DB clock. */
  const addAuction = async (opts: {
    state?: string; startIn?: number; endIn?: number; extCount?: number; step?: number; ceiling?: number;
  } = {}) => {
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, step_paise,
         start_at, duration_min, end_at, ext_count, state, tc_version)
       VALUES ($1, 'Steel', 10, 'kg', 'FOB', $2, $3,
         clock_timestamp() + $4 * interval '1 second', 10,
         clock_timestamp() + $5 * interval '1 second', $6, $7, $8) RETURNING id`,
      [buyerId, opts.ceiling ?? 100_000, opts.step ?? 100, opts.startIn ?? -60, opts.endIn ?? 600,
        opts.extCount ?? 0, opts.state ?? 'live', TC],
    );
    return r.rows[0]!.id;
  };

  /** A seller with an accepted invitation, given approval status and T&C version. */
  const addSeller = async (
    auctionId: Id,
    opts: { status?: string; tc?: string | null; accepted?: boolean } = {},
  ): Promise<Actor> => {
    const id = await addUser('seller');
    await pool.query(
      `INSERT INTO seller_profiles (seller_id, buyer_id, company_name, gstin, contact_name, contact_phone, status)
       VALUES ($1, $2, 'Co', '27AAAAA0000A1Z5', 'Name', '9999999999', $3)`,
      [id, buyerId, opts.status ?? 'approved'],
    );
    await inviteSeller(auctionId, id, opts);
    return { userId: id, ip: '127.0.0.1' };
  };

  const inviteSeller = async (auctionId: Id, sellerId: Id, opts: { tc?: string | null; accepted?: boolean } = {}) => {
    const tc = opts.tc === undefined ? TC : opts.tc;
    await pool.query(
      `INSERT INTO invitations (auction_id, seller_id, token_hash, expires_at, used_at, rules_accepted_at, tc_version_accepted)
       VALUES ($1, $2, $3, clock_timestamp() + interval '1 day',
         CASE WHEN $4::boolean THEN clock_timestamp() END,
         CASE WHEN $5::text IS NOT NULL THEN clock_timestamp() END, $5)`,
      [auctionId, sellerId, randomBytes(32).toString('hex'), opts.accepted ?? true, tc],
    );
  };

  const bid = (actor: Actor, auctionId: Id, amountPaise: number, extra: { requestId?: Id; confirmedUnusual?: boolean } = {}) =>
    placeBid(deps, actor, {
      auctionId, amountPaise, requestId: extra.requestId ?? randomUUID(), confirmedUnusual: extra.confirmedUnusual ?? false,
    });

  const count = async (sql: string, params: unknown[]) =>
    Number((await pool.query<{ n: string }>(sql, params)).rows[0]!.n);

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 20 });
    await provisionSchema(schema);
    buyerId = await addUser('buyer');
  });

  beforeEach(() => {
    committed = [];
    deps = { pool, onCommit: (id) => void committed.push(id) };
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  it('100 concurrent bids: no lost or duplicate bid, consistent ranking, one audit event each', async () => {
    const auctionId = await addAuction({ step: 1 });
    const sellers = await Promise.all(Array.from({ length: 10 }, () => addSeller(auctionId)));
    // Distinct amounts within 10% of the ceiling, interleaved across sellers.
    const jobs = Array.from({ length: 100 }, (_, i) => ({ seller: sellers[i % 10]!, amount: 99_999 - i * 37 }));
    const outcomes = await Promise.all(jobs.map((j) => bid(j.seller, auctionId, j.amount, { confirmedUnusual: true })));

    const accepted = outcomes.filter((o): o is Extract<BidOutcome, { accepted: true }> => o.accepted);
    const rejected = outcomes.filter((o) => !o.accepted);
    expect(accepted.length + rejected.length).toBe(100);
    expect(accepted.length).toBeGreaterThan(0);
    for (const o of rejected) expect(['own_step', 'equals_l1', 'l1_step']).toContain(o.reason);

    const bids = await pool.query<{ seller_id: Id; amount_paise: string; seq: string }>(
      'SELECT seller_id, amount_paise, seq FROM bids WHERE auction_id = $1 ORDER BY seq', [auctionId],
    );
    expect(bids.rows.length).toBe(accepted.length);
    // Sequence is gap-free and matches the acks.
    expect(bids.rows.map((b) => Number(b.seq))).toEqual(bids.rows.map((_, i) => i + 1));
    expect(accepted.map((o) => o.seq).sort((a, b) => a - b)).toEqual(bids.rows.map((b) => Number(b.seq)));
    // Each seller's accepted bids strictly decrease in lock order (AR-2 held under concurrency).
    const lastBySeller = new Map<Id, number>();
    for (const b of bids.rows) {
      const prev = lastBySeller.get(b.seller_id);
      if (prev !== undefined) expect(Number(b.amount_paise)).toBeLessThan(prev);
      lastBySeller.set(b.seller_id, Number(b.amount_paise));
    }
    // Participants cache equals each seller's lowest bid; L1 is the overall lowest.
    const parts = await pool.query<{ seller_id: Id; best_paise: string }>(
      'SELECT seller_id, best_paise FROM participants WHERE auction_id = $1', [auctionId],
    );
    for (const p of parts.rows) expect(Number(p.best_paise)).toBe(lastBySeller.get(p.seller_id));
    expect(parts.rows.length).toBe(lastBySeller.size);
    const l1 = await pool.query<{ amount_paise: string; seq: string }>(
      'SELECT b.amount_paise, a.seq FROM auctions a JOIN bids b ON b.id = a.l1_bid_id WHERE a.id = $1', [auctionId],
    );
    expect(Number(l1.rows[0]!.amount_paise)).toBe(Math.min(...lastBySeller.values()));
    expect(Number(l1.rows[0]!.seq)).toBe(accepted.length);

    expect(await count(`SELECT count(*) n FROM audit_events WHERE auction_id = $1 AND type = 'bid_accepted'`, [auctionId]))
      .toBe(accepted.length);
    expect(await count('SELECT count(*) n FROM bid_requests WHERE auction_id = $1', [auctionId])).toBe(100);
    expect(committed.length).toBe(accepted.length);
  });

  it('equal simultaneous bids: exactly one accepted', async () => {
    const auctionId = await addAuction();
    const [a, b] = [await addSeller(auctionId), await addSeller(auctionId)];
    const outcomes = await Promise.all([bid(a, auctionId, 95_000), bid(b, auctionId, 95_000)]);
    expect(outcomes.filter((o) => o.accepted)).toHaveLength(1);
    expect(outcomes.find((o) => !o.accepted)).toMatchObject({ reason: 'equals_l1', nextValidPaise: 94_900 });
  });

  it('request id replay returns the same outcome; another seller reusing it is rejected', async () => {
    const auctionId = await addAuction();
    const [a, b] = [await addSeller(auctionId), await addSeller(auctionId)];
    const requestId = randomUUID();
    const concurrent = await Promise.all(Array.from({ length: 5 }, () => bid(a, auctionId, 90_000, { requestId })));
    for (const o of concurrent) expect(o).toEqual(concurrent[0]);
    expect(concurrent[0]).toMatchObject({ accepted: true, seq: 1 });
    expect(await bid(a, auctionId, 90_000, { requestId })).toEqual(concurrent[0]);
    expect(await bid(b, auctionId, 89_000, { requestId })).toMatchObject({ accepted: false, reason: 'request_id_reused' });
    expect(await count('SELECT count(*) n FROM bids WHERE auction_id = $1', [auctionId])).toBe(1);
    expect(committed).toHaveLength(1);

    // A stored rejection is replayed as-is too.
    const rejectedId = randomUUID();
    const first = await bid(a, auctionId, 95_000, { requestId: rejectedId });
    expect(first).toMatchObject({ accepted: false, reason: 'own_step' });
    expect(await bid(a, auctionId, 95_000, { requestId: rejectedId })).toEqual(first);
  });

  it('the same request id on two auctions at once is accepted on at most one', async () => {
    const [x, y] = [await addAuction(), await addAuction()];
    const seller = await addSeller(x);
    await inviteSeller(y, seller.userId);
    const requestId = randomUUID();
    const outcomes = await Promise.all([bid(seller, x, 90_000, { requestId }), bid(seller, y, 90_000, { requestId })]);
    expect(outcomes.filter((o) => o.accepted)).toHaveLength(1);
    expect(outcomes.find((o) => !o.accepted)).toMatchObject({ reason: 'request_id_reused' });
  });

  it.each([
    ['not invited (invitation not accepted)', { accepted: false }, {}, 'not_invited'],
    ['pending approval', { status: 'pending' }, {}, 'not_approved'],
    ['rejected', { status: 'rejected' }, {}, 'not_approved'],
    ['no T&C accepted', { tc: null }, {}, 'rules_not_accepted'],
    ['old T&C version', { tc: 'tc-v0' }, {}, 'rules_not_accepted'],
    ['late (end time passed, not yet closed)', {}, { endIn: -1 }, 'ended'],
    ['cancelled', {}, { state: 'cancelled' }, 'cancelled'],
    ['closed', {}, { state: 'awarded', endIn: -1 }, 'ended'],
    ['before start', {}, { state: 'scheduled', startIn: 60 }, 'not_started'],
    ['draft', {}, { state: 'draft', startIn: 60 }, 'not_started'],
  ] as const)('rejects a bid when %s', async (_name, sellerOpts, auctionOpts, reason) => {
    const auctionId = await addAuction(auctionOpts);
    const seller = await addSeller(auctionId, sellerOpts);
    const outcome = await bid(seller, auctionId, 90_000);
    expect(outcome).toMatchObject({ accepted: false, reason, nextValidPaise: null });
    expect(await count('SELECT count(*) n FROM bids WHERE auction_id = $1', [auctionId])).toBe(0);
    expect(committed).toHaveLength(0);
  });

  it('rejects a seller of another auction and an unknown auction the same way', async () => {
    const auctionId = await addAuction();
    const other = await addSeller(await addAuction());
    expect(await bid(other, auctionId, 90_000)).toMatchObject({ accepted: false, reason: 'not_invited' });
    expect(await bid(other, randomUUID(), 90_000)).toMatchObject({ accepted: false, reason: 'not_invited' });
  });

  it('applies price rules with the next valid price (FR-10)', async () => {
    const auctionId = await addAuction();
    const [a, b] = [await addSeller(auctionId), await addSeller(auctionId)];
    expect(await bid(a, auctionId, 100_001)).toMatchObject({ reason: 'above_ceiling', nextValidPaise: 100_000 });
    expect(await bid(a, auctionId, 95_000)).toMatchObject({ accepted: true });
    expect(await bid(b, auctionId, 94_950)).toMatchObject({ reason: 'l1_step', nextValidPaise: 94_900 });
    expect(await bid(b, auctionId, 80_000)).toMatchObject({ reason: 'needs_confirmation' });
    expect(await bid(b, auctionId, 80_000, { confirmedUnusual: true })).toMatchObject({ accepted: true });
    // Above L1 but improving own rank is allowed; L1 stays with seller b.
    expect(await bid(a, auctionId, 90_000)).toMatchObject({ accepted: true });
    const l1 = await pool.query<{ seller_id: Id }>(
      'SELECT b.seller_id FROM auctions a JOIN bids b ON b.id = a.l1_bid_id WHERE a.id = $1', [auctionId],
    );
    expect(l1.rows[0]!.seller_id).toBe(b.userId);
  });

  it('extends the end time on an L1 change in the last 2 minutes, persisted and audited', async () => {
    const auctionId = await addAuction({ endIn: 60 });
    const [a, b] = [await addSeller(auctionId), await addSeller(auctionId)];
    const before = (await pool.query<{ end_at: Date }>('SELECT end_at FROM auctions WHERE id = $1', [auctionId])).rows[0]!;
    expect(await bid(a, auctionId, 95_000)).toMatchObject({ accepted: true });
    // Not an L1 change: no extension.
    expect(await bid(b, auctionId, 99_000)).toMatchObject({ accepted: true });
    const after = (await pool.query<{ end_at: Date; ext_count: number }>(
      'SELECT end_at, ext_count FROM auctions WHERE id = $1', [auctionId],
    )).rows[0]!;
    expect(after.end_at.getTime() - before.end_at.getTime()).toBe(120_000);
    expect(after.ext_count).toBe(1);
    expect(await count(`SELECT count(*) n FROM audit_events WHERE auction_id = $1 AND type = 'auction_extended'`, [auctionId]))
      .toBe(1);
  });

  it('does not extend beyond 10 extensions', async () => {
    const auctionId = await addAuction({ endIn: 60, extCount: 10 });
    const seller = await addSeller(auctionId);
    const before = (await pool.query<{ end_at: Date }>('SELECT end_at FROM auctions WHERE id = $1', [auctionId])).rows[0]!;
    expect(await bid(seller, auctionId, 95_000)).toMatchObject({ accepted: true });
    const after = (await pool.query<{ end_at: Date; ext_count: number }>(
      'SELECT end_at, ext_count FROM auctions WHERE id = $1', [auctionId],
    )).rows[0]!;
    expect(after).toEqual({ end_at: before.end_at, ext_count: 10 });
  });

  it('promotes a due scheduled auction to live on the first accepted bid', async () => {
    const auctionId = await addAuction({ state: 'scheduled', startIn: -1 });
    const seller = await addSeller(auctionId);
    expect(await bid(seller, auctionId, 95_000)).toMatchObject({ accepted: true, seq: 1 });
    const row = (await pool.query<{ state: string }>('SELECT state FROM auctions WHERE id = $1', [auctionId])).rows[0]!;
    expect(row.state).toBe('live');
    expect(committed).toEqual([auctionId]);
  });

  it('rejects malformed input without touching the database', async () => {
    const auctionId = await addAuction();
    const seller = await addSeller(auctionId);
    for (const amount of [0, -5, 1.5, 10 ** 13 + 1, Number.NaN]) {
      expect(await bid(seller, auctionId, amount)).toMatchObject({ accepted: false, reason: 'invalid_input' });
    }
    expect(await bid(seller, 'not-a-uuid', 90_000)).toMatchObject({ reason: 'invalid_input' });
    expect(await count('SELECT count(*) n FROM bid_requests WHERE auction_id = $1', [auctionId])).toBe(0);
  });
});
