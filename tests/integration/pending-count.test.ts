// CR-2: buyer list pendingCount is pending-only, owner-scoped, and never reaches sellers.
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

describe.skipIf(!url)('pendingCount on the buyer list (CR-2)', () => {
  const schema = `cr2_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  let pool: pg.Pool;
  let app: ReturnType<typeof createApp>;
  let buyerA: ReturnType<typeof request.agent>;
  let buyerB: ReturnType<typeof request.agent>;

  const post = (agent: ReturnType<typeof request.agent>, path: string, body: unknown = {}) =>
    agent.post(`/api${path}`).set('Origin', ORIGIN).send(body as object);
  const login = async (email: string) => {
    const agent = request.agent(app);
    expect((await post(agent, '/login', { email, password })).status).toBe(200);
    return agent;
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await provisionSchema(schema);
    await seedBuyer(pool, 'cr2.a@example.com', password);
    await seedBuyer(pool, 'cr2.b@example.com', password);
    const config: Config = {
      databaseUrl: 'unused', sessionSecret: randomBytes(32).toString('hex'), appOrigin: ORIGIN, port: 0,
      isProduction: false,
    };
    app = createApp(createContext(config, pool, createLogger({ write: () => undefined })));
    buyerA = await login('cr2.a@example.com');
    buyerB = await login('cr2.b@example.com');
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  it('counts pending only (rejected, approved and unused excluded) and is hidden from sellers', async () => {
    const created = await post(buyerA, '/auctions', {
      product: 'Steel rods', qty: 100, unit: 'kg', deliveryTerms: 'Delivered Pune', ceiling: '1000',
      reserve: null, step: '5', startAt: new Date(Date.now() + 24 * 3600_000).toISOString(), durationMin: 30,
    });
    const id = created.body.id as string;
    const sellers: { id: string; agent: ReturnType<typeof request.agent> }[] = [];
    for (let n = 0; n < 4; n++) {
      const inv = await post(buyerA, `/auctions/${id}/invites`);
      const token = (inv.body.url as string).split('/invite/')[1]!;
      const agent = request.agent(app);
      const acc = await post(agent, `/invites/${token}/accept`, { consent: true,
        email: `cr2.s${n}@example.com`, password,
        profile: { companyName: 'Acme Pvt Ltd', gstin: '27AAPFU0939F1ZV', contactName: 'Asha', contactPhone: '+919800000000' },
      });
      expect(acc.status).toBe(200);
      const row = await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [`cr2.s${n}@example.com`]);
      sellers.push({ id: row.rows[0]!.id, agent });
    }
    await post(buyerA, `/auctions/${id}/invites`); // unused link
    const buyerCard = async (agent: typeof buyerA) =>
      ((await agent.get('/api/auctions')).body.auctions as Record<string, unknown>[]).find((a) => a.id === id);

    expect(await buyerCard(buyerA)).toMatchObject({ pendingCount: 4, approvedCount: 0 });
    expect((await post(buyerA, `/auctions/${id}/sellers/${sellers[0]!.id}/approve`)).status).toBe(204);
    expect((await post(buyerA, `/auctions/${id}/sellers/${sellers[1]!.id}/reject`, { reason: 'GSTIN does not match' })).status).toBe(204);
    expect(await buyerCard(buyerA)).toMatchObject({ pendingCount: 2, approvedCount: 1, unusedCount: 1 });
    expect(await buyerCard(buyerB)).toBeUndefined(); // other buyer never sees it

    // Publish so sellers can list it, then check every seller response.
    for (const s of sellers.slice(2)) {
      const res = await post(buyerA, `/auctions/${id}/sellers/${s.id}/approve`);
      expect(res.status).toBe(204);
    }
    expect((await post(buyerA, `/auctions/${id}/publish`)).status).toBe(204);
    for (const s of sellers) {
      const list = await s.agent.get('/api/auctions');
      expect(list.body.view).toBe('seller');
      expect(JSON.stringify(list.body)).not.toContain('pendingCount');
      const snap = await s.agent.get(`/api/auctions/${id}/snapshot`);
      expect(JSON.stringify(snap.body)).not.toContain('pendingCount');
    }
  });
});
