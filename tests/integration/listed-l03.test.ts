// L03 (rev 9) against Postgres: Listed publish guards, business name, listings, join requests and
// decisions, reschedule, caps, audit and notifications (ARCH 16.6, 16.7). SECURITY AC 30-34, 37, 41, 42,
// 44 and the API parts of 45. Needs TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { createApp } from '../../src/server/app.ts';
import { hashPassword } from '../../src/server/auth/password.ts';
import type { Config } from '../../src/server/config.ts';
import { createContext } from '../../src/server/context.ts';
import { countEligible } from '../../src/server/api/setup-db.ts';
import { placeBid } from '../../src/server/engine/bid.ts';
import { loadExportRows } from '../../src/server/engine/export.ts';
import { loadResultData } from '../../src/server/engine/result.ts';
import { createLogger } from '../../src/server/logger.ts';
import { CURRENT_TC_VERSION } from '../../src/server/terms.ts';
import type { EngineDeps, Id, UserNotification } from '../../src/shared/types.ts';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.TEST_MIGRATION_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';
const TC = 'tc-v1';
const REASON = 'Not a fit for this lot size';
const PROFILE = { companyName: 'Req Co', gstin: '27BBBBB0000B1Z5', contactName: 'Req Name', contactPhone: '8888888888' };
const LISTING_KEYS = ['auctionId', 'buyerName', 'durationMin', 'myStatus', 'product', 'qty', 'requestsCloseAt', 'startAt', 'unit'];

describe.skipIf(!url || !ownerUrl)('rev 9 APIs (L03)', () => {
  const schema = `l03_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const logger = createLogger({ write: () => {} });
  const pushes: UserNotification[] = [];
  let pool: pg.Pool;
  let deps: EngineDeps;
  let app: ReturnType<typeof createApp>;
  let hash: string;
  let buyer: { id: Id; cookie: string };
  let otherBuyer: { id: Id; cookie: string };

  const login = async (email: string) => {
    const res = await request(app).post('/api/login').set('Origin', ORIGIN).send({ email, password });
    expect(res.status).toBe(200);
    return (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
  };
  const post = (path: string, cookie: string, body: unknown = {}) =>
    request(app).post(`/api${path}`).set('Origin', ORIGIN).set('Cookie', cookie).send(body as object);
  const patch = (path: string, cookie: string, body: unknown) =>
    request(app).patch(`/api${path}`).set('Origin', ORIGIN).set('Cookie', cookie).send(body as object);
  const get = (path: string, cookie?: string) => {
    const r = request(app).get(`/api${path}`);
    return cookie ? r.set('Cookie', cookie) : r;
  };

  const addSeller = async () => {
    const email = `s${randomBytes(5).toString('hex')}@example.com`;
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'seller') RETURNING id`, [email, hash],
    );
    return { id: r.rows[0]!.id, email, cookie: await login(email) };
  };
  const addBuyer = async (name?: string) => {
    const email = `b${randomBytes(5).toString('hex')}@example.com`;
    const id = await seedBuyer(pool, email, password, name);
    return { id, cookie: await login(email) };
  };

  /** Times are offsets in seconds from the DB clock. */
  const addAuction = async (opts: { buyerId?: Id; visibility?: string; state?: string; startIn?: number } = {}) => {
    const startIn = opts.startIn ?? 3600;
    const r = await pool.query<{ id: Id }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, step_paise,
         start_at, duration_min, end_at, state, tc_version, visibility)
       VALUES ($1, 'Steel', 10, 'kg', 'FOB secret terms', 100000, 100, clock_timestamp() + $2 * interval '1 second', 10,
         clock_timestamp() + $2 * interval '1 second' + interval '10 minutes', $3, $4, $5) RETURNING id`,
      [opts.buyerId ?? buyer.id, startIn, opts.state ?? 'scheduled', TC, opts.visibility ?? 'listed'],
    );
    return r.rows[0]!.id;
  };
  const pair = (sellerId: Id, status: string, buyerId = buyer.id) =>
    pool.query(
      `INSERT INTO seller_profiles (seller_id, buyer_id, company_name, gstin, contact_name, contact_phone, status)
       VALUES ($1, $2, 'Pair Co', '27AAAAA0000A1Z5', 'Pair Name', '9999999999', $3)`,
      [sellerId, buyerId, status],
    );
  const inviteLink = (auctionId: Id, sellerId: Id) =>
    pool.query(
      `INSERT INTO invitations (auction_id, seller_id, token_hash, expires_at, used_at)
       VALUES ($1, $2, $3, clock_timestamp() + interval '1 day', clock_timestamp())`,
      [auctionId, sellerId, randomBytes(32).toString('hex')],
    );
  const joinRequest = (auctionId: Id, cookie: string, body: unknown = { profile: PROFILE, consent: true }) =>
    post(`/auctions/${auctionId}/join-requests`, cookie, body);
  const requestIdOf = async (auctionId: Id, sellerId: Id) =>
    (await pool.query<{ id: Id }>('SELECT id FROM join_requests WHERE auction_id = $1 AND seller_id = $2', [auctionId, sellerId])).rows[0]!.id;
  const state = async (id: Id) => (await pool.query<{ state: string }>('SELECT state FROM auctions WHERE id = $1', [id])).rows[0]!.state;
  const audits = async (id: Id, type: string) =>
    (await pool.query<{ data: Record<string, unknown> }>(
      'SELECT data FROM audit_events WHERE auction_id = $1 AND type = $2 ORDER BY id', [id, type],
    )).rows.map((r) => r.data);
  const profiles = async () =>
    (await pool.query('SELECT seller_id, buyer_id, status, company_name, updated_at FROM seller_profiles ORDER BY seller_id, buyer_id')).rows;
  const pushedTo = (userId: Id, auctionId: Id) =>
    pushes.filter((p) => p.userId === userId && p.item.auctionId === auctionId).map((p) => p.item);
  const bid = (sellerId: Id, auctionId: Id, amountPaise: number) =>
    placeBid(deps, { userId: sellerId, ip: '127.0.0.1' }, { auctionId, amountPaise, requestId: randomUUID(), confirmedUnusual: false });

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 20 });
    expect(await provisionSchema(schema)).toContain('006_listed_auctions.sql');
    hash = await hashPassword(password);
    deps = { pool, onCommit: () => {} };
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'), appOrigin: ORIGIN, port: 0, isProduction: false,
    };
    const ctx = createContext(config, pool, logger);
    ctx.subscribeUserEvents((e) => {
      if (e.kind === 'notification') pushes.push(...e.rows);
    });
    app = createApp(ctx);
    buyer = await addBuyer('Listed Buyer Co');
    otherBuyer = await addBuyer('Other Buyer Co');
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  describe('publish and business name (AC 42, SEC-096, SEC-106)', () => {
    const draft = (visibility?: string, startInMin = 60) => ({
      product: 'Steel', qty: 10, unit: 'kg', deliveryTerms: 'FOB', ceiling: '1000', reserve: null, step: '1',
      startAt: new Date(Date.now() + startInMin * 60_000).toISOString(), durationMin: 10,
      ...(visibility ? { visibility } : {}),
    });

    it('create defaults to private; a draft can switch to listed; listed publish needs no invites', async () => {
      const created = await post('/auctions', buyer.cookie, draft());
      expect(created.status).toBe(201);
      const id = created.body.id as Id;
      expect((await pool.query('SELECT visibility FROM auctions WHERE id = $1', [id])).rows[0]).toEqual({ visibility: 'private' });
      expect((await patch(`/auctions/${id}`, buyer.cookie, draft('listed'))).status).toBe(204);
      expect((await patch(`/auctions/${id}`, buyer.cookie, draft())).status).toBe(204); // omitted: kept
      expect((await pool.query('SELECT visibility FROM auctions WHERE id = $1', [id])).rows[0]).toEqual({ visibility: 'listed' });
      expect((await post(`/auctions/${id}/publish`, buyer.cookie)).status).toBe(204);
      expect(await audits(id, 'auction_published')).toEqual([{ invited: 0, visibility: 'listed' }]);
      // Frozen after publish (AC 43, API level).
      expect((await patch(`/auctions/${id}`, buyer.cookie, draft('private'))).status).toBe(409);
      const list = await get('/auctions', buyer.cookie);
      expect(list.body.auctions.find((a: { id: Id }) => a.id === id)).toMatchObject({ visibility: 'listed', openRequestCount: 0 });
    });

    it('private publish is unchanged: still needs 3 invites', async () => {
      const id = (await post('/auctions', buyer.cookie, draft('private'))).body.id as Id;
      const res = await post(`/auctions/${id}/publish`, buyer.cookie);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'conflict', fields: { invites: 'too_few_invites' } });
    });

    it('listed publish: no name -> 409 display_name_required; start within 15 min -> 400 start_too_soon', async () => {
      const nameless = await addBuyer();
      const id = (await post('/auctions', nameless.cookie, draft('listed'))).body.id as Id;
      expect((await post(`/auctions/${id}/publish`, nameless.cookie)).body).toEqual({ error: 'display_name_required' });
      const soon = (await post('/auctions', buyer.cookie, draft('listed', 10))).body.id as Id;
      const res = await post(`/auctions/${soon}/publish`, buyer.cookie);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_input', fields: { startAt: 'start_too_soon' } });
      expect(await state(soon)).toBe('draft');
    });

    it('PATCH /account: normalised, unique by normalised form, validated, audited; /me shows it to buyers', async () => {
      const a = await addBuyer();
      const b = await addBuyer();
      expect((await patch('/account', a.cookie, { displayName: 'Acme  Traders' })).status).toBe(204);
      const taken = await patch('/account', b.cookie, { displayName: ' acme traders' });
      expect(taken.status).toBe(409);
      expect(taken.body).toEqual({ error: 'display_name_taken' });
      for (const bad of ['me@acme.in', 'Acme\u200BCo', 'Acme\u0000', 'x'.repeat(81)]) {
        expect((await patch('/account', b.cookie, { displayName: bad })).status).toBe(400);
      }
      expect((await get('/me', a.cookie)).body).toMatchObject({ role: 'buyer', displayName: 'Acme Traders' });
      const ev = await pool.query<{ data: unknown }>(
        `SELECT data FROM audit_events WHERE type = 'display_name_set' AND actor_user_id = $1`, [a.id],
      );
      expect(ev.rows).toEqual([{ data: { previous: null, displayName: 'Acme Traders' } }]);
      const seller = await addSeller();
      expect((await patch('/account', seller.cookie, { displayName: 'Seller Co' })).status).toBe(403);
      expect((await get('/me', seller.cookie)).body).not.toHaveProperty('displayName');
    });
  });

  describe('listings (AC 30, SEC-095)', () => {
    it('only Listed + Scheduled before the cutoff, allow-listed keys, seller only', async () => {
      const shown = await addAuction();
      const hidden = [
        await addAuction({ visibility: 'private' }),
        await addAuction({ state: 'draft' }),
        await addAuction({ state: 'live', startIn: -60 }),
        await addAuction({ state: 'waiting', startIn: -60 }),
        await addAuction({ state: 'cancelled' }),
        await addAuction({ startIn: 14 * 60 }), // inside the 15-minute cutoff
      ];
      const seller = await addSeller();
      const res = await get('/listings', seller.cookie);
      expect(res.status).toBe(200);
      const ids = (res.body.listings as { auctionId: Id }[]).map((l) => l.auctionId);
      expect(ids).toContain(shown);
      for (const h of hidden) expect(ids).not.toContain(h);
      for (const item of res.body.listings as Record<string, unknown>[]) expect(Object.keys(item).sort()).toEqual(LISTING_KEYS);
      const item = (res.body.listings as Record<string, unknown>[]).find((l) => l.auctionId === shown)!;
      expect(item).toMatchObject({ buyerName: 'Listed Buyer Co', product: 'Steel', myStatus: 'none', durationMin: 10 });
      expect(JSON.stringify(res.body)).not.toMatch(/secret terms|100000|@example\.com/);
      expect((await get('/listings', buyer.cookie)).status).toBe(403);
      expect((await get('/listings')).status).toBe(401);

      expect((await joinRequest(shown, seller.cookie)).status).toBe(201);
      const after = (await get('/listings', seller.cookie)).body.listings as { auctionId: Id; myStatus: string }[];
      expect(after.find((l) => l.auctionId === shown)?.myStatus).toBe('requested');
    });
  });

  describe('join request create (AC 31, 32, SEC-096, SEC-097)', () => {
    it('Private, draft and unknown give the identical 404; closed states give requests_closed', async () => {
      const seller = await addSeller();
      const bodies = [];
      for (const id of [await addAuction({ visibility: 'private' }), await addAuction({ state: 'draft' }), randomUUID()]) {
        const res = await joinRequest(id, seller.cookie);
        expect(res.status).toBe(404);
        bodies.push(JSON.stringify(res.body));
      }
      expect(new Set(bodies).size).toBe(1);
      for (const opts of [{ startIn: 10 * 60 }, { state: 'waiting', startIn: -60 }, { state: 'live', startIn: -60 }]) {
        const res = await joinRequest(await addAuction(opts), seller.cookie);
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ error: 'requests_closed' });
      }
      expect((await joinRequest(await addAuction(), buyer.cookie)).status).toBe(403);
    });

    it('second request (also after rejection) -> already_requested; invited seller -> already_invited', async () => {
      const seller = await addSeller();
      const a = await addAuction();
      expect(await joinRequest(a, seller.cookie)).toMatchObject({ status: 201, body: { status: 'requested' } });
      expect((await joinRequest(a, seller.cookie)).body).toEqual({ error: 'already_requested' });
      const rid = await requestIdOf(a, seller.id);
      expect((await post(`/auctions/${a}/requests/${rid}/reject`, buyer.cookie, { reason: REASON })).status).toBe(204);
      expect((await joinRequest(a, seller.cookie)).body).toEqual({ error: 'already_requested' });
      const invited = await addSeller();
      await inviteLink(a, invited.id);
      expect((await joinRequest(a, invited.cookie)).body).toEqual({ error: 'already_invited' });
    });

    it('new pair needs a profile; consent always; approved pair is copied and seller_profiles never changes', async () => {
      const fresh = await addSeller();
      const a = await addAuction();
      expect((await joinRequest(a, fresh.cookie, { consent: true })).body)
        .toEqual({ error: 'invalid_input', fields: { profile: 'profile_required' } });
      expect((await joinRequest(a, fresh.cookie, { profile: PROFILE })).body)
        .toEqual({ error: 'invalid_input', fields: { consent: 'consent_required' } });

      const verified = await addSeller();
      await pair(verified.id, 'approved');
      const before = await profiles();
      expect((await joinRequest(a, verified.cookie, { consent: true })).status).toBe(201);
      const row = await pool.query('SELECT status, company_name, gstin FROM join_requests WHERE auction_id = $1 AND seller_id = $2', [a, verified.id]);
      expect(row.rows[0]).toEqual({ status: 'requested', company_name: 'Pair Co', gstin: '27AAAAA0000A1Z5' });
      // Still no access until approved (AC 45: a pair-approved seller needs each request approved).
      expect((await get(`/auctions/${a}/snapshot`, verified.cookie)).status).toBe(404);
      const rid = await requestIdOf(a, verified.id);
      expect((await post(`/auctions/${a}/requests/${rid}/approve`, buyer.cookie)).status).toBe(204);
      const b = await addAuction();
      expect((await joinRequest(b, verified.cookie, { consent: true })).status).toBe(201);
      expect((await post(`/auctions/${b}/requests/${await requestIdOf(b, verified.id)}/reject`, buyer.cookie, { reason: REASON })).status).toBe(204);
      expect(await profiles()).toEqual(before);

      // Pre-fill: the newer of the pair profile and the latest request (own data only).
      const c = await addAuction();
      const own = { ...PROFILE, companyName: 'Newest Co' };
      expect((await joinRequest(c, verified.cookie, { profile: own, consent: true })).status).toBe(201);
      expect((await get('/profile/latest', verified.cookie)).body).toEqual({ profile: own });
    });
  });

  describe('access and decisions (AC 33, 34, 44, SEC-098, SEC-099, SEC-107)', () => {
    it('open, rejected and lapsed requests grant nothing; approval grants access, rules still needed to bid', async () => {
      const a = await addAuction({ startIn: 16 * 60 });
      const s = await addSeller();
      const rejected = await addSeller();
      expect((await joinRequest(a, s.cookie)).status).toBe(201);
      expect((await joinRequest(a, rejected.cookie)).status).toBe(201);
      await post(`/auctions/${a}/requests/${await requestIdOf(a, rejected.id)}/reject`, buyer.cookie, { reason: REASON });
      for (const who of [s, rejected]) {
        for (const path of ['snapshot', 'terms', 'result']) expect((await get(`/auctions/${a}/${path}`, who.cookie)).status).toBe(404);
        expect((await post(`/auctions/${a}/accept-rules`, who.cookie, { tcVersion: TC })).status).toBe(404);
      }
      const rid = await requestIdOf(a, s.id);
      expect((await post(`/auctions/${a}/requests/${rid}/approve`, buyer.cookie)).status).toBe(204);
      expect((await get(`/auctions/${a}/snapshot`, s.cookie)).status).toBe(200);
      await pool.query(`UPDATE auctions SET state = 'live' WHERE id = $1`, [a]); // test shortcut to a running auction
      expect(await bid(s.id, a, 99_000)).toMatchObject({ accepted: false, reason: 'rules_not_accepted' });
      expect(await bid(rejected.id, a, 99_000)).toMatchObject({ accepted: false, reason: 'not_invited' });
      // Seller home lists the approved request's auction.
      const home = (await get('/auctions', s.cookie)).body.auctions as { id: Id; approvalStatus: string }[];
      expect(home.find((x) => x.id === a)?.approvalStatus).toBe('approved');
    });

    it('owner list: oldest first, request details, alreadyInvited, pairStatus; no email or seller id', async () => {
      const a = await addAuction();
      const first = await addSeller();
      const second = await addSeller();
      await pair(second.id, 'rejected');
      await joinRequest(a, first.cookie);
      await joinRequest(a, second.cookie);
      await inviteLink(a, second.id); // claimed a link while the request is open (ARCH 16.5)
      const res = await get(`/auctions/${a}/requests`, buyer.cookie);
      expect(res.status).toBe(200);
      expect(res.body.requests).toHaveLength(2);
      expect(res.body.requests[0]).toMatchObject({ status: 'requested', alreadyInvited: false, pairStatus: null, profile: PROFILE, decidedAt: null });
      expect(res.body.requests[1]).toMatchObject({ alreadyInvited: true, pairStatus: 'rejected' });
      expect(JSON.stringify(res.body)).not.toMatch(/@example\.com|sellerId/);
      expect(JSON.stringify(res.body)).not.toContain(first.id);
      // Approve keeps the existing link invitation (ON CONFLICT DO NOTHING).
      const rid = res.body.requests[1].id as Id;
      expect((await post(`/auctions/${a}/requests/${rid}/approve`, buyer.cookie)).status).toBe(204);
      expect((await pool.query('SELECT kind FROM invitations WHERE auction_id = $1 AND seller_id = $2', [a, second.id])).rows)
        .toEqual([{ kind: 'link' }]);
      const list = (await get('/auctions', buyer.cookie)).body.auctions as { id: Id; openRequestCount: number }[];
      expect(list.find((x) => x.id === a)?.openRequestCount).toBe(1);
    });

    it('another buyer gets 403; foreign requestId 404; reason rules; second decision 409; pair untouched', async () => {
      const a = await addAuction();
      const other = await addAuction();
      const s = await addSeller();
      await pair(s.id, 'approved');
      await joinRequest(a, s.cookie);
      await joinRequest(other, s.cookie);
      const rid = await requestIdOf(a, s.id);
      expect((await get(`/auctions/${a}/requests`, otherBuyer.cookie)).status).toBe(403);
      expect((await post(`/auctions/${a}/requests/${rid}/approve`, otherBuyer.cookie)).status).toBe(403);
      expect((await post(`/auctions/${a}/requests/${rid}/reject`, otherBuyer.cookie, { reason: REASON })).status).toBe(403);
      expect((await post(`/auctions/${a}/requests/${await requestIdOf(other, s.id)}/approve`, buyer.cookie)).status).toBe(404);
      expect((await post(`/auctions/${a}/requests/${randomUUID()}/approve`, buyer.cookie)).status).toBe(404);
      expect((await post(`/auctions/${a}/requests/${rid}/reject`, buyer.cookie, {})).status).toBe(400);
      expect((await post(`/auctions/${a}/requests/${rid}/reject`, buyer.cookie, { reason: 'too short' })).status).toBe(400);
      expect((await post(`/auctions/${a}/requests/${rid}/approve`, buyer.cookie, { extra: 1 })).status).toBe(400);
      expect((await get(`/auctions/${a}/requests`, s.cookie)).status).toBe(403);
      expect((await post(`/auctions/${a}/requests/${rid}/reject`, buyer.cookie, { reason: REASON })).status).toBe(204);
      const again = await post(`/auctions/${a}/requests/${rid}/approve`, buyer.cookie);
      expect(again.status).toBe(409);
      expect(again.body).toEqual({ error: 'already_decided' });
      const p = await pool.query('SELECT status FROM seller_profiles WHERE seller_id = $1 AND buyer_id = $2', [s.id, buyer.id]);
      expect(p.rows).toEqual([{ status: 'approved' }]);
    });

    it('decisions close at the start: past start_at while Scheduled -> decision_closed', async () => {
      const a = await addAuction();
      const s = await addSeller();
      await joinRequest(a, s.cookie);
      await pool.query(`UPDATE auctions SET start_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [a]);
      const res = await post(`/auctions/${a}/requests/${await requestIdOf(a, s.id)}/approve`, buyer.cookie);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'decision_closed' });
    });

    it('one audit event and one notification per request, approve and reject; no GSTIN, phone or contact', async () => {
      const a = await addAuction();
      const s1 = await addSeller();
      const s2 = await addSeller();
      await joinRequest(a, s1.cookie);
      await joinRequest(a, s2.cookie);
      const r1 = await requestIdOf(a, s1.id);
      const r2 = await requestIdOf(a, s2.id);
      await post(`/auctions/${a}/requests/${r1}/approve`, buyer.cookie);
      await post(`/auctions/${a}/requests/${r2}/reject`, buyer.cookie, { reason: REASON });
      expect(await audits(a, 'join_requested')).toEqual([
        { requestId: r1, sellerId: s1.id, profileEvent: 'submitted' },
        { requestId: r2, sellerId: s2.id, profileEvent: 'submitted' },
      ]);
      expect(await audits(a, 'join_request_approved')).toEqual([{ requestId: r1, sellerId: s1.id }]);
      expect(await audits(a, 'join_request_rejected')).toEqual([{ requestId: r2, sellerId: s2.id, reason: REASON }]);
      expect(await audits(a, 'seller_approved')).toEqual([]);
      const all = await pool.query<{ data: unknown }>('SELECT data FROM audit_events WHERE auction_id = $1', [a]);
      for (const secret of [PROFILE.gstin, PROFILE.contactPhone, PROFILE.contactName]) {
        expect(JSON.stringify(all.rows)).not.toContain(secret);
      }

      expect(pushedTo(buyer.id, a).map((i) => i.type)).toEqual(['join_request_received', 'join_request_received']);
      expect(pushedTo(s1.id, a).map((i) => [i.type, i.params])).toEqual([['join_request_approved', { product: 'Steel' }]]);
      expect(pushedTo(s2.id, a).map((i) => i.type)).toEqual(['join_request_rejected']);
      const stored = await pool.query('SELECT type FROM notifications WHERE auction_id = $1 ORDER BY created_at', [a]);
      expect(stored.rows).toHaveLength(4);
      expect(JSON.stringify(pushedTo(buyer.id, a))).not.toMatch(/Req Co|Req Name/); // no seller identity (SEC-102)

      const mine = (await get('/join-requests', s2.cookie)).body.requests as Record<string, unknown>[];
      expect(mine).toEqual([expect.objectContaining({
        auctionId: a, buyerName: 'Listed Buyer Co', status: 'not_approved', rejectReason: REASON, auctionStatus: 'open',
      })]);
      expect((await get('/join-requests', buyer.cookie)).status).toBe(403);
    });
  });

  describe('concurrent calls stay within the limits (R9-4, AC 41)', () => {
    it('18 join requests at once: exactly 10 are accepted', async () => {
      const seller = await addSeller();
      const ids: Id[] = [];
      for (let i = 0; i < 18; i++) ids.push(await addAuction({ buyerId: otherBuyer.id }));
      const codes = (await Promise.all(ids.map((id) => joinRequest(id, seller.cookie)))).map((r) => r.status);
      expect(codes.filter((c) => c === 201)).toHaveLength(10);
      expect(codes.filter((c) => c === 429)).toHaveLength(8);
      const stored = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM join_requests WHERE seller_id = $1', [seller.id]);
      expect(stored.rows[0]!.n).toBe(10);
    });

    it('12 business-name changes at once: exactly 5 succeed', async () => {
      const b = await addBuyer();
      const res = await Promise.all(
        Array.from({ length: 12 }, (_, i) => patch('/account', b.cookie, { displayName: `Race ${b.id.slice(0, 8)} ${i}` })),
      );
      expect(res.filter((r) => r.status === 204)).toHaveLength(5);
      expect(res.filter((r) => r.status === 429)).toHaveLength(7);
    });
  });

  describe('request approved after the seller claimed an invite link (R9-6, AC 45)', () => {
    it('the seller can bid and counts in that auction only; the pair stays pending', async () => {
      const a = await addAuction();
      const c = await addAuction();
      const s = await addSeller();
      expect((await joinRequest(a, s.cookie)).status).toBe(201);
      await pair(s.id, 'pending');
      await inviteLink(a, s.id);
      await inviteLink(c, s.id);
      const item = async (id: Id) =>
        ((await get('/auctions', buyer.cookie)).body.auctions as { id: Id; approvedCount: number; pendingCount: number }[])
          .find((x) => x.id === id)!;
      expect(await item(a)).toMatchObject({ approvedCount: 0, pendingCount: 1 });
      expect((await post(`/auctions/${a}/requests/${await requestIdOf(a, s.id)}/approve`, buyer.cookie)).status).toBe(204);

      expect(await item(a)).toMatchObject({ approvedCount: 1, pendingCount: 0 });
      expect(await countEligible(pool, a)).toBe(1);
      expect((await get(`/auctions/${a}/snapshot`, s.cookie)).body).toMatchObject({ view: 'seller', approvalStatus: 'approved' });
      const room = (await get(`/auctions/${a}/snapshot`, buyer.cookie)).body as { sellers: object[] };
      expect(room.sellers).toEqual([expect.objectContaining({ status: 'approved', viaRequest: true })]);
      expect(pushedTo(s.id, a).map((i) => i.type)).toEqual(['join_request_approved']);

      // The other auction of the same buyer is unaffected.
      expect(await item(c)).toMatchObject({ approvedCount: 0, pendingCount: 1 });
      expect((await get(`/auctions/${c}/snapshot`, s.cookie)).body).toMatchObject({ view: 'seller_restricted' });
      const pairRow = await pool.query('SELECT status FROM seller_profiles WHERE seller_id = $1 AND buyer_id = $2', [s.id, buyer.id]);
      expect(pairRow.rows).toEqual([{ status: 'pending' }]);

      // Rules acceptance needs a terms version the server can show.
      await pool.query('UPDATE auctions SET tc_version = $2 WHERE id = ANY($1)', [[a, c], CURRENT_TC_VERSION]);
      expect((await post(`/auctions/${a}/accept-rules`, s.cookie, { tcVersion: CURRENT_TC_VERSION })).status).toBe(204);
      await pool.query(`UPDATE auctions SET state = 'live', start_at = clock_timestamp() - interval '1 second' WHERE id = ANY($1)`, [[a, c]]);
      expect(await bid(s.id, a, 99_000)).toMatchObject({ accepted: true });
      expect(await bid(s.id, c, 99_000)).toMatchObject({ accepted: false, reason: 'not_approved' });
    });
  });

  describe('details shown after approval on a request (R9-10, SEC-098)', () => {
    it('editing the unapproved pair profile changes nothing; an approved pair shows as before', async () => {
      const a = await addAuction();
      const s = await addSeller();
      expect((await joinRequest(a, s.cookie)).status).toBe(201);
      await pair(s.id, 'pending');
      await inviteLink(a, s.id);
      expect((await post(`/auctions/${a}/requests/${await requestIdOf(a, s.id)}/approve`, buyer.cookie)).status).toBe(204);
      const swapped = { companyName: 'Swapped Co', gstin: '27CCCCC0000C1Z5', contactName: 'Swapped', contactPhone: '7777777777' };
      const put = await request(app).put(`/api/profile/${buyer.id}`).set('Origin', ORIGIN).set('Cookie', s.cookie).send(swapped);
      expect(put.status).toBe(204);
      // A real bid fills participants and the audit log, which the result and CSV read.
      await pool.query('UPDATE auctions SET tc_version = $2 WHERE id = $1', [a, CURRENT_TC_VERSION]);
      expect((await post(`/auctions/${a}/accept-rules`, s.cookie, { tcVersion: CURRENT_TC_VERSION })).status).toBe(204);
      await pool.query(`UPDATE auctions SET state = 'live', start_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [a]);
      expect(await bid(s.id, a, 99_000)).toMatchObject({ accepted: true });

      const shown = async () => ({
        room: ((await get(`/auctions/${a}/snapshot`, buyer.cookie)).body as { sellers: object[] }).sellers[0],
        csv: (await loadExportRows(pool, a))[0],
        result: (await loadResultData(pool, a))!.standings[0],
      });
      expect(await shown()).toMatchObject({
        room: { ...PROFILE, viaRequest: true },
        csv: { seller_company: PROFILE.companyName, seller_gstin: PROFILE.gstin },
        result: { companyName: PROFILE.companyName },
      });

      await pool.query(`UPDATE seller_profiles SET status = 'approved' WHERE seller_id = $1 AND buyer_id = $2`, [s.id, buyer.id]);
      expect(await shown()).toMatchObject({
        room: { ...swapped, viaRequest: false },
        csv: { seller_company: swapped.companyName, seller_gstin: swapped.gstin },
        result: { companyName: swapped.companyName },
      });
    });
  });

  describe('CSV export of request participants (R9-2, ARCH 16.4a)', () => {
    it('shows the request details, not the pair profile, for bids and both sides of an override', async () => {
      const a = await addAuction();
      const joined = await addSeller();
      const invited = await addSeller();
      await pair(joined.id, 'approved'); // different details from the request
      await pair(invited.id, 'approved');
      await inviteLink(a, invited.id);
      expect((await joinRequest(a, joined.cookie)).status).toBe(201);
      expect((await post(`/auctions/${a}/requests/${await requestIdOf(a, joined.id)}/approve`, buyer.cookie)).status).toBe(204);
      const event = (type: string, data: object) =>
        pool.query('INSERT INTO audit_events (type, auction_id, data) VALUES ($1, $2, $3)', [type, a, JSON.stringify(data)]);
      await event('bid_accepted', { sellerId: joined.id, amountPaise: 900 });
      await event('award_override', { sellerId: invited.id, originalSellerId: joined.id });
      await event('award_override', { sellerId: joined.id, originalSellerId: invited.id });
      const rows = await loadExportRows(pool, a);
      expect(rows.map((r) => [r.type, r.seller_company, r.seller_gstin, r.previous_company])).toEqual([
        ['bid_accepted', 'Req Co', PROFILE.gstin, null],
        ['award_override', 'Pair Co', '27AAAAA0000A1Z5', 'Req Co'],
        ['award_override', 'Req Co', PROFILE.gstin, 'Pair Co'],
      ]);
    });
  });

  describe('reschedule (AC 37, SEC-100)', () => {
    it('only from waiting, only > 15 min ahead by the DB clock; requests reopen; sellers notified; audited', async () => {
      const a = await addAuction({ state: 'waiting', startIn: -120 });
      const participant = await addSeller();
      const requester = await addSeller();
      await inviteLink(a, participant.id);
      await pool.query(
        `INSERT INTO join_requests (auction_id, seller_id, company_name, gstin, contact_name, contact_phone)
         VALUES ($1, $2, 'Req Co', '27BBBBB0000B1Z5', 'Req Name', '8888888888')`, [a, requester.id],
      );
      const before = (await pool.query('SELECT start_at, duration_min, delivery_terms FROM auctions WHERE id = $1', [a])).rows[0];
      const at = (min: number) => ({ startAt: new Date(Date.now() + min * 60_000).toISOString() });
      for (const body of [at(-10), at(10), at(15)]) {
        const res = await post(`/auctions/${a}/reschedule`, buyer.cookie, body);
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_input', fields: { startAt: 'start_too_soon' } });
      }
      expect((await post(`/auctions/${a}/reschedule`, otherBuyer.cookie, at(30))).status).toBe(403);
      expect((await post(`/auctions/${a}/reschedule`, buyer.cookie, at(30))).status).toBe(204);
      const after = (await pool.query<{ state: string; ok: boolean; duration_min: number; delivery_terms: string; start_at: Date }>(
        `SELECT state, end_at = start_at + interval '10 minutes' AS ok, duration_min, delivery_terms, start_at FROM auctions WHERE id = $1`, [a],
      )).rows[0]!;
      expect(after).toMatchObject({ state: 'scheduled', ok: true, duration_min: before.duration_min, delivery_terms: before.delivery_terms });
      expect(await audits(a, 'auction_rescheduled')).toEqual([
        { previousStartAt: (before.start_at as Date).toISOString(), startAt: after.start_at.toISOString() },
      ]);
      for (const s of [participant, requester]) {
        expect(pushedTo(s.id, a)).toEqual([expect.objectContaining({
          type: 'auction_rescheduled', params: { product: 'Steel', startAt: after.start_at.toISOString() },
        })]);
      }
      expect((await post(`/auctions/${a}/reschedule`, buyer.cookie, at(40))).body).toEqual({ error: 'conflict' });
      const late = await addSeller();
      expect((await joinRequest(a, late.cookie)).status).toBe(201); // requests reopen until the new cutoff
    });

    it('cancel from waiting works with a reason; reschedule vs cancel race ends cancelled, one decision each', async () => {
      const a = await addAuction({ state: 'waiting', startIn: -120 });
      expect((await post(`/auctions/${a}/cancel`, buyer.cookie, { reason: REASON })).status).toBe(200);
      expect(await state(a)).toBe('cancelled');
      for (let run = 0; run < 5; run++) {
        const b = await addAuction({ state: 'waiting', startIn: -120 });
        const [r, c] = await Promise.all([
          post(`/auctions/${b}/reschedule`, buyer.cookie, { startAt: new Date(Date.now() + 30 * 60_000).toISOString() }),
          post(`/auctions/${b}/cancel`, buyer.cookie, { reason: REASON }),
        ]);
        expect(c.status).toBe(200); // cancel is valid from Waiting and from Scheduled
        expect([204, 409]).toContain(r.status);
        expect(await state(b)).toBe('cancelled');
        const cancelled = await audits(b, 'auction_cancelled');
        expect(cancelled).toHaveLength(1);
        expect(cancelled[0]!.previousState).toBe(r.status === 204 ? 'scheduled' : 'waiting');
        expect(await audits(b, 'auction_rescheduled')).toHaveLength(r.status === 204 ? 1 : 0);
      }
    });
  });

  describe('limits (AC 41, SEC-104)', () => {
    it('11th request in an hour -> 429 (409s count, 400s do not); other sellers unaffected', async () => {
      const s = await addSeller();
      const ids: Id[] = [];
      for (let i = 0; i < 11; i++) ids.push(await addAuction());
      expect((await joinRequest(ids[0]!, s.cookie, { consent: true })).status).toBe(400); // not counted
      for (const id of ids.slice(0, 9)) expect((await joinRequest(id, s.cookie)).status).toBe(201);
      expect((await joinRequest(ids[0]!, s.cookie)).status).toBe(409); // counted: 10th
      expect((await joinRequest(ids[10]!, s.cookie)).status).toBe(429);
      expect((await joinRequest(ids[10]!, (await addSeller()).cookie)).status).toBe(201);
    });

    it('201st request on one auction -> 409 requests_full with generic text', async () => {
      const a = await addAuction();
      await pool.query(
        `WITH u AS (
           INSERT INTO users (email, password_hash, role)
           SELECT 'bulk' || g || '-' || $2 || '@example.com', $3, 'seller' FROM generate_series(1, 200) g RETURNING id)
         INSERT INTO join_requests (auction_id, seller_id, company_name, gstin, contact_name, contact_phone)
         SELECT $1, id, 'Bulk Co', '27BBBBB0000B1Z5', 'Bulk', '1' FROM u`,
        [a, randomBytes(4).toString('hex'), hash],
      );
      const res = await joinRequest(a, (await addSeller()).cookie);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'requests_full', message: 'This auction is not accepting more requests.' });
    });

    it('21st open Listed auction for one buyer -> 409 listed_cap; 6th name change in a day -> 429', async () => {
      const b = await addBuyer('Capped Buyer');
      for (let i = 0; i < 20; i++) await addAuction({ buyerId: b.id, state: i % 2 ? 'scheduled' : 'waiting', startIn: i % 2 ? 3600 : -60 });
      const d = await addAuction({ buyerId: b.id, state: 'draft' });
      const res = await post(`/auctions/${d}/publish`, b.cookie);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('listed_cap');
      expect(typeof res.body.message).toBe('string');

      for (let i = 1; i <= 5; i++) expect((await patch('/account', b.cookie, { displayName: `Capped Buyer ${i}` })).status).toBe(204);
      expect((await patch('/account', b.cookie, { displayName: 'Capped Buyer 6' })).status).toBe(429);
      expect((await patch('/account', otherBuyer.cookie, { displayName: 'Other Buyer Two' })).status).toBe(204);
    });
  });
});
