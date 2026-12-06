// Applies migrations/*.sql in name order, each once, in its own transaction.
import { readdir, readFile } from 'node:fs/promises';
import type pg from 'pg';
import { withTransaction } from '../src/server/db.ts';
import { runScript } from './lib.ts';

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);

/** Returns the names of the files applied by this call. Safe to run concurrently and repeatedly. */
export async function runMigrations(pool: pg.Pool): Promise<string[]> {
  // Paths are fixed repository files, never user input.
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const name of files) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const sql = await readFile(new URL(name, MIGRATIONS_DIR), 'utf8');
    await withTransaction(pool, async (client) => {
      // One runner at a time; released at commit or rollback.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('auction_migrations'))");
      await client.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
           name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`,
      );
      const done = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
      if (done.rowCount) return;
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      applied.push(name);
    });
  }
  return applied;
}

if (import.meta.main) {
  await runScript(async (pool) => {
    const applied = await runMigrations(pool);
    console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Nothing to apply.');
  }, 'MIGRATION_DATABASE_URL');
}
