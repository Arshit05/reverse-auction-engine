// Needs TEST_DATABASE_URL (skipped without it). Works in a throwaway schema, so it starts empty.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropSchema, migrateSchema, provisionSchema } from '../helpers/schema.ts';
import { resetPassword } from '../../scripts/reset-password.ts';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { verifyPassword } from '../../src/server/auth/password.ts';
import { withTransaction } from '../../src/server/db.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('database', () => {
  const schema = `t02_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('base64url');
  let pool: pg.Pool;
  let owner: pg.Pool; // the triggers are the second layer: they stop even the owner role
  let buyerId: string;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    owner = new pg.Pool({
      connectionString: process.env.TEST_MIGRATION_DATABASE_URL,
      options: `-c search_path=${schema}`,
    });
    expect((await provisionSchema(schema)).slice(0, 4)).toEqual(['001_init.sql', '002_invite_labels.sql', '003_app_role_grants.sql', '004_user_display_name.sql']);
    buyerId = await seedBuyer(pool, 'Buyer@Example.com', password);

    // One row in each insert-only table (audit_events already has one from seeding).
    const auction = await pool.query<{ id: string }>(
      `INSERT INTO auctions (buyer_id, product, qty, unit, delivery_terms, ceiling_paise, step_paise,
         start_at, duration_min, end_at, tc_version)
       VALUES ($1, 'p', 1, 'kg', 'd', 1000, 10, now(), 5, now() + interval '5 min', 'v1') RETURNING id`,
      [buyerId],
    );
    const ids = [auction.rows[0]?.id, buyerId];
    await pool.query(
      `INSERT INTO bids (auction_id, seller_id, amount_paise, seq, request_id)
       VALUES ($1, $2, 900, 1, gen_random_uuid())`,
      ids,
    );
    await pool.query(
      `INSERT INTO bid_requests (request_id, auction_id, seller_id, outcome)
       VALUES (gen_random_uuid(), $1, $2, '{}')`,
      ids,
    );
    await pool.query(
      `INSERT INTO awards (auction_id, seller_id, amount_paise, kind, tc_version)
       VALUES ($1, $2, 900, 'auto', 'v1')`,
      ids,
    );
  });

  afterAll(async () => {
    await dropSchema(schema);
    await owner.end();
    await pool.end();
  });

  it('does not reapply migrations', async () => {
    expect(await migrateSchema(schema)).toEqual([]);
  });

  describe.each([
    ['bids', 'seq'],
    ['bid_requests', 'outcome'],
    ['awards', 'reason'],
    ['audit_events', 'data'],
  ])('%s is insert-only (SEC-020)', (table, column) => {
    it.each([
      `UPDATE ${table} SET ${column} = ${column}`,
      `DELETE FROM ${table}`,
      `TRUNCATE ${table} CASCADE`,
    ])('%s', async (statement) => {
      await expect(owner.query(statement)).rejects.toThrow(/insert-only/);
      await expect(pool.query(statement)).rejects.toThrow(/permission denied/); // app role: no privilege
      expect((await pool.query(`SELECT 1 FROM ${table}`)).rowCount).toBeGreaterThan(0);
    });
  });

  it('locks an approved seller profile', async () => {
    await pool.query(
      `INSERT INTO seller_profiles
         (seller_id, buyer_id, company_name, gstin, contact_name, contact_phone, status)
       VALUES ($1, $1, 'c', '27ABCDE1234F1Z5', 'n', '999', 'approved')`,
      [buyerId],
    );
    await expect(pool.query("UPDATE seller_profiles SET company_name = 'x'")).rejects.toThrow(/locked/);
  });

  it('seeds a buyer with an argon2id hash and an audit event', async () => {
    const user = await pool.query('SELECT * FROM users WHERE id = $1', [buyerId]);
    expect(user.rows[0]).toMatchObject({ email: 'buyer@example.com', role: 'buyer' });
    expect(user.rows[0].password_hash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(user.rows[0].password_hash, password)).toBe(true);
    const audit = await pool.query("SELECT data FROM audit_events WHERE type = 'buyer_seeded'");
    expect(audit.rows).toEqual([{ data: { userId: buyerId } }]);
  });

  it('refuses duplicate and weak accounts', async () => {
    await expect(seedBuyer(pool, 'buyer@example.com', password)).rejects.toThrow(/already exists/);
    await expect(seedBuyer(pool, 'other@example.com', 'short')).rejects.toThrow(/too_short/);
  });

  it("resets a password and removes only that user's sessions", async () => {
    await pool.query(
      `INSERT INTO sessions (sid, sess, expire)
       VALUES ('mine', json_build_object('userId', $1::text), now()), ('other', '{"userId":"x"}', now())`,
      [buyerId],
    );
    const next = randomBytes(18).toString('base64url');
    await resetPassword(pool, 'buyer@example.com', next);
    const user = await pool.query('SELECT password_hash FROM users WHERE id = $1', [buyerId]);
    expect(await verifyPassword(user.rows[0].password_hash, next)).toBe(true);
    expect((await pool.query('SELECT sid FROM sessions')).rows).toEqual([{ sid: 'other' }]);
    await expect(resetPassword(pool, 'nobody@example.com', next)).rejects.toThrow(/No account/);
  });

  it('rolls back a failed transaction, including a swallowed statement error', async () => {
    const insert = "INSERT INTO sessions (sid, sess, expire) VALUES ('tx', '{}', now())";
    await expect(
      withTransaction(pool, async (client) => {
        await client.query(insert);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(
      withTransaction(pool, async (client) => {
        await client.query(insert);
        await client.query('SELECT 1/0').catch(() => {});
      }),
    ).rejects.toThrow(/rolled back/);
    expect((await pool.query("SELECT 1 FROM sessions WHERE sid = 'tx'")).rowCount).toBe(0);
  });
});
