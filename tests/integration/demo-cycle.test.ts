// Test cycle script: guards, and the data it creates (same skip rules as the other database tests).
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertDemoEnvironment, seedCycle } from '../../scripts/demo-cycle.ts';
import { verifyPassword } from '../../src/server/auth/password.ts';
import { GSTIN_PATTERN } from '../../src/shared/schemas.ts';
import { hashInviteToken } from '../../src/server/api/routes/invites.ts';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.TEST_MIGRATION_DATABASE_URL;

describe('demo-cycle guards', () => {
  const ok = { DATABASE_URL: 'postgres://u:p@localhost:5432/auction_dev', NODE_ENV: 'development' };
  it('accepts a local database', () => expect(() => assertDemoEnvironment(ok)).not.toThrow());
  it('refuses production', () => {
    expect(() => assertDemoEnvironment({ ...ok, NODE_ENV: 'production' })).toThrow('production');
  });
  it('refuses a remote database', () => {
    expect(() => assertDemoEnvironment({ ...ok, DATABASE_URL: 'postgres://u:pw@db.example.com/x' })).toThrow('not a local');
  });
});

describe.skipIf(!url || !ownerUrl)('seedCycle', () => {
  const schema = `cycle_${randomBytes(6).toString('hex')}`;
  let pool: pg.Pool;
  const origin = 'http://localhost:3000';

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await provisionSchema(schema);
  });
  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  it('creates the buyer, a draft auction, four pending sellers and a spare link', async () => {
    const before = Date.now();
    const r = await seedCycle(pool, { appOrigin: origin });
    expect(r.startAt.getTime() - before).toBeGreaterThan(59 * 60_000);
    expect(r.durationMin).toBe(30);
    expect(r.buyer.email).toBe('cycle-buyer@example.com');
    const a = await pool.query(
      `SELECT product, qty, unit, ceiling_paise::int AS c, reserve_paise::int AS r, step_paise::int AS s, state, duration_min
       FROM auctions WHERE id = $1`, [r.auctionId]);
    expect(a.rows[0]).toEqual({ product: 'Copper wire 2.5mm', qty: 1000, unit: 'm', c: 9000, r: 6000, s: 50, state: 'draft', duration_min: 30 });
    const p = await pool.query(
      `SELECT sp.status, sp.gstin, u.email FROM seller_profiles sp JOIN users u ON u.id = sp.seller_id ORDER BY u.email`);
    expect(p.rows).toHaveLength(4);
    for (const row of p.rows) {
      expect(row.status).toBe('pending');
      expect(row.gstin).toMatch(GSTIN_PATTERN);
    }
    const joined = await pool.query('SELECT 1 FROM invitations WHERE auction_id = $1 AND used_at IS NOT NULL AND seller_id IS NOT NULL', [r.auctionId]);
    expect(joined.rowCount).toBe(4);
    const spare = await pool.query('SELECT label FROM invitations WHERE auction_id = $1 AND token_hash = $2 AND used_at IS NULL', [
      r.auctionId, hashInviteToken(r.spareLink!.split('/invite/')[1]!),
    ]);
    expect(spare.rows[0]).toEqual({ label: 'Spare supplier' });
    const hash = await pool.query('SELECT password_hash FROM users WHERE email = $1', ['cycle-seller1@example.com']);
    expect(await verifyPassword(hash.rows[0].password_hash, r.sellers[0]!.password!)).toBe(true);
  });

  it('a second run reuses accounts, keeps passwords, and makes a fresh auction', async () => {
    const r = await seedCycle(pool, { appOrigin: origin });
    expect(r.buyer.password).toBeNull();
    expect(r.sellers.every((s) => s.password === null)).toBe(true);
    const n = await pool.query('SELECT count(*)::int AS n FROM auctions');
    expect(n.rows[0].n).toBe(2);
    const users = await pool.query('SELECT count(*)::int AS n FROM users');
    expect(users.rows[0].n).toBe(5);
  });

  it('--reset-passwords gives new working passwords; a bad start time is refused', async () => {
    const r = await seedCycle(pool, { appOrigin: origin, resetPasswords: true });
    const h = await pool.query('SELECT password_hash FROM users WHERE email = $1', [r.sellers[1]!.email]);
    expect(await verifyPassword(h.rows[0].password_hash, r.sellers[1]!.password!)).toBe(true);
    await expect(seedCycle(pool, { appOrigin: origin, startInMinutes: 2 })).rejects.toThrow('--start-in');
    await expect(seedCycle(pool, { appOrigin: origin, durationMin: 5 })).rejects.toThrow('--duration');
    await expect(seedCycle(pool, { appOrigin: origin, durationMin: 241 })).rejects.toThrow('--duration');
    const c = await seedCycle(pool, { appOrigin: origin, durationMin: 240 });
    expect(c.durationMin).toBe(240);
  });

  it('--listed makes a draft listed auction with a business name and nobody invited', async () => {
    const before = Date.now();
    const r = await seedCycle(pool, { appOrigin: origin, listed: true });
    expect(r.spareLink).toBeNull();
    expect(r.startAt.getTime() - before).toBeGreaterThan(24 * 60_000);
    expect(r.startAt.getTime() - Date.now()).toBeLessThanOrEqual(25 * 60_000);
    expect(r.buyer.password).toBeNull();
    const a = await pool.query(
      `SELECT a.state, a.visibility, u.display_name FROM auctions a JOIN users u ON u.id = a.buyer_id WHERE a.id = $1`,
      [r.auctionId]);
    expect(a.rows[0]).toEqual({ state: 'draft', visibility: 'listed', display_name: 'Cycle Test Metals Pvt Ltd' });
    const inv = await pool.query('SELECT 1 FROM invitations WHERE auction_id = $1', [r.auctionId]);
    expect(inv.rowCount).toBe(0);
  });

  it('a second buyer email gets its own business name (R9-5)', async () => {
    const r = await seedCycle(pool, { appOrigin: origin, listed: true, buyerEmail: 'other-buyer@example.com' });
    expect(r.buyer.company).toBe('Cycle Test Metals Pvt Ltd 2');
    const again = await seedCycle(pool, { appOrigin: origin, listed: true, buyerEmail: 'other-buyer@example.com' });
    expect(again.buyer.company).toBe('Cycle Test Metals Pvt Ltd 2');
  });

  it('--listed refuses a start of 15 minutes or less', async () => {
    await expect(seedCycle(pool, { appOrigin: origin, listed: true, startInMinutes: 15 })).rejects.toThrow('--start-in');
    const r = await seedCycle(pool, { appOrigin: origin, listed: true, startInMinutes: 16 });
    expect(r.spareLink).toBeNull();
  });
});
