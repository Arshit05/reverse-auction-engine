// T23 acceptance against Postgres: POST /signup, shared login limiter, sign-up limits (SEC-080..087).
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

describe.skipIf(!url)('sign-up (T23)', () => {
  const schema = `t23_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const logLines: string[] = [];
  let pool: pg.Pool;
  let buyerId: string;
  let auctionId: string;

  const makeApp = (): express.Express => {
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'),
      appOrigin: ORIGIN, port: 0, isProduction: false,
    };
    const logger = createLogger({ write: (line: string) => void logLines.push(line) });
    return createApp(createContext(config, pool, logger));
  };
  const post = (app: express.Express, path: string, body: unknown, ip: string, cookie?: string) => {
    const r = request(app).post(path).set('Origin', ORIGIN).set('X-Forwarded-For', ip);
    if (cookie) r.set('Cookie', cookie);
    return r.send(body as object);
  };
  const signup = (app: express.Express, over: Record<string, unknown> = {}, ip = '9.9.9.1', cookie?: string) =>
    post(app, '/api/signup', {
      email: `new${randomBytes(4).toString('hex')}@example.com`, password, role: 'seller', acceptNotice: true, ...over,
    }, ip, cookie);
  const sid = (res: request.Response) =>
    (res.headers['set-cookie'] as unknown as string[] | undefined)?.[0]?.split(';')[0];
  const userCount = async () => Number((await pool.query('SELECT count(*) FROM users')).rows[0].count);

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await provisionSchema(schema);
    buyerId = await seedBuyer(pool, 'buyer.t23@example.com', password);
    await pool.query(
      `INSERT INTO users (email, password_hash, role) VALUES ('seller.t23@example.com', $1, 'seller')`,
      [await hashPassword(password)],
    );
    const a = await pool.query<{ id: string }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, step_paise,
         start_at, duration_min, end_at, tc_version, state)
       VALUES ($1, 'p', 1, 'kg', 'd', 1000, 10, now() + interval '1 day', 5, now() + interval '2 day', 'v1', 'scheduled')
       RETURNING id`,
      [buyerId],
    );
    auctionId = a.rows[0]!.id;
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  it('creates an account, logs in with a new session id, audits without email or password', async () => {
    const app = makeApp();
    const pre = await request(app).get('/api/me'); // no session yet
    expect(pre.status).toBe(401);
    const email = 'Fresh.User@Example.com';
    const res = await signup(app, { email, role: 'buyer' }, '9.9.9.2', 'sid=pre-signup-cookie');
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ email: 'fresh.user@example.com', role: 'buyer' });
    const cookie = sid(res);
    expect(cookie).toBeDefined();
    expect(cookie).not.toBe('sid=pre-signup-cookie');
    const me = await request(app).get('/api/me').set('Cookie', cookie!);
    expect(me.body.email).toBe('fresh.user@example.com');

    const row = (await pool.query('SELECT role, created_via, display_name FROM users WHERE email = $1', ['fresh.user@example.com'])).rows[0];
    expect(row).toEqual({ role: 'buyer', created_via: 'signup', display_name: null });
    const audit = (await pool.query(`SELECT data, ip::text AS ip FROM audit_events WHERE type = 'account_created'`)).rows[0];
    expect(audit.data).toEqual({ role: 'buyer', via: 'signup', noticeVersion: '1' });
    expect(audit.ip).toBe('9.9.9.2/32');
    expect(JSON.stringify(audit)).not.toContain('fresh.user');
    expect(logLines.join('\n')).not.toContain(password);
  });

  it.each([
    ['admin role', { role: 'admin' }],
    ['operator role', { role: 'operator' }],
    ['role case variant', { role: 'Buyer' }],
    ['role array', { role: ['buyer'] }],
    ['extra key display_name', { display_name: 'Acme' }],
    ['extra key is_admin', { is_admin: true }],
    ['extra key created_via', { created_via: 'operator' }],
    ['notice not accepted', { acceptNotice: false }],
    ['bad email', { email: 'not-an-email' }],
  ])('rejects %s with 400 and creates nothing', async (_name, over) => {
    const before = await userCount();
    const res = await signup(makeApp(), over, '9.9.9.3');
    expect(res.status).toBe(400);
    expect(await userCount()).toBe(before);
  });

  it.each([
    ['short-pass1', 'too_short'],
    ['x'.repeat(129), 'too_long'],
    ['Password123456', 'too_common'],
  ])('password %s -> field error %s', async (pw, reason) => {
    const res = await signup(makeApp(), { password: pw }, '9.9.9.4');
    expect(res.status).toBe(400);
    expect(res.body.fields.password).toBe(reason);
  });

  it('rejects a password equal to the email', async () => {
    const res = await signup(makeApp(), { email: 'long.address@example.com', password: 'Long.Address@Example.com' }, '9.9.9.4');
    expect(res.body.fields.password).toBe('same_as_email');
  });

  it('answers a duplicate email 409 email_taken without the role (SEC-083)', async () => {
    const app = makeApp();
    for (const email of ['buyer.t23@example.com', 'seller.t23@example.com']) {
      const res = await signup(app, { email }, '9.9.9.5');
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'email_taken' });
    }
  });

  it('refuses sign-up while signed in (409 already_signed_in)', async () => {
    const app = makeApp();
    const first = await signup(app, {}, '9.9.9.6');
    const before = await userCount();
    const res = await signup(app, {}, '9.9.9.6', sid(first));
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('already_signed_in');
    expect(await userCount()).toBe(before);
  });

  it('limits one IP to 5 counted sign-ups per hour; 400s are not counted; other IPs are fine', async () => {
    const app = makeApp();
    const ip = '9.9.8.1';
    expect((await signup(app, { role: 'admin' }, ip)).status).toBe(400); // not counted
    for (let i = 0; i < 5; i++) expect((await signup(app, {}, ip)).status).toBe(201);
    const sixth = await signup(app, {}, ip);
    expect(sixth.status).toBe(429);
    expect(sixth.body).toEqual({ error: 'rate_limited' });
    expect((await signup(app, {}, '9.9.8.2')).status).toBe(201);
  });

  it('counts 5 wrong passwords split across /login and /invites/:token/accept as one (SEC-087)', async () => {
    const app = makeApp();
    const token = randomBytes(32).toString('base64url');
    await pool.query(
      `INSERT INTO invitations (auction_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 day')`,
      [auctionId, hashInviteToken(token)],
    );
    const profile = { companyName: 'Co', gstin: '27AAPFU0939F1ZV', contactName: 'N', contactPhone: '9876543210' };
    const email = 'seller.t23@example.com';
    for (let i = 0; i < 3; i++) {
      expect((await post(app, '/api/login', { email, password: 'wrong-password-1' }, '9.9.7.1')).status).toBe(401);
    }
    for (let i = 0; i < 2; i++) {
      const r = await post(app, `/api/invites/${token}/accept`, { consent: true, email, password: 'wrong-password-1', profile }, '9.9.7.2');
      expect(r.status).toBe(401);
    }
    const next = await post(app, '/api/login', { email, password }, '9.9.7.3'); // correct, still locked
    expect(next.status).toBe(429);
    const acceptNext = await post(app, `/api/invites/${token}/accept`, { consent: true, email, password, profile }, '9.9.7.4');
    expect(acceptNext.status).toBe(429);
  });

  it('invite new-account creation counts toward the per-IP sign-up limit only, and is marked created_via invite', async () => {
    const app = makeApp();
    const ip = '9.9.6.1';
    const profile = { companyName: 'Co', gstin: '27AAPFU0939F1ZV', contactName: 'N', contactPhone: '9876543210' };
    const token = randomBytes(32).toString('base64url');
    await pool.query(
      `INSERT INTO invitations (auction_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 day')`,
      [auctionId, hashInviteToken(token)],
    );
    const res = await post(app, `/api/invites/${token}/accept`, { consent: true, email: 'invited.t23@example.com', password, profile }, ip);
    expect(res.status).toBe(200);
    const row = await pool.query(`SELECT created_via FROM users WHERE email = 'invited.t23@example.com'`);
    expect(row.rows[0].created_via).toBe('invite');
    for (let i = 0; i < 4; i++) expect((await signup(app, {}, ip)).status).toBe(201); // 1 invite + 4 = 5
    expect((await signup(app, {}, ip)).status).toBe(429);
  });

  it('migration 005 default: seeded buyers are created_via operator', async () => {
    const row = await pool.query(`SELECT created_via FROM users WHERE email = 'buyer.t23@example.com'`);
    expect(row.rows[0].created_via).toBe('operator');
  });
});
