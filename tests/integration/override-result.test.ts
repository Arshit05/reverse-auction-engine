// T11 acceptance against Postgres: override rules 1-7 (PRD 3.4), buyer and seller results (FR-16,
// FR-60, PRD rev 4), seller leak checks (SEC-031) and the CSV export (FR-40, SEC-045).
// Needs TEST_DATABASE_URL (skipped without it).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { createApp } from '../../src/server/app.ts';
import { hashPassword } from '../../src/server/auth/password.ts';
import type { Config } from '../../src/server/config.ts';
import { createContext } from '../../src/server/context.ts';
import { placeBid } from '../../src/server/engine/bid.ts';
import { closeIfDue } from '../../src/server/engine/close.ts';
import { EXPORT_TYPES } from '../../src/server/engine/export.ts';
import { createLogger } from '../../src/server/logger.ts';
import type { BuyerResult, EngineDeps, SellerResult } from '../../src/shared/types.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';
const RESERVE = 87_654;
const REASON = 'Better delivery record SECRETWHY';
const EVIL = '=HYPERLINK("http://x")';
const COMPANIES = ['Alpha Steel', 'Beta Metals', EVIL, 'Delta Pipes'];

describe.skipIf(!url)('override, results and CSV (T11)', () => {
  const schema = `t11_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const logger = createLogger({ write: () => {} });
  let pool: pg.Pool;
  let deps: EngineDeps;
  let app: ReturnType<typeof createApp>;
  let buyer: string;
  const sellers: string[] = []; // S1 L1, S2 L2, S3 above reserve, S4 no bid
  const cookies: Record<string, string> = {};

  const login = async (email: string) => {
    const res = await request(app).post('/api/login').set('Origin', ORIGIN).send({ email, password });
    expect(res.status).toBe(200);
    return (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
  };
  const post = (cookie: string, path: string, body: unknown) =>
    request(app).post(`/api${path}`).set('Origin', ORIGIN).set('Cookie', cookie).send(body as object);
  const get = (cookie: string, path: string) => request(app).get(`/api${path}`).set('Cookie', cookie);

  /** Live auction with all four sellers invited (accepted, rules accepted). */
  const createAuction = async (reserve: number | null = RESERVE) => {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, reserve_paise,
         step_paise, start_at, duration_min, end_at, tc_version, state)
       VALUES ($1, 'Steel', 10, 'kg', 'FOB', 100000, $2, 100, clock_timestamp() - interval '1 min', 60,
         clock_timestamp() + interval '1 hour', 'v0-placeholder', 'live') RETURNING id`,
      [buyer, reserve],
    );
    const id = r.rows[0]!.id;
    for (const s of sellers) {
      await pool.query(
        `INSERT INTO invitations (auction_id, seller_id, token_hash, expires_at, used_at, rules_accepted_at, tc_version_accepted)
         VALUES ($1, $2, $3, clock_timestamp() + interval '1 day', clock_timestamp(), clock_timestamp(), 'v0-placeholder')`,
        [id, s, createHash('sha256').update(randomUUID()).digest('hex')],
      );
    }
    return id;
  };
  const bid = async (auctionId: string, seller: string, amountPaise: number) => {
    const outcome = await placeBid(deps, { userId: seller, ip: '127.0.0.1' }, {
      auctionId, amountPaise, requestId: randomUUID(), confirmedUnusual: false,
    });
    expect(outcome.accepted).toBe(true);
  };
  const close = async (id: string) => {
    await pool.query(
      `UPDATE auctions SET start_at = clock_timestamp() - interval '10 min',
         end_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [id],
    );
    await closeIfDue(deps, id);
  };
  /** Awarded auction: S3 90000 (above reserve), S2 85000, S1 80000 (L1). S4 never bids. */
  const awardedAuction = async () => {
    const id = await createAuction();
    await bid(id, sellers[2]!, 90_000);
    await bid(id, sellers[1]!, 85_000);
    await bid(id, sellers[0]!, 80_000);
    await close(id);
    return id;
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 20 });
    await provisionSchema(schema);
    buyer = await seedBuyer(pool, 'buyer@example.com', password);
    await seedBuyer(pool, 'other.buyer@example.com', password);
    for (const [n, company] of COMPANIES.entries()) {
      const r = await pool.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'seller') RETURNING id`,
        [`seller${n + 1}@example.com`, await hashPassword(password)],
      );
      const id = r.rows[0]!.id;
      sellers.push(id);
      await pool.query(
        `INSERT INTO seller_profiles (seller_id, buyer_id, company_name, gstin, contact_name, contact_phone, status)
         VALUES ($1, $2, $3, $4, 'Contact', '+919800000000', 'approved')`,
        [id, buyer, company, `27AAAAA000${n}A1Z5`],
      );
    }
    deps = { pool, onCommit: () => {} };
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'),
      appOrigin: ORIGIN, port: 0, isProduction: false,
    };
    app = createApp(createContext(config, pool, logger));
    cookies.buyer = await login('buyer@example.com');
    cookies.other = await login('other.buyer@example.com');
    for (const n of [1, 2, 3, 4]) cookies[`s${n}`] = await login(`seller${n}@example.com`);
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  /** No other seller identity, company, price, reserve, override reason or real state name. */
  const assertNoLeak = (body: unknown, self: number) => {
    const json = JSON.stringify(body);
    sellers.forEach((id, i) => {
      if (i !== self) expect(json).not.toContain(id);
    });
    for (const c of ['Alpha', 'Beta', 'HYPERLINK', 'Delta']) expect(json).not.toContain(c);
    for (const p of ['80000', '85000', '90000', String(RESERVE)]) expect(json).not.toContain(p);
    expect(json.toLowerCase()).not.toContain('reserve');
    expect(json).not.toContain('no_bids');
    expect(json).not.toContain('SECRETWHY');
    expect(json).not.toContain(buyer);
  };

  describe('override (PRD 3.4 rules 1-7)', () => {
    let id: string;
    beforeAll(async () => {
      id = await awardedAuction();
    });

    it('auto award: buyer sees winner, savings and only eligible candidates', async () => {
      const res = await get(cookies.buyer!, `/auctions/${id}/result`);
      expect(res.status).toBe(200);
      const body = res.body as BuyerResult;
      expect(body.award).toMatchObject({ sellerId: sellers[0], amountPaise: 80_000, kind: 'auto' });
      expect(body.savingsPaise).toBe(20_000);
      expect(body.overrideDeadline).not.toBeNull();
      expect(body.candidates.map((c) => c.sellerId)).toEqual([sellers[1]]);
    });

    it('sellers during the window: winner is conditional, others see own rank', async () => {
      const s1 = (await get(cookies.s1!, `/auctions/${id}/result`)).body as SellerResult;
      expect(s1).toMatchObject({ outcome: 'won', rank: 1, bidPlaced: true, wonBySelection: false });
      expect(s1.changeableUntil).not.toBeNull();
      const s4 = (await get(cookies.s4!, `/auctions/${id}/result`)).body as SellerResult;
      expect(s4).toMatchObject({ outcome: 'not_won', rank: null, bidPlaced: false, changeableUntil: null });
    });

    it('rejects bad input, wrong actors and ineligible targets', async () => {
      const reasonless = await post(cookies.buyer!, `/auctions/${id}/override`, { sellerId: sellers[1] });
      expect(reasonless.status).toBe(400);
      const short = await post(cookies.buyer!, `/auctions/${id}/override`, { sellerId: sellers[1], reason: '  too short ' });
      expect(short.status).toBe(400);
      expect((await post(cookies.other!, `/auctions/${id}/override`, { sellerId: sellers[1], reason: REASON })).status).toBe(403);
      expect((await post(cookies.s2!, `/auctions/${id}/override`, { sellerId: sellers[1], reason: REASON })).status).toBe(403);
      const cases: [string, string][] = [
        [sellers[0]!, 'same_winner'], [sellers[2]!, 'above_reserve'], [sellers[3]!, 'no_bid'], [randomUUID(), 'not_approved'],
      ];
      for (const [sellerId, code] of cases) {
        const res = await post(cookies.buyer!, `/auctions/${id}/override`, { sellerId, reason: REASON });
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ error: 'conflict', fields: { sellerId: code } });
      }
      const awards = await pool.query('SELECT 1 FROM awards WHERE auction_id = $1', [id]);
      expect(awards.rowCount).toBe(1);
    });

    it('two concurrent overrides: exactly one wins (once only, SEC-041)', async () => {
      const body = { sellerId: sellers[1], reason: REASON };
      const results = await Promise.all([1, 2].map(() => post(cookies.buyer!, `/auctions/${id}/override`, body)));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 409]);
      const loser = results.find((r) => r.status === 409)!;
      expect(loser.body).toEqual({ error: 'conflict', fields: { form: 'already_overridden' } });
      const winner = results.find((r) => r.status === 200)!.body as BuyerResult;
      expect(winner.award).toMatchObject({ sellerId: sellers[1], amountPaise: 85_000, kind: 'override', reason: REASON });
      expect(winner.originalAward).toMatchObject({ sellerId: sellers[0], amountPaise: 80_000, kind: 'auto' });
      expect(winner.candidates).toEqual([]);
    });

    it('original award intact; override row and one audit event with both sellers and prices', async () => {
      const awards = await pool.query<{ id: string; kind: string; seller_id: string; amount_paise: string; reason: string | null; prev_award_id: string | null }>(
        'SELECT id, kind, seller_id, amount_paise, reason, prev_award_id FROM awards WHERE auction_id = $1 ORDER BY kind',
        [id],
      );
      const [auto, ovr] = awards.rows;
      expect(auto).toMatchObject({ kind: 'auto', seller_id: sellers[0], amount_paise: '80000', reason: null });
      expect(ovr).toMatchObject({ kind: 'override', seller_id: sellers[1], amount_paise: '85000', reason: REASON, prev_award_id: auto!.id });
      const a = await pool.query('SELECT state, overridden, current_award_id FROM auctions WHERE id = $1', [id]);
      expect(a.rows[0]).toEqual({ state: 'awarded', overridden: true, current_award_id: ovr!.id });
      const audit = await pool.query<{ actor_user_id: string; data: Record<string, unknown> }>(
        `SELECT actor_user_id, data FROM audit_events WHERE auction_id = $1 AND type = 'award_override'`, [id],
      );
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0]!.actor_user_id).toBe(buyer);
      expect(audit.rows[0]!.data).toMatchObject({
        originalSellerId: sellers[0], originalAmountPaise: 80_000, sellerId: sellers[1], amountPaise: 85_000,
        reason: REASON, tcVersion: 'v0-placeholder', prevAwardId: auto!.id, awardId: ovr!.id,
      });
    });

    it('sellers after override match the 3.4 table and leak nothing', async () => {
      const r = await Promise.all([1, 2, 3, 4].map((n) => get(cookies[`s${n}`]!, `/auctions/${id}/result`)));
      for (const res of r) expect(res.status).toBe(200);
      const [s1, s2, s3, s4] = r.map((res) => res.body as SellerResult);
      expect(s1).toMatchObject({ outcome: 'not_won', rank: 1, wonBySelection: false, changeableUntil: null });
      expect(s1!.changedAt).not.toBeNull();
      expect(s2).toMatchObject({ outcome: 'won', rank: 2, wonBySelection: true, changedAt: null });
      expect(s3).toMatchObject({ outcome: 'not_won', rank: 3, changedAt: null });
      expect(s4).toMatchObject({ outcome: 'not_won', rank: null, bidPlaced: false });
      r.forEach((res, i) => assertNoLeak(res.body, i));
    });

    it('CSV: buyer only, rows match the audit log, formula cells neutralised', async () => {
      const res = await get(cookies.buyer!, `/auctions/${id}/export.csv`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/^text\/csv/);
      expect(res.headers['content-disposition']).toMatch(/^attachment;/);
      expect(res.text.charCodeAt(0)).toBe(0xfeff);
      const lines = res.text.slice(1).split('\r\n').filter((l) => l.length > 0);
      const audit = await pool.query<{ id: string; type: string }>(
        'SELECT id, type FROM audit_events WHERE auction_id = $1 AND type = ANY($2::text[]) ORDER BY id',
        [id, [...EXPORT_TYPES]],
      );
      expect(lines).toHaveLength(audit.rows.length + 1);
      audit.rows.forEach((row, i) => {
        const cells = lines[i + 1]!.split('","');
        expect([cells[0], cells[2]]).toEqual([`"${row.id}`, row.type]);
      });
      expect(audit.rows.map((r) => r.type)).toEqual([
        'bid_accepted', 'bid_accepted', 'bid_accepted', 'auction_closed', 'award_auto', 'award_override',
      ]);
      expect(res.text).toContain(`"'=HYPERLINK(""http://x"")"`);
      expect(res.text).not.toMatch(/(^|,)"=/m);
      const override = lines.at(-1)!;
      expect(override).toContain('"Beta Metals"');
      expect(override).toContain('"850.00","Alpha Steel","800.00"');
      expect(override).toContain(REASON);

      expect((await get(cookies.other!, `/auctions/${id}/export.csv`)).status).toBe(403);
      expect((await get(cookies.s1!, `/auctions/${id}/export.csv`)).status).toBe(403);
    });
  });

  it('window closed: override rejected after the deadline (rule 1)', async () => {
    const id = await awardedAuction();
    await pool.query(`UPDATE auctions SET override_deadline = clock_timestamp() - interval '1 ms' WHERE id = $1`, [id]);
    const res = await post(cookies.buyer!, `/auctions/${id}/override`, { sellerId: sellers[1], reason: REASON });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'conflict', fields: { form: 'window_closed' } });
    const s1 = (await get(cookies.s1!, `/auctions/${id}/result`)).body as SellerResult;
    expect(s1).toMatchObject({ outcome: 'won', rank: 1, changeableUntil: null });
  });

  it('Reserve Price Not Met: no override; sellers see "Closed, no winner" identical to No Bids (rev 4)', async () => {
    const missed = await createAuction();
    await bid(missed, sellers[2]!, 90_000);
    await close(missed);
    const none = await createAuction();
    await close(none);

    const res = await post(cookies.buyer!, `/auctions/${missed}/override`, { sellerId: sellers[2], reason: REASON });
    expect(res.body).toEqual({ error: 'conflict', fields: { form: 'not_awarded' } });
    expect(((await get(cookies.buyer!, `/auctions/${missed}/result`)).body as BuyerResult).auction.state).toBe('reserve_not_met');
    expect(((await get(cookies.buyer!, `/auctions/${none}/result`)).body as BuyerResult).auction.state).toBe('no_bids');

    for (const n of [1, 2, 3, 4]) {
      const a = await get(cookies[`s${n}`]!, `/auctions/${missed}/result`);
      const b = await get(cookies[`s${n}`]!, `/auctions/${none}/result`);
      expect(a.status).toBe(200);
      expect(a.body).toMatchObject({ outcome: 'no_winner', rank: null, auction: { state: 'closed_no_winner' } });
      const strip = (body: SellerResult) => ({ ...body, auction: { ...body.auction, id: '', startAt: '', endAt: '' }, bidPlaced: null });
      expect(strip(a.body as SellerResult)).toEqual(strip(b.body as SellerResult));
      assertNoLeak(a.body, n - 1);
      assertNoLeak(b.body, n - 1);
    }
  });

  it('no result while live; cancelled shows the reason; uninvited seller gets 404', async () => {
    const live = await createAuction();
    expect((await get(cookies.buyer!, `/auctions/${live}/result`)).status).toBe(409);
    expect((await get(cookies.s1!, `/auctions/${live}/result`)).status).toBe(409);
    expect((await get(cookies.other!, `/auctions/${live}/result`)).status).toBe(403);

    const cancel = await post(cookies.buyer!, `/auctions/${live}/cancel`, { reason: 'Specification changed' });
    expect(cancel.status).toBe(200);
    const s1 = await get(cookies.s1!, `/auctions/${live}/result`);
    expect(s1.body).toMatchObject({ outcome: 'cancelled', rank: null, cancelReason: 'Specification changed' });

    await pool.query('DELETE FROM invitations WHERE auction_id = $1 AND seller_id = $2', [live, sellers[3]]);
    expect((await get(cookies.s4!, `/auctions/${live}/result`)).status).toBe(404);
  });
});
