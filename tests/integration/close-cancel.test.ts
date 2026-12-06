// T07 acceptance against Postgres: sweeper close timing, end states, auto award, restart,
// cancel route and cancel vs bid vs close races. Needs TEST_DATABASE_URL (skipped without it).
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { createApp } from '../../src/server/app.ts';
import { hashPassword } from '../../src/server/auth/password.ts';
import type { Config } from '../../src/server/config.ts';
import { createContext } from '../../src/server/context.ts';
import { withTransaction } from '../../src/server/db.ts';
import { cancelAuction } from '../../src/server/engine/cancel.ts';
import { closeIfDue, startIfDue } from '../../src/server/engine/close.ts';
import { createLogger } from '../../src/server/logger.ts';
import { startSweeper, sweepOnce } from '../../src/server/sweeper.ts';
import type { AuctionState, EngineDeps } from '../../src/shared/types.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';
const REASON = 'Specification changed by the plant';

interface AuctionRow {
  state: AuctionState; seq: string; end_at: Date; closed_at: Date | null; cancel_reason: string | null;
  override_deadline: Date | null; current_award_id: string | null;
}

describe.skipIf(!url)('close, award and cancel (T07)', () => {
  const schema = `t07_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const logger = createLogger({ write: () => {} });
  let pool: pg.Pool;
  let buyer: string;
  let otherBuyer: string;
  const sellers: string[] = [];
  let commits: string[] = [];
  let deps: EngineDeps;
  const ctx = () => ({ ...deps, logger });

  const makeApp = () => {
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'),
      appOrigin: ORIGIN, port: 0, isProduction: false,
    };
    return createApp(createContext(config, pool, logger));
  };

  /** start/end are offsets in ms from the DB clock. */
  const createAuction = async (opts: {
    state?: AuctionState; startMs?: number; endMs?: number; reserve?: number | null; owner?: string;
  } = {}) => {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, reserve_paise,
         step_paise, start_at, duration_min, end_at, tc_version, state)
       VALUES ($1, 'Steel', 10, 'kg', 'FOB', 100000, $2, 100,
         clock_timestamp() + $3 * interval '1 millisecond', 5,
         clock_timestamp() + $4 * interval '1 millisecond', 'tc-1', $5) RETURNING id`,
      [opts.owner ?? buyer, opts.reserve ?? null, opts.startMs ?? -60_000, opts.endMs ?? 3_600_000, opts.state ?? 'live'],
    );
    return r.rows[0]!.id;
  };

  const auction = async (id: string) =>
    (await pool.query<AuctionRow>('SELECT * FROM auctions WHERE id = $1', [id])).rows[0]!;

  const auditTypes = async (id: string) =>
    (await pool.query<{ type: string }>('SELECT type FROM audit_events WHERE auction_id = $1 ORDER BY id', [id]))
      .rows.map((r) => r.type);

  /** Moves the end time into the past without running the sweeper. */
  const expire = (id: string) =>
    pool.query(
      `UPDATE auctions SET start_at = clock_timestamp() - interval '10 min',
         end_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [id],
    );

  /** Stand-in for the T06 bid transaction with the same lock order: auction row first, then clock, then writes. */
  const simBid = (auctionId: string, sellerId: string, amount: number) =>
    withTransaction(pool, async (c) => {
      const a = (await c.query<{ state: string; seq: string }>(
        'SELECT state, seq FROM auctions WHERE id = $1 FOR UPDATE', [auctionId],
      )).rows[0]!;
      const open = (await c.query<{ open: boolean }>(
        'SELECT clock_timestamp() < end_at AS open FROM auctions WHERE id = $1', [auctionId],
      )).rows[0]!.open;
      if (a.state !== 'live' || !open) return false;
      const seq = Number(a.seq) + 1;
      const bid = await c.query<{ id: string }>(
        `INSERT INTO bids (auction_id, seller_id, amount_paise, seq, request_id)
         VALUES ($1, $2, $3, $4, gen_random_uuid()) RETURNING id`,
        [auctionId, sellerId, amount, seq],
      );
      await c.query(
        `INSERT INTO participants (auction_id, seller_id, best_bid_id, best_paise, best_seq)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (auction_id, seller_id) DO UPDATE
           SET best_bid_id = EXCLUDED.best_bid_id, best_paise = EXCLUDED.best_paise, best_seq = EXCLUDED.best_seq
           WHERE EXCLUDED.best_paise < participants.best_paise`,
        [auctionId, sellerId, bid.rows[0]!.id, amount, seq],
      );
      await c.query('UPDATE auctions SET seq = $2 WHERE id = $1', [auctionId, seq]);
      return true;
    });

  let app: ReturnType<typeof makeApp>; // one app: the session secret is per app
  const login = async (email: string) => {
    const res = await request(app).post('/api/login').set('Origin', ORIGIN).send({ email, password });
    expect(res.status).toBe(200);
    return (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
  };
  const postCancel = (cookie: string, id: string, body: unknown) =>
    request(app).post(`/api/auctions/${id}/cancel`).set('Origin', ORIGIN).set('Cookie', cookie).send(body as object);

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 30 });
    await provisionSchema(schema);
    buyer = await seedBuyer(pool, 'buyer@example.com', password);
    otherBuyer = await seedBuyer(pool, 'other.buyer@example.com', password);
    for (const n of [1, 2, 3]) {
      const r = await pool.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'seller') RETURNING id`,
        [`seller${n}@example.com`, await hashPassword(password)],
      );
      sellers.push(r.rows[0]!.id);
    }
    deps = { pool, onCommit: (id) => void commits.push(id) };
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  describe('close and end states (FR-15, FR-16)', () => {
    it('no bids: No Bids, no award, no override window', async () => {
      const id = await createAuction();
      await expire(id);
      commits = [];
      await closeIfDue(deps, id);
      const a = await auction(id);
      expect(a.state).toBe('no_bids');
      expect(a.closed_at).not.toBeNull();
      expect(a.current_award_id).toBeNull();
      expect(a.override_deadline).toBeNull();
      expect(await auditTypes(id)).toEqual(['auction_closed']);
      expect(commits).toEqual([id]);
    });

    it('best above reserve: Reserve Price Not Met, no award', async () => {
      const id = await createAuction({ reserve: 50_000 });
      await simBid(id, sellers[0]!, 60_000);
      await expire(id);
      await closeIfDue(deps, id);
      const a = await auction(id);
      expect(a.state).toBe('reserve_not_met');
      expect(a.current_award_id).toBeNull();
      expect((await pool.query('SELECT 1 FROM awards WHERE auction_id = $1', [id])).rowCount).toBe(0);
      expect(await auditTypes(id)).toEqual(['auction_closed']);
    });

    it('L1 at reserve is awarded automatically; equal price ranks the earlier bid first', async () => {
      const id = await createAuction({ reserve: 50_000 });
      await simBid(id, sellers[0]!, 70_000);
      await simBid(id, sellers[1]!, 50_000); // earlier at 500.00
      await simBid(id, sellers[2]!, 60_000);
      await simBid(id, sellers[2]!, 50_000); // later at the same price
      await expire(id);
      await closeIfDue(deps, id);
      const a = await auction(id);
      expect(a.state).toBe('awarded');
      const award = (await pool.query(
        'SELECT id, seller_id, amount_paise, kind, actor_user_id, tc_version, reason FROM awards WHERE auction_id = $1', [id],
      )).rows;
      expect(award).toHaveLength(1);
      expect(award[0]).toMatchObject({
        id: a.current_award_id, seller_id: sellers[1], amount_paise: '50000',
        kind: 'auto', actor_user_id: null, tc_version: 'tc-1', reason: null,
      });
      expect(a.override_deadline!.getTime() - a.closed_at!.getTime()).toBe(24 * 3600 * 1000);
      expect(a.closed_at!.getTime()).toBeGreaterThanOrEqual(a.end_at.getTime());
      expect(await auditTypes(id)).toEqual(['auction_closed', 'award_auto']);
      const ev = (await pool.query<{ actor_user_id: string | null; data: Record<string, unknown> }>(
        `SELECT actor_user_id, data FROM audit_events WHERE auction_id = $1 AND type = 'award_auto'`, [id],
      )).rows[0]!;
      expect(ev.actor_user_id).toBeNull();
      expect(ev.data).toMatchObject({ sellerId: sellers[1], amountPaise: 50_000, tcVersion: 'tc-1' });
    });

    it('no reserve: lowest bid wins', async () => {
      const id = await createAuction();
      await simBid(id, sellers[0]!, 90_000);
      await simBid(id, sellers[1]!, 80_000);
      await expire(id);
      await closeIfDue(deps, id);
      expect((await auction(id)).state).toBe('awarded');
      const w = await pool.query('SELECT seller_id FROM awards WHERE auction_id = $1', [id]);
      expect(w.rows[0]).toEqual({ seller_id: sellers[1] });
    });

    it('does nothing before end time, twice, or on a cancelled auction', async () => {
      const early = await createAuction();
      const seqBefore = (await auction(early)).seq;
      commits = [];
      await closeIfDue(deps, early);
      expect((await auction(early)).state).toBe('live');
      expect((await auction(early)).seq).toBe(seqBefore);

      const done = await createAuction();
      await expire(done);
      await closeIfDue(deps, done);
      await closeIfDue(deps, done);
      expect(await auditTypes(done)).toEqual(['auction_closed']);

      const cancelled = await createAuction({ state: 'cancelled' });
      await expire(cancelled);
      await closeIfDue(deps, cancelled);
      await sweepOnce(ctx());
      expect((await auction(cancelled)).state).toBe('cancelled');
      expect(await auditTypes(cancelled)).toEqual([]);
      expect(commits).toEqual([done]);
    });

    it('starts a due scheduled auction; leaves a future one', async () => {
      const due = await createAuction({ state: 'scheduled', startMs: -10 });
      const future = await createAuction({ state: 'scheduled', startMs: 60_000, endMs: 120_000 });
      await startIfDue(deps, due);
      await startIfDue(deps, future);
      expect((await auction(due)).state).toBe('live');
      expect((await auction(future)).state).toBe('scheduled');
    });

    it('closes within 1 s of end time with the sweeper running', async () => {
      const id = await createAuction({ endMs: 300 });
      const stop = startSweeper(ctx());
      try {
        const deadline = Date.now() + 3000;
        while ((await auction(id)).state === 'live' && Date.now() < deadline) await sleep(25);
      } finally {
        stop();
      }
      const a = await auction(id);
      expect(a.state).toBe('no_bids');
      const lag = a.closed_at!.getTime() - a.end_at.getTime();
      expect(lag).toBeGreaterThanOrEqual(0);
      expect(lag).toBeLessThan(1000);
    });

    it('restart: overdue auctions close on the startup pass; end time unchanged (NFR-03)', async () => {
      const overdue = await createAuction();
      await simBid(overdue, sellers[0]!, 70_000);
      await expire(overdue);
      const neverStarted = await createAuction({ state: 'scheduled', startMs: -120_000, endMs: -60_000 });
      const before = await auction(overdue);
      const beforeNs = await auction(neverStarted);

      // A fresh context and sweeper, as after a process restart.
      const restarted = { pool, onCommit: () => {}, logger };
      const stop = startSweeper(restarted);
      try {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const states = [(await auction(overdue)).state, (await auction(neverStarted)).state];
          if (!states.includes('live') && !states.includes('scheduled')) break;
          await sleep(25);
        }
      } finally {
        stop();
      }
      const after = await auction(overdue);
      expect(after.state).toBe('awarded');
      expect(after.end_at.getTime()).toBe(before.end_at.getTime());
      expect(after.closed_at!.getTime()).toBeGreaterThan(after.end_at.getTime());
      const ns = await auction(neverStarted);
      expect(ns.state).toBe('no_bids');
      expect(ns.end_at.getTime()).toBe(beforeNs.end_at.getTime());
    });
  });

  describe('cancel (FR-17)', () => {
    it('engine: cancels live with reason, audit with previous state and bid count', async () => {
      const id = await createAuction();
      await simBid(id, sellers[0]!, 90_000);
      commits = [];
      const r = await cancelAuction(deps, { userId: buyer, ip: '127.0.0.1' }, id, `  ${REASON}  `);
      expect(r).toEqual({ ok: true });
      const a = await auction(id);
      expect(a.state).toBe('cancelled');
      expect(a.cancel_reason).toBe(REASON);
      expect(commits).toEqual([id]);
      const ev = (await pool.query<{ actor_user_id: string; data: Record<string, unknown>; ip: string }>(
        `SELECT actor_user_id, data, host(ip) AS ip FROM audit_events WHERE auction_id = $1`, [id],
      )).rows;
      expect(ev).toHaveLength(1);
      expect(ev[0]).toEqual({
        actor_user_id: buyer, ip: '127.0.0.1',
        data: { previousState: 'live', reason: REASON, bidCount: 1 },
      });
      expect(await simBid(id, sellers[1]!, 80_000)).toBe(false); // later bids rejected
    });

    it('engine: rejects short reason, wrong owner and bad id without writing', async () => {
      const id = await createAuction();
      expect(await cancelAuction(deps, { userId: buyer, ip: '' }, id, 'too short')).toEqual({ ok: false, error: 'invalid_input' });
      expect(await cancelAuction(deps, { userId: buyer, ip: '' }, id, '\u{1F600}'.repeat(5)))
        .toEqual({ ok: false, error: 'invalid_input' });
      expect(await cancelAuction(deps, { userId: otherBuyer, ip: '' }, id, REASON)).toEqual({ ok: false, error: 'forbidden' });
      expect(await cancelAuction(deps, { userId: buyer, ip: '' }, 'nope', REASON)).toEqual({ ok: false, error: 'not_found' });
      expect((await auction(id)).state).toBe('live');
      expect(await auditTypes(id)).toEqual([]);
    });

    it('engine: draft and scheduled can be cancelled; end states cannot', async () => {
      const draft = await createAuction({ state: 'draft', startMs: 60_000, endMs: 120_000 });
      const sched = await createAuction({ state: 'scheduled', startMs: 60_000, endMs: 120_000 });
      expect(await cancelAuction(deps, { userId: buyer, ip: '' }, draft, REASON)).toEqual({ ok: true });
      expect(await cancelAuction(deps, { userId: buyer, ip: '' }, sched, REASON)).toEqual({ ok: true });
      for (const state of ['awarded', 'no_bids', 'reserve_not_met', 'cancelled'] as const) {
        const id = await createAuction({ state });
        expect(await cancelAuction(deps, { userId: buyer, ip: '' }, id, REASON)).toEqual({ ok: false, error: 'conflict' });
      }
    });

    it('engine: blocked at/after end time even before the sweeper closes it', async () => {
      const id = await createAuction();
      await expire(id);
      expect(await cancelAuction(deps, { userId: buyer, ip: '' }, id, REASON)).toEqual({ ok: false, error: 'conflict' });
      expect((await auction(id)).state).toBe('live');
      await closeIfDue(deps, id);
      expect((await auction(id)).state).toBe('no_bids');
    });

    it('route: 200 for the owner; 400 / 403 / 404 / 409 otherwise', async () => {
      app = makeApp();
      const buyerCookie = await login('buyer@example.com');
      const otherCookie = await login('other.buyer@example.com');
      const sellerCookie = await login('seller1@example.com');
      const id = await createAuction();

      const bad = await postCancel(buyerCookie, id, { reason: 'short' });
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ error: 'invalid_input', fields: { reason: 'reason_length' } });
      expect((await postCancel(buyerCookie, id, {})).status).toBe(400);
      expect((await postCancel(buyerCookie, id, { reason: REASON, extra: 1 })).status).toBe(400);
      expect((await postCancel(otherCookie, id, { reason: REASON })).status).toBe(403);
      expect((await postCancel(sellerCookie, id, { reason: REASON })).status).toBe(403);
      expect((await postCancel(buyerCookie, '00000000-0000-4000-8000-000000000000', { reason: REASON })).status).toBe(404);
      const anon = await request(app).post(`/api/auctions/${id}/cancel`).set('Origin', ORIGIN).send({ reason: REASON });
      expect(anon.status).toBe(401);
      expect((await auction(id)).state).toBe('live');

      const ok = await postCancel(buyerCookie, id, { reason: REASON });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ state: 'cancelled' });
      const again = await postCancel(buyerCookie, id, { reason: REASON });
      expect(again.status).toBe(409);
      expect(again.body).toEqual({ error: 'conflict' });
    });
  });

  describe('races (SEC-041): one outcome only', () => {
    it('cancel and close waiting behind a bid lock across the end time: close wins, cancel refused', async () => {
      const id = await createAuction({ endMs: 400 });
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM auctions WHERE id = $1 FOR UPDATE', [id]);
        const cancel = cancelAuction(deps, { userId: buyer, ip: '' }, id, REASON);
        const close = closeIfDue(deps, id);
        await sleep(600); // end time passes while both wait for the lock
        await holder.query('COMMIT');
        expect(await cancel).toEqual({ ok: false, error: 'conflict' });
        await close;
      } finally {
        holder.release();
      }
      await closeIfDue(deps, id); // in case close took the lock before the end
      expect((await auction(id)).state).toBe('no_bids');
      expect(await auditTypes(id)).toEqual(['auction_closed']);
    });

    it('many bids, cancels and closes around the end time give one consistent outcome', async () => {
      for (let round = 0; round < 12; round++) {
        const id = await createAuction({ endMs: 40 + round * 5 });
        const tasks: Promise<unknown>[] = [];
        for (let i = 0; i < 9; i++) tasks.push(simBid(id, sellers[i % 3]!, 90_000 - round * 100 - i * 1000));
        if (round % 3 !== 2) {
          for (let i = 0; i < 3; i++) tasks.push(cancelAuction(deps, { userId: buyer, ip: '' }, id, REASON));
        }
        for (let i = 0; i < 3; i++) tasks.push(sleep(30 + i * 15).then(() => closeIfDue(deps, id)));
        await Promise.all(tasks);
        await sleep(120); // past every end time in this round
        await closeIfDue(deps, id);

        const a = await auction(id);
        const types = await auditTypes(id);
        const terminal = types.filter((t) => t === 'auction_cancelled' || t === 'auction_closed');
        expect(terminal).toHaveLength(1);
        const awards = (await pool.query<{ seller_id: string; amount_paise: string }>(
          'SELECT seller_id, amount_paise FROM awards WHERE auction_id = $1', [id],
        )).rows;
        const terminalAt = (await pool.query<{ at: Date }>(
          `SELECT created_at AS at FROM audit_events WHERE auction_id = $1 AND type IN ('auction_cancelled','auction_closed')`,
          [id],
        )).rows[0]!.at;
        const lateBids = await pool.query(
          'SELECT 1 FROM bids WHERE auction_id = $1 AND accepted_at > $2',
          [id, terminalAt],
        );
        expect(lateBids.rowCount).toBe(0); // no bid accepted after cancel or close

        if (a.state === 'cancelled') {
          expect(awards).toHaveLength(0);
        } else {
          expect(['awarded', 'no_bids']).toContain(a.state);
          const l1 = (await pool.query<{ seller_id: string; best_paise: string }>(
            'SELECT seller_id, best_paise FROM participants WHERE auction_id = $1 ORDER BY best_paise, best_seq LIMIT 1', [id],
          )).rows[0];
          if (l1) expect(awards).toEqual([{ seller_id: l1.seller_id, amount_paise: l1.best_paise }]);
          else expect(awards).toHaveLength(0);
        }
      }
    });
  });
});
