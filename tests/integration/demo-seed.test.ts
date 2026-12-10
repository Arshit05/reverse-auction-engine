// Demo data script: creates the PRD example draft and three working invite links; refuses non-demo setups.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertDemoEnvironment, seedDemo } from '../../scripts/demo-seed.ts';
import { hashInviteToken } from '../../src/server/api/routes/invites.ts';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.TEST_MIGRATION_DATABASE_URL;

describe('assertDemoEnvironment', () => {
  const ok = { DATABASE_URL: 'postgres://u:p@localhost:5432/auction_dev', NODE_ENV: 'development' };
  it('accepts a local database', () => expect(() => assertDemoEnvironment(ok)).not.toThrow());
  it('refuses production', () => {
    expect(() => assertDemoEnvironment({ ...ok, NODE_ENV: 'production' })).toThrow('production');
  });
  it('refuses a remote database without echoing the URL', () => {
    const remote = { ...ok, DATABASE_URL: 'postgres://u:secretpw@db.example.com/x' };
    expect(() => assertDemoEnvironment(remote)).toThrow(/not a local database\.$/);
  });
  it('refuses a missing URL', () => expect(() => assertDemoEnvironment({})).toThrow('DATABASE_URL'));
});

describe.skipIf(!url || !ownerUrl)('seedDemo', () => {
  const schema = `demo_${randomBytes(6).toString('hex')}`;
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await provisionSchema(schema);
  });
  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  it('creates the buyer, the draft auction and three usable links', async () => {
    const r = await seedDemo(pool, { appOrigin: 'http://localhost:3000' });
    expect(r.buyerPassword.length).toBeGreaterThanOrEqual(24);
    const buyer = await pool.query('SELECT display_name, role FROM users WHERE email = $1', [r.buyerEmail]);
    expect(buyer.rows[0]).toEqual({ display_name: 'Demo Metals Pvt Ltd', role: 'buyer' });
    const a = await pool.query(
      'SELECT product, qty, unit, ceiling_paise::int AS c, step_paise::int AS s, reserve_paise, state FROM auctions WHERE id = $1',
      [r.auctionId],
    );
    expect(a.rows[0]).toEqual({ product: 'Steel rods 12mm', qty: 500, unit: 'kg', c: 7000, s: 50, reserve_paise: null, state: 'draft' });
    expect(r.links).toHaveLength(3);
    for (const l of r.links) {
      const token = l.url.split('/invite/')[1]!;
      const inv = await pool.query('SELECT 1 FROM invitations WHERE auction_id = $1 AND token_hash = $2 AND used_at IS NULL', [
        r.auctionId, hashInviteToken(token),
      ]);
      expect(inv.rowCount).toBe(1);
    }
    const hashes = await pool.query('SELECT password_hash FROM users');
    expect(JSON.stringify(hashes.rows)).not.toContain(r.buyerPassword);
  });

  it('refuses a second run for the same buyer and a bad start time', async () => {
    await expect(seedDemo(pool, { appOrigin: 'http://localhost:3000' })).rejects.toThrow('already exists');
    await expect(seedDemo(pool, { appOrigin: 'x', email: 'other@example.com', startInMinutes: 1 })).rejects.toThrow('--start-in');
  });
});
