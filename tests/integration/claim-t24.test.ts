// T24 acceptance against Postgres: existing seller uses an invite link (PRD 15.2, SEC-086, SEC-087, SEC-088).
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import type express from 'express';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { hashInviteToken } from '../../src/server/api/routes/invites.ts';
import { createApp } from '../../src/server/app.ts';
import { hashPassword } from '../../src/server/auth/password.ts';
import type { Config } from '../../src/server/config.ts';
import { createContext } from '../../src/server/context.ts';
import { createLogger } from '../../src/server/logger.ts';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';

type Agent = ReturnType<typeof request.agent>;

describe.skipIf(!url)('existing seller invite claim (T24)', () => {
  const schema = `t24_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const profile = { companyName: 'Claim Co', gstin: '27AAPFU0939F1ZV', contactName: 'N', contactPhone: '9876543210' };
  let pool: pg.Pool;
  let app: express.Express;
  let buyer1: string;
  let buyer2: string;
  let ipSeq = 0;
  const ip = () => `10.24.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`; // distinct key per request

  const post = (agent: Agent, path: string, body: unknown) =>
    agent.post(`/api${path}`).set('Origin', ORIGIN).set('X-Forwarded-For', ip()).send(body as object);
  const get = (agent: Agent, path: string) => agent.get(`/api${path}`).set('X-Forwarded-For', ip());
  const cookieOf = (res: request.Response) =>
    (res.headers['set-cookie'] as unknown as string[] | undefined)?.find((c) => c.startsWith('sid='))?.split(';')[0];

  const addSeller = async (email: string) => {
    const r = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'seller') RETURNING id`,
      [email, await hashPassword(password)],
    );
    return r.rows[0]!.id;
  };
  const addAuction = async (buyerId: string) => {
    const a = await pool.query<{ id: string }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, step_paise,
         start_at, duration_min, end_at, tc_version, state)
       VALUES ($1, 'p', 1, 'kg', 'd', 1000, 10, now() + interval '1 day', 5, now() + interval '2 day', 'v1', 'scheduled')
       RETURNING id`,
      [buyerId],
    );
    return a.rows[0]!.id;
  };
  const addInvite = async (auctionId: string, extra: 'expired' | 'revoked' | null = null) => {
    const token = randomBytes(32).toString('base64url');
    await pool.query(
      `INSERT INTO invitations (auction_id, token_hash, expires_at, revoked_at)
       VALUES ($1, $2, now() + ($3 || ' hours')::interval, CASE WHEN $4 THEN now() END)`,
      [auctionId, hashInviteToken(token), extra === 'expired' ? '-1' : '72', extra === 'revoked'],
    );
    return token;
  };
  const tokenValid = async (token: string) => (await get(request.agent(app), `/invites/${token}`)).status === 200;
  const invitation = async (token: string) =>
    (await pool.query<{ seller_id: string | null; used_at: Date | null }>(
      'SELECT seller_id, used_at FROM invitations WHERE token_hash = $1', [hashInviteToken(token)],
    )).rows[0]!;
  const login = async (email: string) => {
    const agent = request.agent(app);
    const res = await post(agent, '/login', { email, password });
    expect(res.status).toBe(200);
    return { agent, cookie: cookieOf(res)! };
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await provisionSchema(schema);
    buyer1 = await seedBuyer(pool, 'buyer1.t24@example.com', password);
    buyer2 = await seedBuyer(pool, 'buyer2.t24@example.com', password);
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'), appOrigin: ORIGIN, port: 0, isProduction: false,
    };
    app = createApp(createContext(config, pool, createLogger({ write: () => undefined })));
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  it('GET /profile/latest returns only the caller\'s own most recent details', async () => {
    const sellerA = await addSeller('latest.a@example.com');
    const sellerB = await addSeller('latest.b@example.com');
    await pool.query(
      `INSERT INTO seller_profiles (seller_id, buyer_id, company_name, gstin, contact_name, contact_phone, updated_at)
       VALUES ($1, $3, 'Old Co', '27AAPFU0939F1ZV', 'Old', '111', now() - interval '1 day'),
              ($1, $4, 'New Co', '29AAPFU0939F1ZV', 'New', '+222', now()),
              ($2, $3, 'Other Co', '27AAPFU0939F1ZV', 'Other', '333', now() + interval '1 hour')`,
      [sellerA, sellerB, buyer1, buyer2],
    );
    const { agent } = await login('latest.a@example.com');
    const res = await get(agent, '/profile/latest');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      profile: { companyName: 'New Co', gstin: '29AAPFU0939F1ZV', contactName: 'New', contactPhone: '+222' },
    });
    await addSeller('latest.none@example.com');
    expect((await get((await login('latest.none@example.com')).agent, '/profile/latest')).body).toEqual({ profile: null });
    expect((await get((await login('buyer1.t24@example.com')).agent, '/profile/latest')).status).toBe(403);
    expect((await get(request.agent(app), '/profile/latest')).status).toBe(401);
  });

  it('signed-in seller claims once: new session id, token bound, Pending for that buyer only, audited', async () => {
    const sellerId = await addSeller('claim.ok@example.com');
    // Already approved by buyer 1: that approval must not change.
    await pool.query(
      `INSERT INTO seller_profiles (seller_id, buyer_id, company_name, gstin, contact_name, contact_phone, status)
       VALUES ($1, $2, 'Claim Co', '27AAPFU0939F1ZV', 'N', '9876543210', 'approved')`,
      [sellerId, buyer1],
    );
    const auctionId = await addAuction(buyer2);
    const token = await addInvite(auctionId);
    const { agent, cookie } = await login('claim.ok@example.com');

    const noConsent = await post(agent, `/invites/${token}/claim`, { profile });
    expect(noConsent.status).toBe(400);
    expect(noConsent.body.fields).toEqual({ consent: 'consent_required' });
    expect(await tokenValid(token)).toBe(true);

    const res = await post(agent, `/invites/${token}/claim`, { profile, consent: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: sellerId, email: 'claim.ok@example.com', role: 'seller' });
    const newCookie = cookieOf(res);
    expect(newCookie).toBeDefined();
    expect(newCookie).not.toBe(cookie); // regenerated (SEC-085)
    expect((await request(app).get('/api/me').set('Cookie', cookie)).status).toBe(401); // old id is gone
    expect((await get(agent, '/me')).body.id).toBe(sellerId);

    expect(await invitation(token)).toMatchObject({ seller_id: sellerId, used_at: expect.any(Date) });
    const statuses = await pool.query<{ buyer_id: string; status: string }>(
      'SELECT buyer_id, status FROM seller_profiles WHERE seller_id = $1', [sellerId],
    );
    expect(Object.fromEntries(statuses.rows.map((r) => [r.buyer_id, r.status]))).toEqual({
      [buyer1]: 'approved', [buyer2]: 'pending',
    });
    const audit = await pool.query<{ type: string; data: Record<string, unknown> }>(
      'SELECT type, data FROM audit_events WHERE auction_id = $1 AND actor_user_id = $2 ORDER BY id', [auctionId, sellerId],
    );
    expect(audit.rows.map((r) => r.type)).toEqual(['profile_submitted', 'invite_accepted']);
    expect(audit.rows[1]!.data).toMatchObject({ via: 'claim' });
    expect(JSON.stringify(audit.rows)).not.toContain('claim.ok@example.com');

    const second = await post(agent, `/invites/${token}/claim`, { profile, consent: true });
    expect(second.status).toBe(404);
    expect(second.body).toEqual({ error: 'invalid_invite' });
  });

  it('used, expired, revoked, unknown and malformed tokens all get the same answer', async () => {
    const auctionId = await addAuction(buyer1);
    await addSeller('claim.generic@example.com');
    const { agent } = await login('claim.generic@example.com');
    const tokens = [
      await addInvite(auctionId, 'expired'),
      await addInvite(auctionId, 'revoked'),
      randomBytes(32).toString('base64url'),
      'not-a-token',
    ];
    for (const t of tokens) {
      const r = await post(agent, `/invites/${t}/claim`, { profile, consent: true });
      expect([r.status, r.body]).toEqual([404, { error: 'invalid_invite' }]);
    }
  });

  it('buyer session or no session: refused, token not consumed, no session change', async () => {
    const token = await addInvite(await addAuction(buyer1));
    const anon = await post(request.agent(app), `/invites/${token}/claim`, { profile, consent: true });
    expect([anon.status, anon.body]).toEqual([401, { error: 'unauthenticated' }]);
    const { agent, cookie } = await login('buyer2.t24@example.com');
    const res = await post(agent, `/invites/${token}/claim`, { profile, consent: true });
    expect([res.status, res.body]).toEqual([403, { error: 'buyer_cannot_accept' }]);
    expect(cookieOf(res) ?? cookie).toBe(cookie); // rolling cookie may be re-sent, but with the same id
    expect((await request(app).get('/api/me').set('Cookie', cookie)).body.role).toBe('buyer');
    expect(await invitation(token)).toEqual({ seller_id: null, used_at: null });
    expect(await tokenValid(token)).toBe(true);
  });

  it('/accept with a buyer email: 401 on a wrong password, 403 only after the correct one; token kept', async () => {
    const token = await addInvite(await addAuction(buyer1));
    const body = { email: 'buyer2.t24@example.com', profile, consent: true };
    const wrong = await post(request.agent(app), `/invites/${token}/accept`, { ...body, password: 'wrong-password-x' });
    expect([wrong.status, wrong.body]).toEqual([401, { error: 'invalid_credentials' }]);
    const right = await post(request.agent(app), `/invites/${token}/accept`, { ...body, password });
    expect([right.status, right.body]).toEqual([403, { error: 'buyer_cannot_accept' }]);
    expect(cookieOf(right)).toBeUndefined();
    expect(await tokenValid(token)).toBe(true);
  });

  it('wrong passwords never consume the token and lock login through the shared limiter; claim is unaffected', async () => {
    await addSeller('claim.brute@example.com');
    const { agent } = await login('claim.brute@example.com'); // signed in before the attack
    const token = await addInvite(await addAuction(buyer1));
    const email = 'claim.brute@example.com';
    for (let i = 0; i < 5; i++) {
      const r = await post(request.agent(app), `/invites/${token}/accept`, { email, password: `wrong-pass-${i}-xx`, profile, consent: true });
      expect(r.status).toBe(401);
    }
    expect(await tokenValid(token)).toBe(true);
    expect(await invitation(token)).toEqual({ seller_id: null, used_at: null });
    // Per-email limit is shared with /login (SEC-087): the correct password is now refused on both.
    expect((await post(request.agent(app), '/login', { email, password })).status).toBe(429);
    expect((await post(request.agent(app), `/invites/${token}/accept`, { email, password, profile, consent: true })).status).toBe(429);
    expect(await tokenValid(token)).toBe(true);
    // /claim verifies no password and does not use the login counters.
    expect((await post(agent, `/invites/${token}/claim`, { profile, consent: true })).status).toBe(200);
  });

  it('a seller who already joined the auction gets 409 and the other link stays usable', async () => {
    const sellerId = await addSeller('claim.dup@example.com');
    const auctionId = await addAuction(buyer1);
    const first = await addInvite(auctionId);
    const other = await addInvite(auctionId);
    const { agent } = await login('claim.dup@example.com');
    expect((await post(agent, `/invites/${first}/claim`, { profile, consent: true })).status).toBe(200);
    const again = await post(agent, `/invites/${other}/claim`, { profile, consent: true });
    expect([again.status, again.body]).toEqual([409, { error: 'conflict' }]);
    expect(await invitation(other)).toEqual({ seller_id: null, used_at: null });
    expect((await invitation(first)).seller_id).toBe(sellerId);
  });

  it('race: two sellers claim one token at the same time, exactly one wins', async () => {
    const ids = [await addSeller('race.one@example.com'), await addSeller('race.two@example.com')];
    const agents = [(await login('race.one@example.com')).agent, (await login('race.two@example.com')).agent];
    for (let round = 0; round < 5; round++) {
      const token = await addInvite(await addAuction(buyer1));
      const results = await Promise.all(agents.map((a) => post(a, `/invites/${token}/claim`, { profile, consent: true })));
      expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
      const winner = results.findIndex((r) => r.status === 200);
      expect((await invitation(token)).seller_id).toBe(ids[winner]);
      const accepted = await pool.query(
        `SELECT count(*)::int AS n FROM audit_events WHERE type = 'invite_accepted' AND data->>'invitationId' =
           (SELECT id::text FROM invitations WHERE token_hash = $1)`, [hashInviteToken(token)],
      );
      expect(accepted.rows[0].n).toBe(1);
    }
  });

  it('race: the same seller claims one token twice at once, one 200 and one invalid_invite', async () => {
    await addSeller('race.same@example.com');
    const { agent } = await login('race.same@example.com');
    const token = await addInvite(await addAuction(buyer1));
    // Same cookie, two requests in flight; the second must not bind or audit twice.
    // The loser sees the used link (404) or, if the winner already replaced the session, 401.
    const results = await Promise.all([0, 1].map(() => post(agent, `/invites/${token}/claim`, { profile, consent: true })));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses[0]).toBe(200);
    expect([401, 404]).toContain(statuses[1]);
    const accepted = await pool.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE type = 'invite_accepted' AND data->>'invitationId' =
         (SELECT id::text FROM invitations WHERE token_hash = $1)`, [hashInviteToken(token)],
    );
    expect(accepted.rows[0].n).toBe(1);
  });
});
