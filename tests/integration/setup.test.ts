// T05 acceptance against Postgres: auctions, invites, supplier verification, rules + T&C.
// Needs TEST_DATABASE_URL (skipped without it); uses a throwaway schema.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { hashInviteToken } from '../../src/server/api/routes/invites.ts';
import { createApp } from '../../src/server/app.ts';
import type { Config } from '../../src/server/config.ts';
import { createContext } from '../../src/server/context.ts';
import { createLogger } from '../../src/server/logger.ts';
import { CURRENT_TC_VERSION, termsDocument, termsHash } from '../../src/server/terms.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';

describe.skipIf(!url)('auction setup, invites and verification (T05)', () => {
  const schema = `t05_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const sellerPassword = randomBytes(18).toString('base64url');
  const committed: string[] = [];
  const logLines: string[] = [];
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let buyerA: ReturnType<typeof request.agent>;
  let buyerB: ReturnType<typeof request.agent>;
  let buyerAId: string;

  const future = (hours = 24) => new Date(Date.now() + hours * 3600_000).toISOString();
  const auctionBody = (over: Record<string, unknown> = {}) => ({
    product: 'Steel rods', qty: 100, unit: 'kg', deliveryTerms: 'Delivered Pune', ceiling: '1000.50',
    reserve: '900', step: '5', startAt: future(), durationMin: 30, ...over,
  });
  const profile = (over: Record<string, unknown> = {}) => ({
    companyName: 'Acme Pvt Ltd', gstin: '27aapfu0939f1zv', contactName: 'Asha', contactPhone: '+919800000000', ...over,
  });
  const post = (agent: ReturnType<typeof request.agent>, path: string, body: unknown = {}) =>
    agent.post(`/api${path}`).set('Origin', ORIGIN).send(body as object);
  const login = async (email: string, pw: string) => {
    const agent = request.agent(app);
    expect((await post(agent, '/login', { email, password: pw })).status).toBe(200);
    return agent;
  };
  const createAuction = async (agent = buyerA) => {
    const res = await post(agent, '/auctions', auctionBody());
    expect(res.status).toBe(201);
    return res.body.id as string;
  };
  const newInvite = async (auctionId: string, agent = buyerA) => {
    const res = await post(agent, `/auctions/${auctionId}/invites`);
    expect(res.status).toBe(201);
    return (res.body.url as string).split('/invite/')[1]!;
  };
  const accept = (token: string, email: string, pw = sellerPassword, prof = profile()) => {
    const agent = request.agent(app);
    const res = post(agent, `/invites/${token}/accept`, { consent: true, email, password: pw, profile: prof });
    return { agent, res };
  };
  const audits = async (type: string, auctionId?: string) =>
    (await pool.query<{ data: Record<string, unknown>; ip: string | null; actor_user_id: string | null }>(
      `SELECT data, ip, actor_user_id FROM audit_events WHERE type = $1 AND ($2::uuid IS NULL OR auction_id = $2)`,
      [type, auctionId ?? null],
    )).rows;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await provisionSchema(schema);
    buyerAId = await seedBuyer(pool, 'buyer.a@example.com', password);
    await seedBuyer(pool, 'buyer.b@example.com', password);
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'), appOrigin: ORIGIN, port: 0,
      isProduction: false,
    };
    const ctx = createContext(config, pool, createLogger({ write: (line: string) => void logLines.push(line) }));
    ctx.subscribe((id) => void committed.push(id));
    app = createApp(ctx);
    buyerA = await login('buyer.a@example.com', password);
    buyerB = await login('buyer.b@example.com', password);
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  it('creates a draft with field errors and DB-clock start check (FR-02)', async () => {
    const bad = await post(buyerA, '/auctions', auctionBody({ ceiling: '10.123', reserve: '2000', qty: 0 }));
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('invalid_input');
    expect(bad.body.fields).toMatchObject({ ceiling: 'invalid_amount', qty: 'too_small' });
    const past = await post(buyerA, '/auctions', auctionBody({ startAt: future(-1) }));
    expect(past.body).toEqual({ error: 'invalid_input', fields: { startAt: 'start_in_past' } });
    const reserve = await post(buyerA, '/auctions', auctionBody({ reserve: '2000' }));
    expect(reserve.body.fields).toEqual({ reserve: 'reserve_above_ceiling' });

    const id = await createAuction();
    const row = (await pool.query(
      `SELECT state, ceiling_paise::text, reserve_paise::text, tc_version, end_at - start_at AS d FROM auctions WHERE id = $1`,
      [id],
    )).rows[0];
    expect(row).toMatchObject({ state: 'draft', ceiling_paise: '100050', reserve_paise: '90000', tc_version: CURRENT_TC_VERSION });
    expect(row.d.minutes).toBe(30);
  });

  it('edits only own drafts and publishes only with >= 3 invited (FR-05)', async () => {
    const id = await createAuction();
    const edited = await buyerA.patch(`/api/auctions/${id}`).set('Origin', ORIGIN).send(auctionBody({ product: 'Copper' }));
    expect(edited.status).toBe(204);
    expect((await buyerB.patch(`/api/auctions/${id}`).set('Origin', ORIGIN).send(auctionBody())).status).toBe(403);
    expect((await post(buyerB, `/auctions/${id}/invites`)).status).toBe(403);

    await newInvite(id);
    await newInvite(id);
    const few = await post(buyerA, `/auctions/${id}/publish`);
    expect(few.status).toBe(409);
    expect(few.body).toEqual({ error: 'conflict', fields: { invites: 'too_few_invites' } });
    await newInvite(id);
    committed.length = 0;
    expect((await post(buyerA, `/auctions/${id}/publish`)).status).toBe(204);
    expect(committed).toEqual([id]);
    expect((await pool.query('SELECT state FROM auctions WHERE id = $1', [id])).rows[0].state).toBe('scheduled');
    expect(await audits('auction_published', id)).toHaveLength(1);
    expect((await post(buyerA, `/auctions/${id}/publish`)).status).toBe(409);
    const late = await buyerA.patch(`/api/auctions/${id}`).set('Origin', ORIGIN).send(auctionBody());
    expect(late.status).toBe(409);

    const list = await buyerA.get('/api/auctions');
    expect(list.body.view).toBe('buyer');
    const item = list.body.auctions.find((a: { id: string }) => a.id === id);
    expect(item).toMatchObject({ product: 'Copper', state: 'scheduled', invitedCount: 3, approvedCount: 0 });
  });

  it('changes only the start of a draft; end follows duration; non-draft and past refused', async () => {
    const id = await createAuction();
    const patch = (agent: typeof buyerA, body: object) =>
      agent.patch(`/api/auctions/${id}`).set('Origin', ORIGIN).send(body);
    const startAt = future(48);
    expect((await patch(buyerA, { startAt })).status).toBe(204);
    const row = (await pool.query(
      `SELECT start_at, end_at - start_at AS d, product FROM auctions WHERE id = $1`, [id],
    )).rows[0];
    expect(row.start_at.toISOString()).toBe(startAt);
    expect(row.d.minutes).toBe(30);
    expect(row.product).toBe('Steel rods');
    const past = await patch(buyerA, { startAt: future(-1) });
    expect(past.status).toBe(400);
    expect(past.body).toEqual({ error: 'invalid_input', fields: { startAt: 'start_in_past' } });
    expect((await patch(buyerA, { startAt, product: 'x' })).status).toBe(400);
    expect((await patch(buyerB, { startAt })).status).toBe(403);
    await newInvite(id);
    await newInvite(id);
    await newInvite(id);
    expect((await post(buyerA, `/auctions/${id}/publish`)).status).toBe(204);
    expect((await patch(buyerA, { startAt: future(72) })).status).toBe(409);
  });

  it('invite tokens: hash only, single use, 72 h, generic errors (SEC-008)', async () => {
    const id = await createAuction();
    const res = await post(buyerA, `/auctions/${id}/invites`);
    const token = (res.body.url as string).split('/invite/')[1]!;
    expect(res.body.url).toBe(`${ORIGIN}/invite/${token}`);
    const inv = (await pool.query(
      `SELECT token_hash, round(extract(epoch FROM expires_at - created_at))::int AS ttl FROM invitations WHERE auction_id = $1`, [id],
    )).rows[0];
    expect(inv.token_hash).toBe(hashInviteToken(token));
    expect(inv.ttl).toBe(72 * 3600);
    const dump = await pool.query(`SELECT row_to_json(t)::text AS j FROM invitations t`);
    expect(JSON.stringify(dump.rows)).not.toContain(token);
    expect(JSON.stringify((await pool.query('SELECT data FROM audit_events')).rows)).not.toContain(token);
    expect(await audits('invite_created', id)).toHaveLength(1);

    const info = await request(app).get(`/api/invites/${token}`);
    expect(info.status).toBe(200);
    // Unauthenticated: exact allow-list. No ceiling, reserve, step, sellers or emails (SEC-030).
    expect(Object.keys(info.body).sort()).toEqual(['buyerName', 'buyerSelfRegistered', 'expiresAt', 'product', 'qty', 'startAt', 'unit']);
    expect(info.body).toMatchObject({ product: 'Steel rods', qty: 100, unit: 'kg' });
    // Timestamps (startAt, expiresAt) can contain any digits, e.g. "...30.900Z": scan only the non-timestamp fields.
    const { startAt, expiresAt, ...nonTime } = info.body as Record<string, unknown>;
    expect(typeof startAt).toBe('string');
    expect(typeof expiresAt).toBe('string');
    const text = JSON.stringify(nonTime);
    for (const secret of ['1000.50', '100050', '900', '90000', 'ceiling', 'reserve', 'step', 'email', '@example.com', 'Delivered Pune']) {
      expect(text).not.toContain(secret);
    }

    const bad = await accept(token, 'gst.bad@example.com', sellerPassword, profile({ gstin: '27AAPFU0939F1Z' })).res;
    expect(bad.status).toBe(400);
    expect(bad.body.fields).toEqual({ 'profile.gstin': 'invalid_gstin' });
    const weak = await accept(token, 'weak@example.com', 'password1234').res;
    expect(weak.body).toEqual({ error: 'invalid_input', fields: { password: 'too_common' } });

    const first = accept(token, 'new.seller@example.com');
    const ok = await first.res;
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ email: 'new.seller@example.com', role: 'seller' });
    expect((await first.agent.get('/api/me')).body.role).toBe('seller'); // session started
    expect(await audits('invite_accepted', id)).toHaveLength(1);
    expect(await audits('profile_submitted', id)).toHaveLength(1);
    const prof = (await pool.query(`SELECT status, gstin FROM seller_profiles WHERE buyer_id = $1`, [buyerAId])).rows;
    expect(prof).toEqual([{ status: 'pending', gstin: '27AAPFU0939F1ZV' }]);

    const unknown = await request(app).get(`/api/invites/${'A'.repeat(43)}`);
    const reused = await request(app).get(`/api/invites/${token}`);
    const reusedAccept = await accept(token, 'other.seller@example.com').res;
    const tampered = await request(app).get(`/api/invites/${token.slice(0, -1)}x`);
    for (const r of [unknown, reused, reusedAccept, tampered]) {
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ error: 'invalid_invite' });
    }

    const token2 = await newInvite(id);
    await pool.query(`UPDATE invitations SET expires_at = clock_timestamp() - interval '1 second' WHERE token_hash = $1`, [
      hashInviteToken(token2),
    ]);
    expect((await request(app).get(`/api/invites/${token2}`)).body).toEqual({ error: 'invalid_invite' });
    expect((await accept(token2, 'late@example.com').res).body).toEqual({ error: 'invalid_invite' });
    expect(logLines.join('')).not.toContain(token);
  });

  it('existing seller must give their password; buyer emails are refused (SEC-009, SEC-086)', async () => {
    const id = await createAuction();
    const t1 = await newInvite(id);
    expect((await accept(t1, 'twice@example.com').res).status).toBe(200);
    const id2 = await createAuction();
    const t2 = await newInvite(id2);
    const wrong = await accept(t2, 'twice@example.com', 'not-the-password-1').res;
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ error: 'invalid_credentials' });
    // Buyer email: generic error on a wrong password, buyer-specific 403 only after the correct one (SEC-086c).
    const buyerWrong = await accept(t2, 'buyer.b@example.com', 'not-the-password-1').res;
    expect(buyerWrong.body).toEqual({ error: 'invalid_credentials' });
    const buyer = await accept(t2, 'buyer.b@example.com', password).res;
    expect(buyer.status).toBe(403);
    expect(buyer.body).toEqual({ error: 'buyer_cannot_accept' });
    expect((await request(app).get(`/api/invites/${t2}`)).status).toBe(200); // still unused
    expect((await accept(t2, 'twice@example.com').res).status).toBe(200);
    // Same seller cannot join the same auction twice through another link.
    const t3 = await newInvite(id2);
    expect((await accept(t3, 'twice@example.com').res).status).toBe(409);
    const users = await pool.query(`SELECT count(*)::int AS n FROM users WHERE email = 'twice@example.com'`);
    expect(users.rows[0].n).toBe(1);
  });

  it('approval: per buyer, own invitees only, locked once approved, reject needs reason (FR-62)', async () => {
    const id = await createAuction();
    const t1 = await newInvite(id);
    const s1 = accept(t1, 'verify.one@example.com');
    const sellerId = (await s1.res).body.id as string;
    const seller = s1.agent;

    expect((await post(buyerB, `/auctions/${id}/sellers/${sellerId}/approve`)).status).toBe(403);
    const otherAuction = await createAuction(buyerB);
    expect((await post(buyerB, `/auctions/${otherAuction}/sellers/${sellerId}/approve`)).status).toBe(404);

    expect((await post(buyerA, `/auctions/${id}/sellers/${sellerId}/reject`, { reason: 'short' })).status).toBe(400);
    committed.length = 0;
    expect((await post(buyerA, `/auctions/${id}/sellers/${sellerId}/reject`, { reason: 'GSTIN does not match' })).status).toBe(204);
    expect(committed).toContain(id);
    const rejected = await audits('seller_rejected', id);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.data.reason).toBe('GSTIN does not match');

    const resubmit = await seller.put(`/api/profile/${buyerAId}`).set('Origin', ORIGIN).send(profile({ companyName: 'Acme Two' }));
    expect(resubmit.status).toBe(204);
    expect(await audits('profile_resubmitted')).not.toHaveLength(0);
    const badGst = await seller.put(`/api/profile/${buyerAId}`).set('Origin', ORIGIN).send(profile({ gstin: 'X' }));
    expect(badGst.body.fields).toEqual({ gstin: 'invalid_gstin' });
    expect((await seller.put(`/api/profile/${randomUuid()}`).set('Origin', ORIGIN).send(profile())).status).toBe(404);

    expect((await post(buyerA, `/auctions/${id}/sellers/${sellerId}/approve`)).status).toBe(204);
    expect(await audits('seller_approved', id)).toHaveLength(1);
    expect((await post(buyerA, `/auctions/${id}/sellers/${sellerId}/approve`)).status).toBe(409);
    expect((await post(buyerA, `/auctions/${id}/sellers/${sellerId}/reject`, { reason: 'changed my mind ok' })).status).toBe(409);
    expect((await seller.put(`/api/profile/${buyerAId}`).set('Origin', ORIGIN).send(profile())).status).toBe(409);

    // Approval carries over to this buyer's later auctions; details stay as approved.
    const id2 = await createAuction();
    const t2 = await newInvite(id2);
    expect((await accept(t2, 'verify.one@example.com', sellerPassword, profile({ companyName: 'Changed' })).res).status).toBe(200);
    const row = (await pool.query(`SELECT status, company_name FROM seller_profiles WHERE seller_id = $1`, [sellerId])).rows;
    expect(row).toEqual([{ status: 'approved', company_name: 'Acme Two' }]);
  });

  it('seller home lists only published invited auctions; non-invited gets 404 (FR-19, FR-61)', async () => {
    const draft = await createAuction();
    const live = await createAuction();
    const notMine = await createAuction();
    const s = accept(await newInvite(draft), 'home@example.com');
    const sellerId = (await s.res).body.id as string;
    expect((await accept(await newInvite(live), 'home@example.com').res).status).toBe(200);
    await newInvite(live);
    await newInvite(live);
    await newInvite(notMine);
    await newInvite(notMine);
    await newInvite(notMine);
    expect((await post(buyerA, `/auctions/${live}/publish`)).status).toBe(204);
    expect((await post(buyerA, `/auctions/${notMine}/publish`)).status).toBe(204);

    const home = await s.agent.get('/api/auctions');
    expect(home.body.view).toBe('seller');
    expect(home.body.auctions.map((a: { id: string }) => a.id)).toEqual([live]);
    expect(Object.keys(home.body.auctions[0]).sort()).toEqual([
      'approvalStatus', 'buyerId', 'deliveryTerms', 'endAt', 'id', 'product', 'qty', 'startAt', 'state', 'unit',
    ]);
    expect(home.body.auctions[0].approvalStatus).toBe('pending');

    const rules = { tcVersion: CURRENT_TC_VERSION };
    expect((await post(s.agent, `/auctions/${notMine}/accept-rules`, rules)).status).toBe(404);
    expect((await post(s.agent, '/auctions', auctionBody())).status).toBe(403);
    expect((await post(s.agent, `/auctions/${live}/sellers/${sellerId}/approve`)).status).toBe(403);
  });

  it('rules + T&C acceptance stores version, time, user and IP once (FR-25, FR-30)', async () => {
    const id = await createAuction();
    const s = accept(await newInvite(id), 'rules@example.com');
    const sellerId = (await s.res).body.id as string;
    const wrong = await post(s.agent, `/auctions/${id}/accept-rules`, { tcVersion: 'v9' });
    expect(wrong.body).toEqual({ error: 'conflict', fields: { tcVersion: 'tc_version_mismatch' } });
    expect((await post(s.agent, `/auctions/${id}/accept-rules`, { tcVersion: CURRENT_TC_VERSION, x: 1 })).status).toBe(400);
    expect((await post(s.agent, `/auctions/${id}/accept-rules`, { tcVersion: CURRENT_TC_VERSION })).status).toBe(204);
    expect((await post(s.agent, `/auctions/${id}/accept-rules`, { tcVersion: CURRENT_TC_VERSION })).status).toBe(204);
    const events = await audits('rules_accepted', id);
    expect(events).toHaveLength(1);
    expect(events[0]!.actor_user_id).toBe(sellerId);
    expect(events[0]!.ip).toBeTruthy();
    const served = (await s.agent.get(`/api/auctions/${id}/terms`).expect(200)).body;
    expect(served).toEqual(termsDocument(CURRENT_TC_VERSION));
    expect(events[0]!.data).toMatchObject({ tcVersion: CURRENT_TC_VERSION, tcSha256: termsHash(served) });
    expect(events[0]!.data.acceptedAt).toEqual(expect.any(String));
    const inv = (await pool.query(
      `SELECT tc_version_accepted, rules_accepted_at IS NOT NULL AS at FROM invitations WHERE seller_id = $1`, [sellerId],
    )).rows[0];
    expect(inv).toEqual({ tc_version_accepted: CURRENT_TC_VERSION, at: true });
  });

  it('rejects cross-origin and unauthenticated writes', async () => {
    expect((await buyerA.post('/api/auctions').set('Origin', 'https://evil.example').send(auctionBody())).status).toBe(403);
    expect((await request(app).post('/api/auctions').set('Origin', ORIGIN).send(auctionBody())).status).toBe(401);
    expect((await request(app).get('/api/auctions')).status).toBe(401);
  });
});

function randomUuid(): string {
  return crypto.randomUUID();
}
