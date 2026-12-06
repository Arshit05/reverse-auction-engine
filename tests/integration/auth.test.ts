// T04 acceptance against Postgres. Needs TEST_DATABASE_URL (skipped without it); uses a throwaway schema.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import express from 'express';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { createApp } from '../../src/server/app.ts';
import { requireAuctionAccess } from '../../src/server/auth/guards.ts';
import { apiMiddleware } from '../../src/server/auth/index.ts';
import { hashPassword } from '../../src/server/auth/password.ts';
import type { Config } from '../../src/server/config.ts';
import { createContext } from '../../src/server/context.ts';
import { createLogger } from '../../src/server/logger.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';

describe.skipIf(!url)('auth (T04)', () => {
  const schema = `t04_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  const logLines: string[] = [];
  let pool: pg.Pool;
  let buyerA: string;
  let auctionA: string;

  const makeApp = (isProduction = false) => {
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'),
      appOrigin: ORIGIN, port: 0, isProduction,
    };
    const logger = createLogger({ write: (line: string) => void logLines.push(line) });
    return createApp(createContext(config, pool, logger));
  };
  const login = (app: express.Express, email: string, pw: string, cookie?: string) => {
    const r = request(app).post('/api/login').set('Origin', ORIGIN);
    if (cookie) r.set('Cookie', cookie);
    return r.send({ email, password: pw });
  };
  const sid = (res: request.Response) => {
    const header = res.headers['set-cookie'] as unknown as string[] | undefined;
    return header?.[0]?.split(';')[0];
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await provisionSchema(schema);
    buyerA = await seedBuyer(pool, 'buyer.a@example.com', password);
    await seedBuyer(pool, 'buyer.b@example.com', password);
    for (const email of ['seller.in@example.com', 'seller.out@example.com']) {
      await pool.query(`INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'seller')`, [
        email, await hashPassword(password),
      ]);
    }
    const a = await pool.query<{ id: string }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, step_paise,
         start_at, duration_min, end_at, tc_version)
       VALUES ($1, 'p', 1, 'kg', 'd', 1000, 10, now(), 5, now() + interval '5 min', 'v1') RETURNING id`,
      [buyerA],
    );
    auctionA = a.rows[0]!.id;
    await pool.query(
      `INSERT INTO invitations (auction_id, seller_id, token_hash, expires_at, used_at)
       SELECT $1, id, encode(sha256(id::text::bytea), 'hex'), now() + interval '1 day', now()
       FROM users WHERE email = 'seller.in@example.com'`,
      [auctionA],
    );
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  it('logs in, returns /me, and logs out (session destroyed server-side)', async () => {
    const app = makeApp();
    const res = await login(app, ' Buyer.A@Example.com ', password);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: buyerA, email: 'buyer.a@example.com', role: 'buyer' });
    const cookie = sid(res)!;
    const me = await request(app).get('/api/me').set('Cookie', cookie);
    expect(me.body.id).toBe(buyerA);
    const out = await request(app).post('/api/logout').set('Origin', ORIGIN).set('Cookie', cookie).send({});
    expect(out.status).toBe(204);
    expect((await request(app).get('/api/me').set('Cookie', cookie)).status).toBe(401);
    const audits = await pool.query(`SELECT 1 FROM audit_events WHERE type = 'login_succeeded' AND actor_user_id = $1`, [buyerA]);
    expect(audits.rows.length).toBeGreaterThan(0);
    expect(logLines.join('')).not.toContain(password);
  });

  it('gives one generic error for unknown email and wrong password (SEC-003)', async () => {
    const app = makeApp();
    const unknown = await login(app, 'nobody@example.com', password);
    const wrong = await login(app, 'buyer.b@example.com', 'wrong-password-123');
    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.body).toEqual({ error: 'invalid_credentials' });
    expect(wrong.body).toEqual(unknown.body);
    expect(sid(unknown)).toBeUndefined();
    const failed = await pool.query(`SELECT data FROM audit_events WHERE type = 'login_failed'`);
    expect(JSON.stringify(failed.rows)).not.toContain('wrong-password');
  });

  it('returns 429 on the 6th failed attempt for one email (SEC-004)', async () => {
    const app = makeApp();
    for (let i = 0; i < 5; i++) expect((await login(app, 'seller.out@example.com', 'bad-guess-0001')).status).toBe(401);
    const sixth = await login(app, 'seller.out@example.com', password); // even the right password
    expect(sixth.status).toBe(429);
    expect(sixth.body).toEqual({ error: 'rate_limited' });
    expect((await login(app, 'buyer.b@example.com', password)).status).toBe(200); // other emails unaffected
  });

  it('regenerates the session id on login (SEC-005)', async () => {
    const app = makeApp();
    const first = sid(await login(app, 'buyer.b@example.com', password))!;
    const second = sid(await login(app, 'buyer.b@example.com', password, first))!;
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect((await request(app).get('/api/me').set('Cookie', first)).status).toBe(401);
    expect((await request(app).get('/api/me').set('Cookie', second)).status).toBe(200);
  });

  it('sets hardened cookie flags in production (SEC-006)', async () => {
    const app = makeApp(true);
    const res = await login(app, 'buyer.b@example.com', password).set('X-Forwarded-Proto', 'https');
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!;
    expect(cookie).toMatch(/^__Host-sid=/);
    expect(cookie).toMatch(/; HttpOnly/);
    expect(cookie).toMatch(/; Secure/);
    expect(cookie).toMatch(/; SameSite=Lax/);
    expect(cookie).toMatch(/; Path=\//);
    expect(cookie).not.toMatch(/Domain=/i);
    const row = await pool.query<{ expire: Date }>('SELECT expire FROM sessions ORDER BY expire DESC LIMIT 1');
    const idleMs = row.rows[0]!.expire.getTime() - Date.now();
    expect(idleMs).toBeLessThanOrEqual(2 * 3600_000 + 60_000);
  });

  it('rejects a cross-origin login POST (SEC-015)', async () => {
    const res = await request(makeApp()).post('/api/login').set('Origin', 'https://evil.example')
      .send({ email: 'buyer.b@example.com', password });
    expect(res.status).toBe(403);
    expect(sid(res)).toBeUndefined();
  });

  it('enforces auction ownership and invitation (SEC-010)', async () => {
    // A probe route using the guard behind the real API middleware; same context, so same sessions.
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'),
      appOrigin: ORIGIN, port: 0, isProduction: false,
    };
    const ctx = createContext(config, pool, createLogger({ write: () => undefined }));
    const app = createApp(ctx);
    const probe = express.Router();
    probe.get('/probe/:id', requireAuctionAccess(pool), (_req, res) => {
      res.json({ access: res.locals.auctionAccess as unknown });
    });
    const outer = express();
    outer.use('/api', ...apiMiddleware(ctx), probe);

    const as = async (email: string) => sid(await login(app, email, password))!;
    const get = async (cookie: string | null, id = auctionA) => {
      const r = request(outer).get(`/api/probe/${id}`);
      if (cookie) r.set('Cookie', cookie);
      return r;
    };
    expect((await get(null)).status).toBe(401);
    expect((await get(await as('buyer.a@example.com'))).body).toEqual({ access: 'owner' });
    expect((await get(await as('buyer.b@example.com'))).status).toBe(403);
    expect((await get(await as('seller.in@example.com'))).body).toEqual({ access: 'invited' });
    expect((await get(await as('seller.out@example.com'))).status).toBe(404);
    const fresh = (await pool.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0]!.id;
    expect((await get(await as('seller.in@example.com'), fresh)).status).toBe(404);
    expect((await get(await as('buyer.a@example.com'), 'not-a-uuid')).status).toBe(404);
  });
});
