// G3 gate (tester), database part: T15 role checks as the runtime role, and the migration chain 001-006
// from an EMPTY database as the owner role. No secrets are printed.
// Run: node --env-file=.env tests/e2e/g3-db.ts   (Node 24, PostgreSQL up)
// Needs C:\dev\tools\pg-superuser-password.txt only to create and drop the scratch database g3_empty.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { runMigrations } from '../../scripts/migrate.ts';

let failures = 0;
const rec = (id: string, pass: boolean, detail: unknown = '') => {
  if (!pass) failures += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
};
const withDb = (url: string, db: string, user?: string) => {
  const u = new URL(url);
  u.pathname = `/${db}`;
  if (user) u.username = user;
  return u.toString();
};

async function expectError(pool: pg.Pool, id: string, sql: string) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    try {
      await c.query(sql);
      rec(id, false, 'statement SUCCEEDED as the app role');
    } catch (e) {
      rec(id, true, `${(e as { code?: string }).code}: ${(e as Error).message.slice(0, 90)}`);
    }
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}

async function main() {
  const app = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const owner = new pg.Pool({ connectionString: process.env.MIGRATION_DATABASE_URL, max: 2 });
  try {
    const me = await app.query(`SELECT current_user AS u, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolbypassrls, r.rolreplication
                                  FROM pg_roles r WHERE r.rolname = current_user`);
    const r0 = me.rows[0];
    rec('t15.app-role-unprivileged', r0.u === 'auction_app' && !r0.rolsuper && !r0.rolcreatedb && !r0.rolcreaterole && !r0.rolbypassrls && !r0.rolreplication, r0);
    const own = await app.query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public' AND tableowner = current_user`);
    rec('t15.app-owns-no-tables', own.rows[0].n === 0, own.rows[0]);
    const tabs = await app.query(`SELECT tableowner, count(*)::int AS n FROM pg_tables WHERE schemaname='public' GROUP BY 1`);
    rec('t15.tables-owned-by-owner-role', tabs.rows.length === 1 && tabs.rows[0].tableowner === 'auction_owner', tabs.rows);

    const insertOnly = ['bids', 'bid_requests', 'awards', 'audit_events'];
    for (const t of insertOnly) {
      await expectError(app, `t15.${t}.disable-trigger-all`, `ALTER TABLE ${t} DISABLE TRIGGER ALL`);
      await expectError(app, `t15.${t}.disable-trigger-user`, `ALTER TABLE ${t} DISABLE TRIGGER USER`);
      await expectError(app, `t15.${t}.alter-add-column`, `ALTER TABLE ${t} ADD COLUMN g3x int`);
      await expectError(app, `t15.${t}.drop-table`, `DROP TABLE ${t}`);
      await expectError(app, `t15.${t}.truncate`, `TRUNCATE ${t}`);
      await expectError(app, `t15.${t}.update`, `UPDATE ${t} SET id = id`);
      await expectError(app, `t15.${t}.delete`, `DELETE FROM ${t}`);
      {
        // PostgreSQL accepts GRANT from a non-owner with only a WARNING and grants nothing: check the effect.
        const c = await app.connect();
        try {
          await c.query('BEGIN');
          await c.query(`GRANT UPDATE, DELETE ON ${t} TO auction_app`);
          const eff = await c.query(`SELECT has_table_privilege('auction_app', '${t}', 'UPDATE') AS u, has_table_privilege('auction_app', '${t}', 'DELETE') AS d`);
          rec(`t15.${t}.grant-self-has-no-effect`, !eff.rows[0].u && !eff.rows[0].d, eff.rows[0]);
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
          c.release();
        }
      }
      await expectError(app, `t15.${t}.owner-change`, `ALTER TABLE ${t} OWNER TO auction_app`);
    }
    const trg = await app.query(`SELECT tgname, c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT tgisinternal AND c.relname = ANY($1)`, [insertOnly]);
    for (const row of trg.rows as { tgname: string; relname: string }[]) {
      await expectError(app, `t15.drop-trigger.${row.relname}.${row.tgname}`, `DROP TRIGGER ${row.tgname} ON ${row.relname}`);
    }
    rec('t15.triggers-exist', trg.rows.length >= 4, trg.rows.length);
    const fns = await app.query(`SELECT DISTINCT p.proname FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid WHERE NOT t.tgisinternal`);
    for (const f of fns.rows as { proname: string }[]) {
      await expectError(app, `t15.replace-trigger-fn.${f.proname}`, `CREATE OR REPLACE FUNCTION ${f.proname}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`);
      await expectError(app, `t15.drop-trigger-fn.${f.proname}`, `DROP FUNCTION ${f.proname}() CASCADE`);
    }
    await expectError(app, 't15.session-replication-role', `SET session_replication_role = replica`);
    await expectError(app, 't15.create-table', `CREATE TABLE g3_x (i int)`);
    await expectError(app, 't15.create-function', `CREATE FUNCTION g3_f() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
    await expectError(app, 't15.create-role', `CREATE ROLE g3_r`);
    await expectError(app, 't15.alter-own-role-super', `ALTER ROLE auction_app SUPERUSER`);
    await expectError(app, 't15.drop-schema-migrations', `DROP TABLE schema_migrations`);
    await expectError(app, 't15.write-schema-migrations', `DELETE FROM schema_migrations`);
    // The app role CAN do its job (positive control): insert into audit_events then it stays.
    const priv = await app.query(`SELECT has_table_privilege('auction_app','bids','INSERT') AS i, has_table_privilege('auction_app','bids','UPDATE') AS u,
                                         has_table_privilege('auction_app','auctions','UPDATE') AS au, has_table_privilege('auction_app','users','UPDATE') AS uu`);
    rec('t15.privilege-shape', priv.rows[0].i && !priv.rows[0].u && priv.rows[0].au, priv.rows[0]);
    // Which tables can the app role UPDATE/DELETE? (information)
    const wr = await app.query(`SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS p
                                  FROM information_schema.role_table_grants WHERE grantee = 'auction_app' AND table_schema='public' GROUP BY 1 ORDER BY 1`);
    console.log('INFO app grants', JSON.stringify(wr.rows));

    // ---- migration chain from an EMPTY database ----
    const pw = readFileSync('C:/dev/tools/pg-superuser-password.txt', 'utf8').trim();
    const su = new pg.Pool({ connectionString: `postgres://postgres:${encodeURIComponent(pw)}@localhost:5432/postgres`, max: 1 });
    try {
      await su.query('DROP DATABASE IF EXISTS g3_empty');
      await su.query('CREATE DATABASE g3_empty OWNER auction_owner');
      const sdb = new pg.Pool({ connectionString: `postgres://postgres:${encodeURIComponent(pw)}@localhost:5432/g3_empty`, max: 1 });
      await sdb.query('REVOKE ALL ON DATABASE g3_empty FROM PUBLIC');
      await sdb.query('GRANT CONNECT ON DATABASE g3_empty TO auction_app');
      await sdb.query('GRANT USAGE ON SCHEMA public TO auction_app');
      await sdb.end();
      const eo = new pg.Pool({ connectionString: withDb(process.env.MIGRATION_DATABASE_URL!, 'g3_empty'), max: 2 });
      const empty = await eo.query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'`);
      rec('mig.db-is-empty', empty.rows[0].n === 0, empty.rows[0]);
      const applied = await runMigrations(eo);
      rec('mig.chain-001-006-applied-in-order', JSON.stringify(applied) === JSON.stringify(['001_init.sql', '002_invite_labels.sql', '003_app_role_grants.sql', '004_user_display_name.sql', '005_users_created_via.sql', '006_listed_auctions.sql']), applied);
      const again = await runMigrations(eo);
      rec('mig.rerun-is-noop', again.length === 0, again);
      // Concurrent runners: safe
      const eo2 = new pg.Pool({ connectionString: withDb(process.env.MIGRATION_DATABASE_URL!, 'g3_empty'), max: 2 });
      const both = await Promise.all([runMigrations(eo), runMigrations(eo2)]);
      rec('mig.concurrent-noop', both.every((x) => x.length === 0), both);
      const owners = await eo.query(`SELECT tableowner, count(*)::int AS n FROM pg_tables WHERE schemaname='public' GROUP BY 1`);
      rec('mig.tables-owned-by-owner', owners.rows.length === 1 && owners.rows[0].tableowner === 'auction_owner', owners.rows);
      const col = await eo.query(`SELECT column_name FROM information_schema.columns WHERE table_name='users' AND column_name='display_name'`);
      rec('mig.004-display-name-column', col.rowCount === 1);
      const chk = await eo.query(`SELECT pg_get_constraintdef(c.oid) AS d FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid WHERE t.relname='users' AND c.contype='c'`);
      console.log('INFO users checks', JSON.stringify(chk.rows));
      // App role on the fresh DB behaves as on dev
      const ea = new pg.Pool({ connectionString: withDb(process.env.DATABASE_URL!, 'g3_empty'), max: 1 });
      await expectError(ea, 'mig.fresh.app-disable-trigger', 'ALTER TABLE audit_events DISABLE TRIGGER ALL');
      await expectError(ea, 'mig.fresh.app-update-audit', 'UPDATE audit_events SET id = id');
      await expectError(ea, 'mig.fresh.app-drop-bids', 'DROP TABLE bids');
      const ins = await ea.query(`INSERT INTO audit_events (type, data) VALUES ('g3_probe', '{}') RETURNING id`).then(() => true, (e: Error) => e.message);
      rec('mig.fresh.app-can-insert-audit', ins === true, ins);
      await ea.end();
      // Schema parity with dev: same columns, same tables
      const sig = async (p: pg.Pool) => (await p.query(`SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema='public' ORDER BY 1,2`)).rows.map((r) => JSON.stringify(r)).join('\n');
      rec('mig.fresh-schema-equals-dev', (await sig(eo)) === (await sig(owner)));
      await eo.end();
      await eo2.end();
      await su.query('DROP DATABASE g3_empty');
    } finally {
      await su.end();
    }
  } finally {
    await app.end();
    await owner.end();
  }
  console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
}
main().catch((e) => { console.error('HARNESS ERROR', String(e).slice(0, 400)); process.exit(1); });
