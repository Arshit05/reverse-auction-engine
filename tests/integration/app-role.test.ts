// T15 / CR-1: the runtime role cannot defeat the insert-only triggers (SEC-020, SEC-064).
// Needs TEST_DATABASE_URL (app role) and TEST_MIGRATION_DATABASE_URL (owner); skipped without them.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedBuyer } from '../../scripts/seed-buyer.ts';
import { dropSchema, provisionSchema } from '../helpers/schema.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.TEST_MIGRATION_DATABASE_URL;
const insertOnly = ['bids', 'bid_requests', 'awards', 'audit_events'];

describe.skipIf(!url || !ownerUrl)('app role privileges', () => {
  const schema = `t15_${randomBytes(6).toString('hex')}`;
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await provisionSchema(schema);
    await seedBuyer(pool, 'buyer@example.com', randomBytes(18).toString('base64url'));
  });

  afterAll(async () => {
    await dropSchema(schema);
    await pool.end();
  });

  it('is a plain role that owns nothing', async () => {
    const who = await pool.query<{ rolsuper: boolean; rolcreaterole: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    expect(who.rows[0]).toEqual({ rolsuper: false, rolcreaterole: false, rolbypassrls: false });
    const current = (await pool.query<{ u: string }>('SELECT current_user AS u')).rows[0]?.u;
    expect(current).toBe('auction_app');
    const owned = await pool.query(
      'SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)',
      [schema],
    );
    expect(owned.rowCount).toBe(0);
  });

  it.each(insertOnly)('cannot disable, drop or alter triggers on %s', async (table) => {
    const trigger = `${table}_insert_only`;
    await expect(pool.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`)).rejects.toThrow(/owner/);
    await expect(pool.query(`ALTER TABLE ${table} DISABLE TRIGGER ALL`)).rejects.toThrow();
    await expect(pool.query(`DROP TRIGGER ${trigger} ON ${table}`)).rejects.toThrow(/owner/);
    await expect(pool.query(`ALTER TABLE ${table} ENABLE REPLICA TRIGGER ${trigger}`)).rejects.toThrow();
    await expect(pool.query(`ALTER TABLE ${table} DROP COLUMN auction_id`)).rejects.toThrow();
    await expect(pool.query(`DROP TABLE ${table} CASCADE`)).rejects.toThrow();
    await expect(pool.query(`ALTER TABLE ${table} OWNER TO auction_app`)).rejects.toThrow();
  });

  it.each(insertOnly)('is denied UPDATE, DELETE and TRUNCATE on %s by privilege', async (table) => {
    await expect(pool.query(`UPDATE ${table} SET auction_id = auction_id`)).rejects.toThrow(/permission denied/);
    await expect(pool.query(`DELETE FROM ${table}`)).rejects.toThrow(/permission denied/);
    await expect(pool.query(`TRUNCATE ${table}`)).rejects.toThrow(/permission denied/);
  });

  it('cannot create objects, replace the trigger function or touch schema_migrations', async () => {
    await expect(pool.query('CREATE TABLE sneaky (id int)')).rejects.toThrow();
    await expect(pool.query('CREATE TRIGGER x BEFORE INSERT ON bids FOR EACH ROW EXECUTE FUNCTION forbid_change()')).rejects.toThrow();
    await expect(pool.query('CREATE OR REPLACE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$')).rejects.toThrow();
    await expect(pool.query('DELETE FROM schema_migrations')).rejects.toThrow(/permission denied/);
    await expect(pool.query("INSERT INTO schema_migrations (name) VALUES ('x')")).rejects.toThrow(/permission denied/);
    await expect(pool.query('SET ROLE auction_owner')).rejects.toThrow();
  });

  it('still reads and writes what the app needs', async () => {
    expect((await pool.query('SELECT count(*)::int AS n FROM audit_events')).rows[0]?.n).toBeGreaterThan(0);
    await pool.query("UPDATE users SET email = email WHERE email = 'buyer@example.com'");
    await pool.query('SELECT 1 FROM schema_migrations');
    await pool.query('INSERT INTO sessions (sid, sess, expire) VALUES ($1, $2, now() + interval \'1 hour\')', ['s', '{}']);
    await pool.query("DELETE FROM sessions WHERE sid = 's'");
  });
});
