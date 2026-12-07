// L01 (rev 9) against Postgres: migration 006, per-auction eligibility (ELIGIBLE_SQL), the Listed start
// rule (Live or Waiting), no Listed lazy promotion, cancel from Waiting, the approval vs start race.
// SECURITY AC 35, 36, 43 and the engine parts of 45. Needs TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { countEligible } from '../../src/server/api/setup-db.ts';
import { createApp } from '../../src/server/app.ts';
import { hashPassword } from '../../src/server/auth/password.ts';
import type { Config } from '../../src/server/config.ts';
import { createContext } from '../../src/server/context.ts';
import { placeBid } from '../../src/server/engine/bid.ts';
import { cancelAuction } from '../../src/server/engine/cancel.ts';
import { closeIfDue, startIfDue } from '../../src/server/engine/close.ts';
import { buyerResult, loadResultData } from '../../src/server/engine/result.ts';
import { getSnapshot } from '../../src/server/engine/snapshot.ts';
import { createLogger } from '../../src/server/logger.ts';
import { sweepOnce } from '../../src/server/sweeper.ts';
import type { BuyerSnapshot, EngineDeps, Id } from '../../src/shared/types.ts';
import { dropSchema, migrateSchema, provisionSchema } from '../helpers/schema.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.TEST_MIGRATION_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';
const TC = 'tc-v1';
const REASON = 'Plant shutdown moved the need';

describe.skipIf(!url || !ownerUrl)('listed auctions engine (L01)', () => {
  const schema = `l01_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const logger = createLogger({ write: () => {} });
  let pool: pg.Pool;
  let deps: EngineDeps;
  let hash: string;
  let buyer: Id;
  let buyerEmail: string;

  const addSeller = async (): Promise<{ id: Id; email: string }> => {
    const email = `s${randomBytes(5).toString('hex')}@example.com`;
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'seller') RETURNING id`, [email, hash],
    );
    return { id: r.rows[0]!.id, email };
  };

  /** Times are offsets in seconds from the DB clock. */
  const addAuction = async (opts: { visibility?: string; state?: string; startIn?: number; endIn?: number } = {}) => {
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, step_paise,
         start_at, duration_min, end_at, state, tc_version, visibility)
       VALUES ($1, 'Steel', 10, 'kg', 'FOB', 100000, 100, clock_timestamp() + $2 * interval '1 second', 10,
         clock_timestamp() + $3 * interval '1 second', $4, $5, $6) RETURNING id`,
      [buyer, opts.startIn ?? -60, opts.endIn ?? 600, opts.state ?? 'scheduled', TC, opts.visibility ?? 'listed'],
    );
    return r.rows[0]!.id;
  };

  const pair = (sellerId: Id, status: string) =>
    pool.query(
      `INSERT INTO seller_profiles (seller_id, buyer_id, company_name, gstin, contact_name, contact_phone, status)
       VALUES ($1, $2, 'Pair Co', '27AAAAA0000A1Z5', 'Pair Name', '9999999999', $3)`,
      [sellerId, buyer, status],
    );

  /** Accepted invite link with rules + T&C accepted. */
  const invite = (auctionId: Id, sellerId: Id) =>
    pool.query(
      `INSERT INTO invitations (auction_id, seller_id, token_hash, expires_at, used_at, rules_accepted_at, tc_version_accepted)
       VALUES ($1, $2, $3, clock_timestamp() + interval '1 day', clock_timestamp(), clock_timestamp(), $4)`,
      [auctionId, sellerId, randomBytes(32).toString('hex'), TC],
    );

  const openRequest = async (auctionId: Id, sellerId: Id) => {
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO join_requests (auction_id, seller_id, company_name, gstin, contact_name, contact_phone)
       VALUES ($1, $2, 'Request Co', '27BBBBB0000B1Z5', 'Req Name', '8888888888') RETURNING id`,
      [auctionId, sellerId],
    );
    return r.rows[0]!.id;
  };

  /** The real L03 approve endpoint (ARCH 16.6): 'ok' on 204, else the error code (AC 36). */
  const approve = async (auctionId: Id, requestId: Id): Promise<string> => {
    const res = await request(app).post(`/api/auctions/${auctionId}/requests/${requestId}/approve`)
      .set('Origin', ORIGIN).set('Cookie', buyerCookie).send({});
    return res.status === 204 ? 'ok' : (res.body as { error: string }).error;
  };

  const requestParticipant = async (auctionId: Id, sellerId: Id) => {
    const id = await openRequest(auctionId, sellerId);
    await pool.query(
      `UPDATE join_requests SET status = 'approved', decided_at = clock_timestamp(), decided_by = $2 WHERE id = $1`,
      [id, buyer],
    );
    await pool.query(
      `INSERT INTO invitations (auction_id, seller_id, kind, used_at, expires_at, rules_accepted_at, tc_version_accepted)
       VALUES ($1, $2, 'request', clock_timestamp(), clock_timestamp(), clock_timestamp(), $3)`,
      [auctionId, sellerId, TC],
    );
    return id;
  };

  const state = async (id: Id) => (await pool.query<{ state: string }>('SELECT state FROM auctions WHERE id = $1', [id])).rows[0]!.state;
  const audits = async (id: Id, type: string) =>
    (await pool.query<{ data: Record<string, unknown> }>(
      'SELECT data FROM audit_events WHERE auction_id = $1 AND type = $2 ORDER BY id', [id, type],
    )).rows.map((r) => r.data);
  const bid = (sellerId: Id, auctionId: Id, amountPaise: number) =>
    placeBid(deps, { userId: sellerId, ip: '127.0.0.1' }, { auctionId, amountPaise, requestId: randomUUID(), confirmedUnusual: false });

  let app: ReturnType<typeof createApp>;
  let buyerCookie: string;
  const login = async (email: string) => {
    const res = await request(app).post('/api/login').set('Origin', ORIGIN).send({ email, password });
    expect(res.status).toBe(200);
    return (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 20 });
    expect(await provisionSchema(schema)).toContain('006_listed_auctions.sql');
    hash = await hashPassword(password);
    buyerEmail = 'listed.buyer@example.com';
    buyer = await seedBuyer(pool, buyerEmail, password, 'Listed Buyer Co');
    deps = { pool, onCommit: () => {} };
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'), appOrigin: ORIGIN, port: 0, isProduction: false,
    };
    app = createApp(createContext(config, pool, logger));
    buyerCookie = await login(buyerEmail);
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  describe('migration 006 (AC 43, SEC-096, SEC-099, SEC-101)', () => {
    it('visibility is frozen after publish at DB level; changeable in draft', async () => {
      const draft = await addAuction({ visibility: 'private', state: 'draft', startIn: 3600, endIn: 4200 });
      await pool.query(`UPDATE auctions SET visibility = 'listed' WHERE id = $1`, [draft]);
      const published = await addAuction({ visibility: 'private', startIn: 3600, endIn: 4200 });
      await expect(pool.query(`UPDATE auctions SET visibility = 'listed' WHERE id = $1`, [published]))
        .rejects.toThrow(/visibility cannot change after publish/);
      await pool.query(`UPDATE auctions SET visibility = 'private' WHERE id = $1`, [published]); // same value: allowed
    });

    it('waiting is Listed only; request invitations have no token and are accepted', async () => {
      await expect(addAuction({ visibility: 'private', state: 'waiting' })).rejects.toThrow(/auctions_waiting_listed/);
      const a = await addAuction({ startIn: 3600, endIn: 4200 });
      const s = await addSeller();
      await expect(pool.query(
        `INSERT INTO invitations (auction_id, seller_id, kind, token_hash, used_at, expires_at)
         VALUES ($1, $2, 'request', $3, clock_timestamp(), clock_timestamp())`, [a, s.id, randomBytes(32).toString('hex')],
      )).rejects.toThrow(/invitations_token_kind/);
      await expect(pool.query(
        `INSERT INTO invitations (auction_id, seller_id, kind, expires_at) VALUES ($1, $2, 'request', clock_timestamp())`,
        [a, s.id],
      )).rejects.toThrow(/invitations_request_used/);
      await expect(pool.query(
        `INSERT INTO invitations (auction_id, expires_at) VALUES ($1, clock_timestamp())`, [a],
      )).rejects.toThrow(/invitations_token_kind/);
    });

    it('app role: decisions are final, column-level UPDATE only, no DELETE', async () => {
      const a = await addAuction({ startIn: 3600, endIn: 4200 });
      const s = await addSeller();
      const r = await openRequest(a, s.id);
      await expect(pool.query(`UPDATE join_requests SET company_name = 'X' WHERE id = $1`, [r])).rejects.toThrow(/permission denied/);
      await expect(pool.query('DELETE FROM join_requests WHERE id = $1', [r])).rejects.toThrow(/permission denied/);
      await pool.query(`UPDATE join_requests SET status = 'rejected', reject_reason = $2, decided_at = clock_timestamp() WHERE id = $1`, [r, REASON]);
      await expect(pool.query(`UPDATE join_requests SET status = 'approved', reject_reason = NULL WHERE id = $1`, [r]))
        .rejects.toThrow(/join request decision is final/);
      const n = await pool.query<{ id: Id }>(
        `INSERT INTO notifications (user_id, type, auction_id, dedupe_key) VALUES ($1, 'auction_waiting', $2, 'k1') RETURNING id`,
        [buyer, a],
      );
      const id = n.rows[0]!.id;
      await pool.query('UPDATE notifications SET read_at = clock_timestamp() WHERE id = $1', [id]);
      await expect(pool.query(`UPDATE notifications SET type = 'auction_cancelled' WHERE id = $1`, [id])).rejects.toThrow(/permission denied/);
      await expect(pool.query('DELETE FROM notifications WHERE id = $1', [id])).rejects.toThrow(/permission denied/);
      await expect(pool.query(
        `INSERT INTO notifications (user_id, type, auction_id, dedupe_key) VALUES ($1, 'auction_waiting', $2, 'k1')`, [buyer, a],
      )).rejects.toThrow(/duplicate key/);
    });
  });

  describe('migration 006 over existing data', () => {
    const old = `l01m_${randomBytes(6).toString('hex')}`;
    let owner: pg.Pool;

    /** Applies 001..005 only, as the owner, recording them like the runner does. */
    const migrateTo005 = async (target: string) => {
      await owner.query(`CREATE SCHEMA ${target}`); // generated identifier
      const dir = new URL('../../migrations/', import.meta.url);
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      const files = (await readdir(dir)).filter((f) => f.endsWith('.sql') && f < '006').sort();
      const c = await owner.connect();
      try {
        await c.query(`SET search_path = ${target}`);
        await c.query('CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())');
        for (const f of files) {
          // eslint-disable-next-line security/detect-non-literal-fs-filename
          await c.query(await readFile(new URL(f, dir), 'utf8'));
          await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
        }
      } finally {
        c.release();
      }
    };

    beforeAll(() => {
      owner = new pg.Pool({ connectionString: ownerUrl, max: 2 });
    });
    afterAll(async () => {
      await dropSchema(old);
      await dropSchema(`${old}_dup`);
      await owner.end();
    });

    it('existing auctions become Private and links stay links', async () => {
      await migrateTo005(old);
      const c = await owner.connect();
      try {
        await c.query(`SET search_path = ${old}`);
        const u = await c.query<{ id: Id }>(
          `INSERT INTO users (email, password_hash, role) VALUES ('old@example.com', '$argon2id$x', 'buyer') RETURNING id`,
        );
        const a = await c.query<{ id: Id }>(
          `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, step_paise, start_at,
             duration_min, end_at, state, tc_version)
           VALUES ($1, 'Old', 1, 'kg', 'FOB', 100, 1, now(), 10, now() + interval '10 min', 'awarded', 'tc') RETURNING id`,
          [u.rows[0]!.id],
        );
        await c.query(
          `INSERT INTO invitations (auction_id, token_hash, expires_at) VALUES ($1, $2, now())`,
          [a.rows[0]!.id, randomBytes(32).toString('hex')],
        );
      } finally {
        c.release();
      }
      expect(await migrateSchema(old)).toEqual(['006_listed_auctions.sql']);
      const c2 = await owner.connect();
      try {
        await c2.query(`SET search_path = ${old}`);
        expect((await c2.query('SELECT visibility FROM auctions')).rows).toEqual([{ visibility: 'private' }]);
        expect((await c2.query('SELECT kind FROM invitations')).rows).toEqual([{ kind: 'link' }]);
      } finally {
        c2.release();
      }
    });

    it('fails loudly when existing buyers share a display name, and nothing is applied', async () => {
      const dup = `${old}_dup`;
      await migrateTo005(dup);
      const c = await owner.connect();
      try {
        await c.query(`SET search_path = ${dup}`);
        await c.query(
          `INSERT INTO users (email, password_hash, role, display_name) VALUES
             ('a@example.com', '$argon2id$x', 'buyer', 'Acme  Traders'), ('b@example.com', '$argon2id$x', 'buyer', ' acme traders')`,
        );
      } finally {
        c.release();
      }
      await expect(migrateSchema(dup)).rejects.toThrow(/users_buyer_display_name_uq|could not create unique index/);
      const c2 = await owner.connect();
      try {
        await c2.query(`SET search_path = ${dup}`);
        expect((await c2.query(`SELECT 1 FROM schema_migrations WHERE name = '006_listed_auctions.sql'`)).rowCount).toBe(0);
        expect((await c2.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'auctions' AND column_name = 'visibility'`, [dup])).rowCount).toBe(0);
      } finally {
        c2.release();
      }
    });
  });

  describe('start rule (AC 35, SEC-100)', () => {
    it('Listed with 1 approved: Waiting, no bid accepted (also at the start instant), deferred audit', async () => {
      const a = await addAuction({ startIn: -1 });
      const s = await addSeller();
      await requestParticipant(a, s.id);
      // Start has passed but the sweeper has not run: no lazy promotion for Listed.
      expect(await bid(s.id, a, 99_000)).toMatchObject({ accepted: false, reason: 'not_started' });
      expect(await state(a)).toBe('scheduled');
      await startIfDue(deps, a);
      expect(await state(a)).toBe('waiting');
      expect(await audits(a, 'auction_start_deferred')).toEqual([
        { approvedCount: 1, startAt: expect.stringMatching(/Z$/) as unknown },
      ]);
      expect(await audits(a, 'auction_started')).toEqual([]);
      expect(await bid(s.id, a, 99_000)).toMatchObject({ accepted: false, reason: 'not_started' });
      await startIfDue(deps, a); // no-op: never re-picked
      await closeIfDue(deps, a);
      expect(await state(a)).toBe('waiting');
      expect((await pool.query('SELECT count(*)::int AS n FROM bids WHERE auction_id = $1', [a])).rows[0]).toEqual({ n: 0 });
    });

    it('Listed with 2 approved (request + invite link): Live, open requests lapse, pending invitee not counted', async () => {
      const a = await addAuction({ startIn: -1 });
      const viaRequest = await addSeller();
      const invited = await addSeller();
      const pendingInvitee = await addSeller();
      const waitingSeller = await addSeller();
      await requestParticipant(a, viaRequest.id);
      await pair(invited.id, 'approved');
      await invite(a, invited.id);
      await pair(pendingInvitee.id, 'pending');
      await invite(a, pendingInvitee.id);
      const open = await openRequest(a, waitingSeller.id);
      expect(await countEligible(pool, a)).toBe(2);
      await startIfDue(deps, a);
      expect(await state(a)).toBe('live');
      const r = await pool.query('SELECT status, decided_at IS NOT NULL AS decided, decided_by FROM join_requests WHERE id = $1', [open]);
      expect(r.rows[0]).toEqual({ status: 'lapsed', decided: true, decided_by: null });
      expect(await audits(a, 'auction_started')).toEqual([{ approvedCount: 2 }]);
      expect(await audits(a, 'join_requests_lapsed')).toEqual([{ requestIds: [open] }]);
      // A lapsed request grants nothing (SEC-098).
      expect(await getSnapshot(pool, { id: waitingSeller.id, role: 'seller' }, a)).toBeNull();
      expect(await bid(waitingSeller.id, a, 99_000)).toMatchObject({ accepted: false, reason: 'not_invited' });
      expect(await bid(viaRequest.id, a, 99_000)).toMatchObject({ accepted: true });
      expect(await bid(pendingInvitee.id, a, 98_000)).toMatchObject({ accepted: false, reason: 'not_approved' });
    });

    it('Private with 0 approved still goes Live on time, with no Listed audit events', async () => {
      const a = await addAuction({ visibility: 'private', startIn: -1 });
      await startIfDue(deps, a);
      expect(await state(a)).toBe('live');
      expect(await audits(a, 'auction_started')).toEqual([]);
    });

    it('restart: overdue Listed auctions resolve by the same rule in the startup sweep', async () => {
      const two = await addAuction({ startIn: -700, endIn: -100 });
      const one = await addAuction({ startIn: -700, endIn: -100 });
      for (const a of [two, two, one]) {
        const s = await addSeller();
        await requestParticipant(a, s.id);
      }
      await sweepOnce({ ...deps, logger });
      expect(await state(two)).toBe('no_bids'); // Live, then closed at once (same as Private)
      expect(await state(one)).toBe('waiting');
    });

    it('cancel from Waiting works with a reason even after the old end time', async () => {
      const a = await addAuction({ state: 'waiting', startIn: -700, endIn: -100 });
      expect(await cancelAuction(deps, { userId: buyer, ip: '' }, a, REASON)).toEqual({ ok: true });
      expect(await state(a)).toBe('cancelled');
      expect(await audits(a, 'auction_cancelled')).toEqual([{ previousState: 'waiting', reason: REASON, bidCount: 0 }]);
    });
  });

  it('race: approval vs start check, 50 runs, one consistent outcome each (AC 36)', async () => {
    const outcomes = { approvedLive: 0, refused: 0, approvedWaiting: 0 };
    for (let run = 0; run < 50; run++) {
      const offsetMs = (run % 10) - 5; // start_at within +/- 5 ms of now
      const a = (await pool.query<{ id: Id }>(
        `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, step_paise, start_at,
           duration_min, end_at, state, tc_version, visibility)
         VALUES ($1, 'Steel', 10, 'kg', 'FOB', 100000, 100, clock_timestamp() + $2 * interval '1 millisecond', 10,
           clock_timestamp() + interval '10 min', 'scheduled', $3, 'listed') RETURNING id`,
        [buyer, offsetMs, TC],
      )).rows[0]!.id;
      const first = await addSeller();
      await requestParticipant(a, first.id);
      const second = await addSeller();
      const req = await openRequest(a, second.id);
      const starter = (async () => {
        for (let i = 0; i < 20 && (await state(a)) === 'scheduled'; i++) {
          await startIfDue(deps, a);
          await sleep(2);
        }
      })();
      const [decision] = await Promise.all([approve(a, req), starter]);
      const final = await state(a);
      const started = await audits(a, 'auction_started');
      const deferred = await audits(a, 'auction_start_deferred');
      expect(started.length + deferred.length).toBe(1); // exactly one start decision
      const reqStatus = (await pool.query<{ status: string }>('SELECT status FROM join_requests WHERE id = $1', [req])).rows[0]!.status;
      const hasInvitation = ((await pool.query('SELECT 1 FROM invitations WHERE auction_id = $1 AND seller_id = $2', [a, second.id])).rowCount ?? 0) > 0;
      expect(hasInvitation).toBe(decision === 'ok'); // approval and its invitation commit together
      if (final === 'live') {
        expect(decision).toBe('ok'); // only a counted approval can make it Live
        expect(started).toEqual([{ approvedCount: 2 }]);
        expect(reqStatus).toBe('approved');
        outcomes.approvedLive++;
      } else {
        expect(final).toBe('waiting');
        expect(deferred).toEqual([{ approvedCount: 1, startAt: expect.any(String) as unknown }]);
        if (decision === 'ok') outcomes.approvedWaiting++; // sweeper first, then allowed while Waiting
        else {
          expect(decision).toBe('decision_closed');
          expect(reqStatus).toBe('requested');
          outcomes.refused++;
        }
      }
    }
    expect(outcomes.approvedLive + outcomes.refused + outcomes.approvedWaiting).toBe(50);
  });

  describe('per-auction eligibility (AC 45 engine parts, SEC-098)', () => {
    let S: { id: Id; email: string };
    let A: Id; let C: Id; let D: Id;
    let pendingInvitee: { id: Id; email: string };
    let invitee: { id: Id; email: string };

    beforeAll(async () => {
      S = await addSeller();
      invitee = await addSeller();
      pendingInvitee = await addSeller();
      A = await addAuction({ state: 'live', startIn: -60 }); // Listed, already started
      C = await addAuction({ visibility: 'private', state: 'live', startIn: -60 });
      D = await addAuction({ startIn: 3600, endIn: 4200 });
      await requestParticipant(A, S.id);
      await pair(S.id, 'pending'); // pair from the invite to C
      await invite(C, S.id);
      await openRequest(D, S.id);
      await pair(invitee.id, 'approved');
      await invite(A, invitee.id);
      await pair(pendingInvitee.id, 'pending');
      await invite(A, pendingInvitee.id);
    });

    it('S bids and sees prices in A only; pending in C; no access to D; the pair is unchanged', async () => {
      expect(await bid(S.id, A, 99_000)).toMatchObject({ accepted: true });
      const snapA = await getSnapshot(pool, { id: S.id, role: 'seller' }, A);
      expect(snapA).toMatchObject({ view: 'seller', approvalStatus: 'approved', l1Paise: 99_000 });
      expect(await bid(S.id, C, 99_000)).toMatchObject({ accepted: false, reason: 'not_approved' });
      const snapC = await getSnapshot(pool, { id: S.id, role: 'seller' }, C);
      expect(snapC).toMatchObject({ view: 'seller_restricted', approvalStatus: 'pending' });
      expect(snapC).not.toHaveProperty('l1Paise');
      expect(await getSnapshot(pool, { id: S.id, role: 'seller' }, D)).toBeNull();
      expect(await bid(S.id, D, 99_000)).toMatchObject({ accepted: false, reason: 'not_invited' });
      const p = await pool.query('SELECT status FROM seller_profiles WHERE seller_id = $1 AND buyer_id = $2', [S.id, buyer]);
      expect(p.rows).toEqual([{ status: 'pending' }]);
    });

    it('a pair-approved seller has no access to a Listed auction until that request is approved', async () => {
      const E = await addAuction({ startIn: 3600, endIn: 4200 });
      await openRequest(E, invitee.id);
      expect(await getSnapshot(pool, { id: invitee.id, role: 'seller' }, E)).toBeNull();
      expect(await bid(invitee.id, E, 99_000)).toMatchObject({ accepted: false, reason: 'not_invited' });
    });

    it('counts: 1 request participant + 1 pair-approved invitee = 2; a pending invitee does not count', async () => {
      expect(await countEligible(pool, A)).toBe(2);
      const b = (await getSnapshot(pool, { id: buyer, role: 'buyer' }, A)) as BuyerSnapshot;
      expect(b.approvedCount).toBe(2);
      const row = b.sellers.find((s) => s.sellerId === S.id)!;
      expect(row).toMatchObject({ status: 'approved', viaRequest: true, companyName: 'Request Co', gstin: '27BBBBB0000B1Z5' });
      expect(b.sellers.find((s) => s.sellerId === invitee.id)).toMatchObject({ status: 'approved', viaRequest: false, companyName: 'Pair Co' });

      const buyerCookie = await login(buyerEmail);
      const list = await request(app).get('/api/auctions').set('Cookie', buyerCookie);
      const item = (list.body.auctions as { id: Id; approvedCount: number; pendingCount: number }[]).find((x) => x.id === A)!;
      expect(item).toMatchObject({ approvedCount: 2, pendingCount: 1 });

      const sellerCookie = await login(S.email);
      const home = await request(app).get('/api/auctions').set('Cookie', sellerCookie);
      const mine = home.body.auctions as { id: Id; approvalStatus: string }[];
      expect(mine.find((x) => x.id === A)?.approvalStatus).toBe('approved');
      expect(mine.find((x) => x.id === C)?.approvalStatus).toBe('pending');
      expect(mine.find((x) => x.id === D)).toBeUndefined();
    });

    it('the pair approve route ignores request invitations (404); invite list shows links only', async () => {
      const buyerCookie = await login(buyerEmail);
      const res = await request(app).post(`/api/auctions/${A}/sellers/${S.id}/approve`).set('Origin', ORIGIN)
        .set('Cookie', buyerCookie).send({});
      expect(res.status).toBe(404);
      const p = await pool.query('SELECT status FROM seller_profiles WHERE seller_id = $1 AND buyer_id = $2', [S.id, buyer]);
      expect(p.rows).toEqual([{ status: 'pending' }]);
      const inv = await request(app).get(`/api/auctions/${A}/invites`).set('Cookie', buyerCookie);
      expect(inv.status).toBe(200);
      expect(inv.body.invites).toHaveLength(2); // the two links, not the request invitation
    });

    it('result: a request participant is a valid override target, shown with its request company', async () => {
      expect(await bid(invitee.id, A, 98_000)).toMatchObject({ accepted: true });
      await pool.query(`UPDATE auctions SET end_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [A]);
      await closeIfDue(deps, A);
      expect(await state(A)).toBe('awarded');
      const result = buyerResult((await loadResultData(pool, A))!)!;
      expect(result.award).toMatchObject({ sellerId: invitee.id, companyName: 'Pair Co' });
      expect(result.candidates).toEqual([{ sellerId: S.id, companyName: 'Request Co', bestPaise: 99_000, rank: 2 }]);
    });
  });
});
