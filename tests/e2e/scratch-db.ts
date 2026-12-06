// Scratch database for e2e harnesses (tester). The sweeper of ANY server on the same database starts and closes
// auctions without notifying other servers' sockets, so a harness server must not share a database with a running
// dev server. This script creates (or drops) a separate database "t27_scratch" with the same roles and migrations,
// and `run` starts another script with DATABASE_URL / MIGRATION_DATABASE_URL pointing at it. No secret is printed.
// Usage: node --env-file=.env tests/e2e/scratch-db.ts create | drop | run <script.ts> [args...]
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { runMigrations } from '../../scripts/migrate.ts';

const DB = process.env.SCRATCH_DB ?? 't27_scratch'; // SCRATCH_DB lets two harness runs use two databases (U09)
const withDb = (url: string, db: string) => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
};
const superPool = (db: string) => {
  const pw = readFileSync('C:/dev/tools/pg-superuser-password.txt', 'utf8').trim();
  return new pg.Pool({ connectionString: `postgres://postgres:${encodeURIComponent(pw)}@localhost:5432/${db}`, max: 1 });
};

const [mode, ...rest] = process.argv.slice(2);
if (mode === 'create') {
  const su = superPool('postgres');
  await su.query(`DROP DATABASE IF EXISTS ${DB}`);
  await su.query(`CREATE DATABASE ${DB} OWNER auction_owner`);
  await su.end();
  const sdb = superPool(DB);
  await sdb.query(`REVOKE ALL ON DATABASE ${DB} FROM PUBLIC`);
  await sdb.query(`GRANT CONNECT ON DATABASE ${DB} TO auction_app`);
  await sdb.query('GRANT USAGE ON SCHEMA public TO auction_app');
  await sdb.end();
  const owner = new pg.Pool({ connectionString: withDb(process.env.MIGRATION_DATABASE_URL!, DB), max: 2 });
  console.log('migrations applied:', (await runMigrations(owner)).join(', '));
  await owner.end();
} else if (mode === 'drop') {
  const su = superPool('postgres');
  await su.query(`DROP DATABASE IF EXISTS ${DB}`);
  await su.end();
  console.log('dropped', DB);
} else if (mode === 'run' && rest[0]) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    DATABASE_URL: withDb(process.env.DATABASE_URL!, DB),
    MIGRATION_DATABASE_URL: withDb(process.env.MIGRATION_DATABASE_URL!, DB),
  };
  delete env.TEST_DATABASE_URL;
  const r = spawnSync(process.execPath, rest, { env, stdio: 'inherit' });
  process.exitCode = r.status ?? 1;
} else {
  console.log('usage: create | drop | run <script> [args]');
  process.exitCode = 2;
}
