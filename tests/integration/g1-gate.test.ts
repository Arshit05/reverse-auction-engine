// G1 test gate (tester). Gaps not covered by the T04-T07 builder tests:
// - cancel vs bid vs close races against the REAL bid engine (T07 used a stand-in)
// - 100 concurrent bids from 100 distinct sellers, with timing numbers
// - seller payload leak scan (other seller identity, reserve) over HTTP responses and bid outcomes
// - role / ownership matrix (SEC-010, SEC-012), invite single use under concurrency and expiry (SEC-008)
// - DB-level insert-only triggers as the current app role (SEC-020; trigger disable blocked since T15/CR-1)
// Needs TEST_DATABASE_URL (skipped without it); uses a throwaway schema.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { hashInviteToken } from '../../src/server/api/routes/invites.ts';
import { createApp } from '../../src/server/app.ts';
import { hashPassword } from '../../src/server/auth/password.ts';
import type { Config } from '../../src/server/config.ts';
import { createContext } from '../../src/server/context.ts';
import { placeBid } from '../../src/server/engine/bid.ts';
import { cancelAuction } from '../../src/server/engine/cancel.ts';
import { closeIfDue } from '../../src/server/engine/close.ts';
import { createLogger } from '../../src/server/logger.ts';
import { CURRENT_TC_VERSION } from '../../src/server/terms.ts';
import type { Actor, BidOutcome, EngineDeps, Id } from '../../src/shared/types.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';
const REASON = 'Specification changed by the plant';
const RESERVE_RUPEES = '777.77'; // distinctive, so a leak scan cannot match by accident
const RESERVE_PAISE = 77_777;

type Agent = ReturnType<typeof request.agent>;

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;

describe.skipIf(!url)('G1 gate', () => {
  const schema = `g1_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const logLines: string[] = [];
  let pool: pg.Pool;
  let deps: EngineDeps;
  let app: ReturnType<typeof createApp>;
  let buyerA: Id;
  let buyerB: Id;
  let pwHash: string;

  const future = (hours = 24) => new Date(Date.now() + hours * 3600_000).toISOString();
  // New-account invite accepts count toward the per-IP sign-up limit (SEC-082): each gets its own client IP.
  const post = (agent: Agent, path: string, body: unknown = {}) =>
    agent.post(`/api${path}`).set('Origin', ORIGIN)
      .set('X-Forwarded-For', path.endsWith('/accept') ? `10.${randomBytes(3).join('.')}` : '127.0.0.1')
      .send(body as object);
  const login = async (email: string) => {
    const agent = request.agent(app);
    const res = await post(agent, '/login', { email, password });
    expect(res.status).toBe(200);
    return agent;
  };

  /** Live auction straight in the DB; times are ms offsets from the DB clock. */
  const liveAuction = async (opts: { endMs?: number; reserve?: number | null; owner?: Id; step?: number; extCount?: number } = {}) => {
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, reserve_paise,
         step_paise, start_at, duration_min, end_at, tc_version, state, ext_count)
       VALUES ($1, 'Steel', 10, 'kg', 'FOB', 100000, $2, $3, clock_timestamp() - interval '1 min', 5,
         clock_timestamp() + $4 * interval '1 millisecond', $5, 'live', $6) RETURNING id`,
      [opts.owner ?? buyerA, opts.reserve ?? null, opts.step ?? 100, opts.endMs ?? 3_600_000, CURRENT_TC_VERSION,
        opts.extCount ?? 0],
    );
    return r.rows[0]!.id;
  };

  /** Seller account with an approved profile for `buyer`, an accepted invitation and current T&C. */
  const readySeller = async (auctionId: Id, buyer: Id = buyerA, status = 'approved'): Promise<Actor & { email: string }> => {
    const email = `s_${randomBytes(5).toString('hex')}@example.com`;
    const u = await pool.query<{ id: Id }>(
      `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'seller') RETURNING id`, [email, pwHash],
    );
    const id = u.rows[0]!.id;
    await pool.query(
      `INSERT INTO seller_profiles (seller_id, buyer_id, company_name, gstin, contact_name, contact_phone, status)
       VALUES ($1, $2, $3, '27AAAAA0000A1Z5', 'Name', '9999999999', $4)
       ON CONFLICT DO NOTHING`,
      [id, buyer, `Company-${id.slice(0, 8)}`, status],
    );
    await pool.query(
      `INSERT INTO invitations (auction_id, seller_id, token_hash, expires_at, used_at, rules_accepted_at, tc_version_accepted)
       VALUES ($1, $2, $3, clock_timestamp() + interval '1 day', clock_timestamp(), clock_timestamp(), $4)`,
      [auctionId, id, randomBytes(32).toString('hex'), CURRENT_TC_VERSION],
    );
    return { userId: id, ip: '127.0.0.1', email };
  };

  const bid = (s: Actor, auctionId: Id, amountPaise: number, confirmedUnusual = true) =>
    placeBid(deps, s, { auctionId, amountPaise, requestId: randomUUID(), confirmedUnusual });

  const q = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
    (await pool.query<T>(sql, params)).rows;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 20 });
    await provisionSchema(schema);
    buyerA = await seedBuyer(pool, 'g1.buyer.a@example.com', password);
    buyerB = await seedBuyer(pool, 'g1.buyer.b@example.com', password);
    pwHash = await hashPassword(password);
    deps = { pool, onCommit: () => {} };
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'), appOrigin: ORIGIN, port: 0,
      isProduction: false,
    };
    app = createApp(createContext(config, pool, createLogger({ write: (l: string) => void logLines.push(l) })));
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  // ---------------------------------------------------------------- races with the real engine
  describe('SEC-041 races with the real placeBid', () => {
    /** Checks one auction after a race: exactly one terminal event, no late bids, award = L1, audit matches. */
    const assertConsistent = async (id: Id, outcomes: BidOutcome[]) => {
      const a = (await q<{ state: string; current_award_id: Id | null; l1_bid_id: Id | null; reserve_paise: string | null }>(
        'SELECT state, current_award_id, l1_bid_id, reserve_paise FROM auctions WHERE id = $1', [id],
      ))[0]!;
      const terminal = await q<{ type: string; at: Date }>(
        `SELECT type, created_at AS at FROM audit_events
          WHERE auction_id = $1 AND type IN ('auction_cancelled', 'auction_closed')`, [id],
      );
      expect(terminal).toHaveLength(1);
      const bids = await q<{ id: Id; seller_id: Id; amount_paise: string; seq: string; accepted_at: Date }>(
        'SELECT id, seller_id, amount_paise, seq, accepted_at FROM bids WHERE auction_id = $1 ORDER BY seq', [id],
      );
      for (const b of bids) expect(b.accepted_at.getTime()).toBeLessThanOrEqual(terminal[0]!.at.getTime());
      const accepted = outcomes.filter((o) => o.accepted);
      expect(bids).toHaveLength(accepted.length);
      for (const o of outcomes.filter((x) => !x.accepted)) {
        expect(['cancelled', 'ended', 'own_step', 'l1_step', 'equals_l1']).toContain((o as { reason: string }).reason);
      }
      const bidAudits = await q<{ n: string }>(
        `SELECT count(*) n FROM audit_events WHERE auction_id = $1 AND type = 'bid_accepted'`, [id],
      );
      expect(Number(bidAudits[0]!.n)).toBe(bids.length);
      const awards = await q<{ seller_id: Id; amount_paise: string }>(
        'SELECT seller_id, amount_paise FROM awards WHERE auction_id = $1', [id],
      );
      if (a.state === 'cancelled') {
        expect(terminal[0]!.type).toBe('auction_cancelled');
        expect(awards).toHaveLength(0);
      } else {
        expect(terminal[0]!.type).toBe('auction_closed');
        if (bids.length === 0) {
          expect(a.state).toBe('no_bids');
          expect(awards).toHaveLength(0);
        } else {
          const min = bids.reduce((m, b) => (Number(b.amount_paise) < Number(m.amount_paise) ? b : m));
          expect(a.l1_bid_id).toBe(min.id);
          // AR-8: best above the reserve means no winner; best equal to the reserve is awarded.
          if (a.reserve_paise !== null && Number(min.amount_paise) > Number(a.reserve_paise)) {
            expect(a.state).toBe('reserve_not_met');
            expect(awards).toHaveLength(0);
            expect(a.current_award_id).toBeNull();
          } else {
            expect(a.state).toBe('awarded');
            expect(awards).toEqual([{ seller_id: min.seller_id, amount_paise: min.amount_paise }]);
          }
        }
      }
      return a.state;
    };

    it('bid, cancel and close queued behind a held lock across the end time: close wins', async () => {
      const id = await liveAuction({ endMs: 400 });
      const s = await readySeller(id);
      const holder = await pool.connect();
      let outcome: BidOutcome;
      let cancel: Awaited<ReturnType<typeof cancelAuction>>;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM auctions WHERE id = $1 FOR UPDATE', [id]);
        const pBid = bid(s, id, 90_000);
        const pCancel = cancelAuction(deps, { userId: buyerA, ip: '' }, id, REASON);
        const pClose = closeIfDue(deps, id);
        await sleep(700); // end time passes while all three wait for the lock
        await holder.query('COMMIT');
        [outcome, cancel] = await Promise.all([pBid, pCancel]);
        await pClose;
      } finally {
        holder.release();
      }
      await closeIfDue(deps, id);
      expect(outcome).toMatchObject({ accepted: false, reason: 'ended' });
      expect(cancel).toEqual({ ok: false, error: 'conflict' });
      expect(await assertConsistent(id, [outcome])).toBe('no_bids');
    });

    it('lock released before the end: cancel and bid both resolve in lock order, one terminal outcome', async () => {
      const id = await liveAuction({ endMs: 5_000 });
      const s = await readySeller(id);
      const holder = await pool.connect();
      let outcome: BidOutcome;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM auctions WHERE id = $1 FOR UPDATE', [id]);
        const pCancel = cancelAuction(deps, { userId: buyerA, ip: '' }, id, REASON);
        await sleep(50); // cancel queues first
        const pBid = bid(s, id, 90_000);
        await sleep(50);
        await holder.query('COMMIT');
        const [c, o] = await Promise.all([pCancel, pBid]);
        outcome = o;
        expect(c).toEqual({ ok: true });
      } finally {
        holder.release();
      }
      expect(outcome).toMatchObject({ accepted: false, reason: 'cancelled' });
      expect(await assertConsistent(id, [outcome])).toBe('cancelled');
    });

    it('30 rounds of real bids, cancels and closes around the end time give one consistent outcome', async () => {
      const states = new Map<string, number>();
      for (let round = 0; round < 30; round++) {
        // ext_count = 10 (AR-5 cap reached) so the end time cannot move and bids really straddle it.
        const id = await liveAuction({ endMs: 60 + (round % 10) * 8, reserve: round % 4 === 0 ? 95_000 : null, extCount: 10 });
        const sellers = await Promise.all([0, 1, 2].map(() => readySeller(id)));
        const bidCalls: Promise<BidOutcome>[] = [];
        const other: Promise<unknown>[] = [];
        for (let i = 0; i < 12; i++) {
          bidCalls.push(sleep(i * 6).then(() => bid(sellers[i % 3]!, id, 99_000 - i * 700 - round)));
        }
        if (round % 3 !== 2) {
          for (let i = 0; i < 2; i++) other.push(sleep(20 + i * 30).then(() => cancelAuction(deps, { userId: buyerA, ip: '' }, id, REASON)));
        }
        for (let i = 0; i < 4; i++) other.push(sleep(40 + i * 20).then(() => closeIfDue(deps, id)));
        const outcomes = await Promise.all(bidCalls);
        await Promise.all(other);
        await sleep(150);
        await closeIfDue(deps, id);
        const state = await assertConsistent(id, outcomes);
        states.set(state, (states.get(state) ?? 0) + 1);
      }
      // Evidence for the report: which outcomes the rounds produced.
      console.log('[G1] race round end states', Object.fromEntries(states));
    }, 60_000);
  });

  // ---------------------------------------------------------------- 100 concurrent bids + timing
  describe('SEC-041/043 concurrency and bid timing', () => {
    it('100 concurrent bids from 100 sellers: none lost or duplicated, ranking consistent', async () => {
      const id = await liveAuction({ step: 1 });
      const sellers = await Promise.all(Array.from({ length: 100 }, () => readySeller(id)));
      const times: number[] = [];
      const started = performance.now();
      const outcomes = await Promise.all(sellers.map(async (s, i) => {
        const t0 = performance.now();
        const o = await bid(s, id, 99_990 - i * 13);
        times.push(performance.now() - t0);
        return o;
      }));
      const wallMs = performance.now() - started;
      const accepted = outcomes.filter((o) => o.accepted);
      const rejected = outcomes.filter((o) => !o.accepted);
      for (const o of rejected) expect(['l1_step', 'equals_l1']).toContain((o as { reason: string }).reason);
      const bids = await q<{ seller_id: Id; amount_paise: string; seq: string }>(
        'SELECT seller_id, amount_paise, seq FROM bids WHERE auction_id = $1 ORDER BY seq', [id],
      );
      expect(bids).toHaveLength(accepted.length);
      expect(new Set(bids.map((b) => b.seller_id)).size).toBe(bids.length); // one bid per seller, no duplicates
      expect(bids.map((b) => Number(b.seq))).toEqual(bids.map((_, i) => i + 1));
      // Replay the rule sequence in lock order: each accepted bid either beat L1 by >= step or was above L1.
      let l1: number | null = null;
      for (const b of bids) {
        const amt = Number(b.amount_paise);
        if (l1 !== null) expect(amt <= l1 - 1 || amt > l1).toBe(true); // step = 1 paise here
        if (l1 === null || amt < l1) l1 = amt;
      }
      const l1Row = await q<{ amount_paise: string }>(
        'SELECT b.amount_paise FROM auctions a JOIN bids b ON b.id = a.l1_bid_id WHERE a.id = $1', [id],
      );
      expect(Number(l1Row[0]!.amount_paise)).toBe(Math.min(...bids.map((b) => Number(b.amount_paise))));
      expect(new Set(bids.map((b) => b.amount_paise)).size).toBe(bids.length);
      const parts = await q<{ n: string }>('SELECT count(*) n FROM participants WHERE auction_id = $1', [id]);
      expect(Number(parts[0]!.n)).toBe(bids.length);
      const reqs = await q<{ n: string }>('SELECT count(*) n FROM bid_requests WHERE auction_id = $1', [id]);
      expect(Number(reqs[0]!.n)).toBe(100);
      const sorted = [...times].sort((a, b) => a - b);
      console.log(`[G1] 100 concurrent bids: accepted=${accepted.length} wall=${wallMs.toFixed(0)}ms ` +
        `p50=${pct(sorted, 50).toFixed(1)} p95=${pct(sorted, 95).toFixed(1)} max=${sorted.at(-1)!.toFixed(1)}ms ` +
        `throughput=${(100 / (wallMs / 1000)).toFixed(0)} bids/s`);
    }, 30_000);

    it('100 concurrent equal bids from 100 sellers: exactly one accepted', async () => {
      const id = await liveAuction();
      const sellers = await Promise.all(Array.from({ length: 100 }, () => readySeller(id)));
      const outcomes = await Promise.all(sellers.map((s) => bid(s, id, 95_000)));
      expect(outcomes.filter((o) => o.accepted)).toHaveLength(1);
      expect(outcomes.filter((o) => !o.accepted).every((o) => (o as { reason: string }).reason === 'equals_l1')).toBe(true);
    });

    it('sequential bid latency (single seller, 200 accepted bids)', async () => {
      const id = await liveAuction({ step: 1 });
      const s = await readySeller(id);
      const times: number[] = [];
      for (let i = 0; i < 200; i++) {
        const t0 = performance.now();
        const o = await bid(s, id, 99_000 - i * 10);
        times.push(performance.now() - t0);
        expect(o.accepted).toBe(true);
      }
      const sorted = [...times].sort((a, b) => a - b);
      console.log(`[G1] sequential bids: p50=${pct(sorted, 50).toFixed(1)} p95=${pct(sorted, 95).toFixed(1)} ` +
        `p99=${pct(sorted, 99).toFixed(1)} max=${sorted.at(-1)!.toFixed(1)}ms`);
      expect(pct(sorted, 95)).toBeLessThan(500); // NFR-01 budget is end to end; engine share must be well below
    });
  });

  // ---------------------------------------------------------------- leaks
  describe('SEC-030/031/013 seller payload leaks (HTTP + engine outcomes available in M1)', () => {
    it('seller A traffic never contains seller B identity or the reserve', async () => {
      // Real flow over HTTP: buyer creates auction with a reserve, two sellers join by invite.
      const buyer = await login('g1.buyer.a@example.com');
      const created = await post(buyer, '/auctions', {
        product: 'Copper', qty: 5, unit: 't', deliveryTerms: 'Delivered', ceiling: '1000', reserve: RESERVE_RUPEES,
        step: '1', startAt: future(), durationMin: 30,
      });
      expect(created.status).toBe(201);
      const id = created.body.id as Id;
      const token = async () => ((await post(buyer, `/auctions/${id}/invites`)).body.url as string).split('/invite/')[1]!;
      const tA = await token();
      const tB = await token();
      const sellerB = { email: `leakb_${randomBytes(4).toString('hex')}@example.com`, company: 'SecretRival Industries', gstin: '29ABCDE1234F1Z5' };
      const sA = request.agent(app);
      const sB = request.agent(app);
      const seen: string[] = [];
      const keep = (res: request.Response) => { seen.push(JSON.stringify(res.body), JSON.stringify(res.headers)); return res; };

      keep(await sA.get(`/api/invites/${tA}`));
      const accA = keep(await post(sA, `/invites/${tA}/accept`, { consent: true,
        email: `leaka_${randomBytes(4).toString('hex')}@example.com`, password,
        profile: { companyName: 'Alpha Co', gstin: '27AAPFU0939F1ZV', contactName: 'A', contactPhone: '9800000000' },
      }));
      expect(accA.status).toBe(200);
      const accB = await post(sB, `/invites/${tB}/accept`, { consent: true,
        email: sellerB.email, password,
        profile: { companyName: sellerB.company, gstin: sellerB.gstin, contactName: 'B', contactPhone: '9811111111' },
      });
      expect(accB.status).toBe(200);
      const sellerAId = accA.body.id as Id;
      const sellerBId = accB.body.id as Id;
      keep(await post(sA, `/auctions/${id}/accept-rules`, { tcVersion: CURRENT_TC_VERSION }));
      await post(sB, `/auctions/${id}/accept-rules`, { tcVersion: CURRENT_TC_VERSION });
      // Third invite so the buyer can publish.
      await token();
      expect((await post(buyer, `/auctions/${id}/publish`)).status).toBe(204);
      keep(await sA.get('/api/auctions'));
      // Pending seller A: bid must carry no price data (SEC-013).
      await pool.query(`UPDATE auctions SET start_at = clock_timestamp() - interval '1 s' WHERE id = $1`, [id]);
      const pending = await bid({ userId: sellerAId, ip: '127.0.0.1' }, id, 90_000);
      expect(pending).toMatchObject({ accepted: false, reason: 'not_approved', nextValidPaise: null });
      seen.push(JSON.stringify(pending));
      for (const sid of [sellerAId, sellerBId]) {
        expect((await post(buyer, `/auctions/${id}/sellers/${sid}/approve`)).status).toBe(204);
      }
      // B takes L1, A probes prices on both sides of the reserve (never the reserve value itself, so a
      // match in the captured traffic can only come from the server).
      expect((await bid({ userId: sellerBId, ip: '127.0.0.1' }, id, 80_050)).accepted).toBe(true);
      for (const amount of [100_000, 80_050, 80_000, 78_000, 77_001, 60_000]) {
        seen.push(JSON.stringify(await bid({ userId: sellerAId, ip: '127.0.0.1' }, id, amount, false)));
      }
      keep(await sA.get('/api/auctions'));
      keep(await sA.get(`/api/auctions/${id}`));
      const termsRes = keep(await sA.get(`/api/auctions/${id}/terms`));
      expect(termsRes.status).toBe(200);
      expect(Object.keys(termsRes.body).sort()).toEqual(['notice', 'rules', 'terms', 'version']);
      keep(await post(sA, `/auctions/${id}/cancel`, { reason: REASON }));
      keep(await post(sA, `/auctions/${id}/sellers/${sellerBId}/approve`));
      keep(await sA.put(`/api/profile/${buyerA}`).set('Origin', ORIGIN).send({ companyName: 'Alpha Co', gstin: '27AAPFU0939F1ZV', contactName: 'A', contactPhone: '9800000000' }));

      const blob = seen.join('\n');
      for (const needle of [sellerBId, sellerB.email, sellerB.company, sellerB.gstin, RESERVE_RUPEES, String(RESERVE_PAISE), '77777']) {
        expect(blob, `seller A traffic contains ${needle}`).not.toContain(needle);
      }
      // Logs: no passwords or raw invite tokens; GSTIN not in full (SEC-050).
      const logs = logLines.join('\n');
      for (const needle of [password, tA, tB, sellerB.gstin, '27AAPFU0939F1ZV']) expect(logs).not.toContain(needle);
    });
  });

  // ---------------------------------------------------------------- roles / ownership
  describe('SEC-010/012 auth and role matrix', () => {
    it('unauthenticated 401, seller 403 on buyer actions, buyer B 403 on buyer A auction, non-invited 404', async () => {
      const a = await login('g1.buyer.a@example.com');
      const b = await login('g1.buyer.b@example.com');
      const id = (await post(a, '/auctions', {
        product: 'Zinc', qty: 1, unit: 't', deliveryTerms: 'x', ceiling: '100', reserve: null, step: '1',
        startAt: future(), durationMin: 10,
      })).body.id as Id;
      const tok = ((await post(a, `/auctions/${id}/invites`)).body.url as string).split('/invite/')[1]!;
      const seller = request.agent(app);
      const acc = await post(seller, `/invites/${tok}/accept`, { consent: true,
        email: `role_${randomBytes(4).toString('hex')}@example.com`, password,
        profile: { companyName: 'Role Co', gstin: '27AAPFU0939F1ZV', contactName: 'R', contactPhone: '9800000000' },
      });
      const sid = acc.body.id as Id;
      const outsider = await readySeller(await liveAuction({ owner: buyerB }), buyerB);
      const out = await login(outsider.email);
      const body = { product: 'Zinc', qty: 1, unit: 't', deliveryTerms: 'x', ceiling: '100', reserve: null, step: '1', startAt: future(), durationMin: 10 };
      const anon = request.agent(app);
      const bAuctionForTerms = await liveAuction({ owner: buyerB });

      const cases: [Agent, 'post' | 'patch', string, unknown, number][] = [
        [anon, 'post', '/auctions', body, 401],
        [anon, 'post', `/auctions/${id}/publish`, {}, 401],
        [anon, 'post', `/auctions/${id}/cancel`, { reason: REASON }, 401],
        [seller, 'post', '/auctions', body, 403],
        [seller, 'patch', `/auctions/${id}`, body, 403],
        [seller, 'post', `/auctions/${id}/invites`, {}, 403],
        [seller, 'post', `/auctions/${id}/publish`, {}, 403],
        [seller, 'post', `/auctions/${id}/cancel`, { reason: REASON }, 403],
        [seller, 'post', `/auctions/${id}/sellers/${sid}/approve`, {}, 403],
        [b, 'patch', `/auctions/${id}`, body, 403],
        [b, 'post', `/auctions/${id}/invites`, {}, 403],
        [b, 'post', `/auctions/${id}/publish`, {}, 403],
        [b, 'post', `/auctions/${id}/cancel`, { reason: REASON }, 403],
        [b, 'post', `/auctions/${id}/sellers/${sid}/approve`, {}, 403],
        [b, 'post', `/auctions/${id}/sellers/${sid}/reject`, { reason: REASON }, 403],
        [b, 'post', `/auctions/${id}/accept-rules`, { tcVersion: CURRENT_TC_VERSION }, 403],
        [out, 'post', `/auctions/${id}/accept-rules`, { tcVersion: CURRENT_TC_VERSION }, 404],
        [a, 'post', `/auctions/${randomUUID()}/publish`, {}, 404],
        [a, 'post', `/auctions/not-a-uuid/publish`, {}, 404],
      ];
      const failures: string[] = [];
      for (const [agent, method, path, payload, status] of cases) {
        const req = method === 'post' ? agent.post(`/api${path}`) : agent.patch(`/api${path}`);
        const res = await req.set('Origin', ORIGIN).send(payload as object);
        if (res.status !== status) failures.push(`${method} ${path} -> ${res.status}, expected ${status}`);
      }
      expect(failures).toEqual([]);

      // FR-30 terms endpoint: invited seller only; refusals carry no document.
      const terms: [Agent, string, number][] = [
        [seller, id, 200],
        [anon, id, 401],
        [a, id, 403],
        [b, id, 403],
        [out, id, 404],
        [seller, bAuctionForTerms, 404],
        [seller, randomUUID(), 404],
        [seller, 'not-a-uuid', 404],
      ];
      for (const [i, [agent, auction, status]] of terms.entries()) {
        const res = await agent.get(`/api/auctions/${auction}/terms`);
        expect(res.status, `terms case ${i}`).toBe(status);
        if (status !== 200) expect(Object.keys(res.body)).toEqual(['error']);
      }

      // IDOR: buyer B tries to approve A's invitee through B's own auction.
      const bAuction = await liveAuction({ owner: buyerB });
      const idor = await post(b, `/auctions/${bAuction}/sellers/${sid}/approve`);
      expect(idor.status).toBe(404);
      const st = await q<{ buyer_id: Id; status: string }>('SELECT buyer_id, status FROM seller_profiles WHERE seller_id = $1', [sid]);
      expect(st).toEqual([{ buyer_id: buyerA, status: 'pending' }]);
      // Buyer cannot resubmit a seller profile; seller cannot resubmit for a buyer it has no profile with.
      expect((await a.put(`/api/profile/${buyerA}`).set('Origin', ORIGIN).send({})).status).toBe(403);
      expect((await seller.put(`/api/profile/${buyerB}`).set('Origin', ORIGIN)
        .send({ companyName: 'X', gstin: '27AAPFU0939F1ZV', contactName: 'X', contactPhone: '1' })).status).toBe(404);
      // Seller home does not list another buyer's auctions or drafts.
      const home = await seller.get('/api/auctions');
      expect(home.body.auctions).toEqual([]); // draft not shown
    });

    it('CSRF: missing Origin, foreign Origin and non-JSON bodies are rejected on state changes', async () => {
      const a = await login('g1.buyer.a@example.com');
      const body = { product: 'Tin', qty: 1, unit: 't', deliveryTerms: 'x', ceiling: '100', reserve: null, step: '1', startAt: future(), durationMin: 10 };
      expect((await a.post('/api/auctions').send(body)).status).toBe(403);
      expect((await a.post('/api/auctions').set('Origin', 'https://evil.example').send(body)).status).toBe(403);
      expect((await a.post('/api/auctions').set('Origin', ORIGIN).set('Content-Type', 'text/plain').send(JSON.stringify(body))).status).toBe(403);
      expect((await a.post('/api/auctions').set('Origin', `${ORIGIN}.evil.example`).send(body)).status).toBe(403);
      expect((await a.post('/api/auctions').set('Origin', ORIGIN).send(body)).status).toBe(201);
    });
  });

  // ---------------------------------------------------------------- invites
  describe('SEC-008/009 invites', () => {
    const profile = { companyName: 'Inv Co', gstin: '27AAPFU0939F1ZV', contactName: 'I', contactPhone: '9800000000' };

    it('one token accepted concurrently by 5 different new emails: exactly one wins', async () => {
      const a = await login('g1.buyer.a@example.com');
      const id = await liveAuction();
      const tok = ((await post(a, `/auctions/${id}/invites`)).body.url as string).split('/invite/')[1]!;
      const emails = Array.from({ length: 5 }, () => `race_${randomBytes(4).toString('hex')}@example.com`);
      const results = await Promise.all(emails.map((email) =>
        post(request.agent(app), `/invites/${tok}/accept`, { consent: true, email, password, profile })));
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      for (const r of results.filter((x) => x.status !== 200)) expect(r.body).toEqual({ error: 'invalid_invite' });
      const inv = await q<{ n: string }>('SELECT count(*) n FROM invitations WHERE auction_id = $1 AND used_at IS NOT NULL', [id]);
      expect(Number(inv[0]!.n)).toBe(1);
      // Losers' accounts were rolled back with their transaction.
      const extra = await q<{ n: string }>(`SELECT count(*) n FROM users WHERE email = ANY($1::text[])`, [emails]);
      expect(Number(extra[0]!.n)).toBe(1);
    });

    it('used, expired, tampered and cancelled-auction tokens get the same answer; only the hash is stored', async () => {
      const a = await login('g1.buyer.a@example.com');
      const id = await liveAuction();
      const mint = async () => ((await post(a, `/auctions/${id}/invites`)).body.url as string).split('/invite/')[1]!;
      const used = await mint();
      expect((await post(request.agent(app), `/invites/${used}/accept`, { consent: true,
        email: `u_${randomBytes(4).toString('hex')}@example.com`, password, profile,
      })).status).toBe(200);
      const expired = await mint();
      // 72 h TTL check: the stored expiry is 72 h after creation.
      const ttl = await q<{ h: number }>(
        `SELECT extract(epoch FROM expires_at - created_at) / 3600 AS h FROM invitations WHERE token_hash = $1`, [hashInviteToken(expired)],
      );
      expect(Math.round(Number(ttl[0]!.h))).toBe(72);
      await pool.query(`UPDATE invitations SET expires_at = clock_timestamp() - interval '1 s' WHERE token_hash = $1`, [hashInviteToken(expired)]);
      const fresh = await mint();
      const tampered = `${fresh.slice(0, -1)}${fresh.endsWith('A') ? 'B' : 'A'}`;
      const id2 = await liveAuction();
      const onCancelled = ((await post(a, `/auctions/${id2}/invites`)).body.url as string).split('/invite/')[1]!;
      expect((await cancelAuction(deps, { userId: buyerA, ip: '' }, id2, REASON)).ok).toBe(true);

      const answers = new Set<string>();
      for (const t of [used, expired, tampered, onCancelled, 'short']) {
        const g = await request(app).get(`/api/invites/${t}`);
        const p = await post(request.agent(app), `/invites/${t}/accept`, { consent: true,
          email: `x_${randomBytes(4).toString('hex')}@example.com`, password, profile,
        });
        answers.add(`${g.status} ${JSON.stringify(g.body)}`);
        answers.add(`${p.status} ${JSON.stringify(p.body)}`);
      }
      expect([...answers]).toEqual(['404 {"error":"invalid_invite"}']);
      // DB holds the SHA-256 hex digest only, never the raw token.
      const raw = await q<{ n: string }>(`SELECT count(*) n FROM invitations WHERE token_hash = ANY($1::text[])`, [[used, fresh, expired]]);
      expect(Number(raw[0]!.n)).toBe(0);
      expect((await request(app).get(`/api/invites/${fresh}`)).status).toBe(200);
    });

    it('existing seller email needs its password; buyer email refused; wrong password counts toward login limit', async () => {
      const a = await login('g1.buyer.a@example.com');
      const id = await liveAuction();
      const existing = await readySeller(await liveAuction());
      const tok = ((await post(a, `/auctions/${id}/invites`)).body.url as string).split('/invite/')[1]!;
      const wrong = await post(request.agent(app), `/invites/${tok}/accept`, { consent: true, email: existing.email, password: 'x'.repeat(16), profile });
      expect(wrong.status).toBe(401);
      const asBuyer = await post(request.agent(app), `/invites/${tok}/accept`, { consent: true, email: 'g1.buyer.b@example.com', password, profile });
      expect(asBuyer.status).toBe(403); // rev 5 (SEC-086c): only after the correct buyer password
      expect(asBuyer.body).toEqual({ error: 'buyer_cannot_accept' });
      const buyerWrong = await post(request.agent(app), `/invites/${tok}/accept`, { consent: true, email: 'g1.buyer.b@example.com', password: 'x'.repeat(16), profile });
      expect(buyerWrong.body).toEqual(wrong.body);
      const ok = await post(request.agent(app), `/invites/${tok}/accept`, { consent: true, email: existing.email, password, profile });
      expect(ok.status).toBe(200);
      expect(ok.body.id).toBe(existing.userId);
      // The token is consumed: nobody else can join with it.
      expect((await request(app).get(`/api/invites/${tok}`)).status).toBe(404);
    });
  });

  // ---------------------------------------------------------------- DB integrity
  describe('SEC-020/064 insert-only tables as the runtime role', () => {
    it('UPDATE, DELETE and TRUNCATE fail on all four tables', async () => {
      const id = await liveAuction();
      const s = await readySeller(id);
      expect((await bid(s, id, 90_000)).accepted).toBe(true);
      for (const t of ['bids', 'bid_requests', 'awards', 'audit_events']) {
        await expect(pool.query(`UPDATE ${t} SET created_at = created_at`).catch(async (e) => {
          // bids has no created_at column: fall back to a column every table has.
          if ((e as { code?: string }).code === '42703') return pool.query(`UPDATE ${t} SET auction_id = auction_id`);
          throw e;
        })).rejects.toThrow();
        await expect(pool.query(`DELETE FROM ${t}`)).rejects.toThrow();
        await expect(pool.query(`TRUNCATE ${t} CASCADE`)).rejects.toThrow();
      }
    });

    it('the app role cannot disable the trigger (CR-1, T15)', async () => {
      const client = await pool.connect();
      let disabled = false;
      try {
        await client.query('BEGIN');
        await client.query('ALTER TABLE audit_events DISABLE TRIGGER audit_events_insert_only');
        disabled = true;
      } catch {
        disabled = false;
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
      expect(disabled).toBe(false);
    });
  });
});
