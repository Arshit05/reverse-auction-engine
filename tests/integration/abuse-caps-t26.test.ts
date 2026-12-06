// T26 (SEC-089): per-buyer caps of 50 unused invites and 10 Draft auctions, incl. concurrent races.
// Needs TEST_DATABASE_URL (skipped without it); uses a throwaway schema.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { createApp } from '../../src/server/app.ts';
import type { Config } from '../../src/server/config.ts';
import { createContext } from '../../src/server/context.ts';
import { createLogger } from '../../src/server/logger.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ORIGIN = 'http://localhost:5173';

describe.skipIf(!url)('abuse caps (T26)', () => {
  const schema = `t26_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  type Agent = ReturnType<typeof request.agent>;

  const post = (agent: Agent, path: string, body: unknown = {}) =>
    agent.post(`/api${path}`).set('Origin', ORIGIN).send(body as object);
  const login = async (email: string) => {
    const agent = request.agent(app);
    expect((await post(agent, '/login', { email, password })).status).toBe(200);
    return agent;
  };
  const newAuction = (agent: Agent) => post(agent, '/auctions', {
    product: 'Steel rods', qty: 100, unit: 'kg', deliveryTerms: 'Delivered Pune', ceiling: '1000',
    reserve: null, step: '5', startAt: new Date(Date.now() + 24 * 3600_000).toISOString(), durationMin: 30,
  });
  const newInvite = (agent: Agent, auctionId: string, body: object = {}) =>
    post(agent, `/auctions/${auctionId}/invites`, body);
  /** Bulk-inserts unused links directly (fast); hashes are unique random values. */
  const seedInvites = async (auctionId: string, n: number) => {
    await pool.query(
      `INSERT INTO invitations (auction_id, token_hash, expires_at)
       SELECT $1, md5(random()::text || g::text) || md5(g::text || random()::text), clock_timestamp() + interval '1 day'
       FROM generate_series(1, $2::int) g`,
      [auctionId, n],
    );
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await provisionSchema(schema);
    for (const e of ['a', 'b', 'c', 'd']) await seedBuyer(pool, `buyer.${e}@example.com`, password);
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'), appOrigin: ORIGIN, port: 0,
      isProduction: false,
    };
    app = createApp(createContext(config, pool, createLogger({ write: () => undefined })));
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  it('allows 10 drafts, rejects the 11th with draft_cap and a message; other buyers are unaffected', async () => {
    const a = await login('buyer.a@example.com');
    for (let i = 0; i < 10; i++) expect((await newAuction(a)).status).toBe(201);
    const res = await newAuction(a);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('draft_cap');
    expect(res.body.message).toMatch(/10 draft auctions/);
    expect((await newAuction(await login('buyer.b@example.com'))).status).toBe(201);
  });

  it('a published auction frees a draft slot', async () => {
    const a = await login('buyer.a@example.com');
    const list = (await a.get('/api/auctions')).body.auctions as { id: string }[];
    const id = list[0]!.id;
    await seedInvites(id, 3);
    expect((await post(a, `/auctions/${id}/publish`)).status).toBe(204);
    expect((await newAuction(a)).status).toBe(201);
    expect((await newAuction(a)).status).toBe(409);
  });

  it('concurrent draft creation never exceeds 10', async () => {
    const c = await login('buyer.c@example.com');
    const results = await Promise.all(Array.from({ length: 14 }, () => newAuction(c)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(10);
    expect(results.filter((r) => r.body.error === 'draft_cap')).toHaveLength(4);
    const n = await pool.query(`SELECT count(*)::int AS n FROM auctions a JOIN users u ON u.id = a.buyer_id
      WHERE u.email = 'buyer.c@example.com' AND a.state = 'draft'`);
    expect(n.rows[0].n).toBe(10);
  });

  it('caps unused invites at 50 across auctions; used, revoked and expired links do not count', async () => {
    const d = await login('buyer.d@example.com');
    const first = (await newAuction(d)).body.id as string;
    const second = (await newAuction(d)).body.id as string;
    await seedInvites(first, 30);
    await seedInvites(second, 19);
    const ok = await newInvite(d, second);
    expect(ok.status).toBe(201); // 50th
    const res = await newInvite(d, first);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('invite_cap');
    expect(res.body.message).toMatch(/50 unused invite links/);

    // Replacing a link keeps the count at 50 and is allowed.
    const replaced = await newInvite(d, second, { replaces: ok.body.id });
    expect(replaced.status).toBe(201);
    // Revoking and expiring free slots.
    expect((await post(d, `/auctions/${second}/invites/${replaced.body.id}/revoke`)).status).toBe(204);
    await pool.query(`UPDATE invitations SET expires_at = clock_timestamp() - interval '1 second'
      WHERE id = (SELECT id FROM invitations WHERE auction_id = $1 AND revoked_at IS NULL LIMIT 1)`, [first]);
    expect((await newInvite(d, first)).status).toBe(201);
    expect((await newInvite(d, first)).status).toBe(201);
    expect((await newInvite(d, first)).status).toBe(409);
  });

  it('concurrent invite creation never exceeds 50 unused links', async () => {
    const b = await login('buyer.b@example.com');
    const id = (await newAuction(b)).body.id as string;
    await seedInvites(id, 44);
    const before = await pool.query(
      `SELECT count(*)::int AS n FROM invitations WHERE auction_id = $1`, [id]);
    expect(before.rows[0].n).toBe(44);
    const results = await Promise.all(Array.from({ length: 12 }, () => newInvite(b, id)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(6);
    expect(results.filter((r) => r.body.error === 'invite_cap')).toHaveLength(6);
    const unused = await pool.query(
      `SELECT count(*)::int AS n FROM invitations WHERE auction_id = $1 AND used_at IS NULL AND revoked_at IS NULL`, [id]);
    expect(unused.rows[0].n).toBe(50);
  });
});
