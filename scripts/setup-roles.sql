-- One-off role setup (CR-1, SEC-020, SEC-064). Run as the PostgreSQL superuser. Idempotent.
--
--   psql -U postgres -d postgres -v owner_password=... -v app_password=... -f scripts/setup-roles.sql
--
-- auction_owner: owns the databases and every object; used only by `npm run migrate`
--                (MIGRATION_DATABASE_URL). Has no superuser rights.
-- auction_app:   runtime role (DATABASE_URL). Owns nothing, so it cannot DISABLE or DROP triggers.
--                The migration 003_app_role_grants.sql gives it only the table privileges it needs.
-- Existing objects owned by auction_app are transferred to auction_owner in auction_dev and
-- auction_test. Pass the passwords as psql variables; they are never stored in this file.
-- Other database names (for example in CI): edit the two \connect lines below.

\set ON_ERROR_STOP on

\if :{?owner_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Missing psql variable: owner_password'; END $$;
\endif
\if :{?app_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Missing psql variable: app_password'; END $$;
\endif

SELECT 'CREATE ROLE auction_owner NOLOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auction_owner') \gexec
SELECT 'CREATE ROLE auction_app NOLOGIN'
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auction_app') \gexec

ALTER ROLE auction_owner LOGIN PASSWORD :'owner_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE auction_app LOGIN PASSWORD :'app_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- auction_dev
\connect auction_dev
REASSIGN OWNED BY auction_app TO auction_owner;
ALTER DATABASE auction_dev OWNER TO auction_owner;
REVOKE ALL ON DATABASE auction_dev FROM PUBLIC;
REVOKE ALL ON DATABASE auction_dev FROM auction_app;
GRANT CONNECT ON DATABASE auction_dev TO auction_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM auction_app;
GRANT USAGE ON SCHEMA public TO auction_app;

-- auction_test
\connect auction_test
REASSIGN OWNED BY auction_app TO auction_owner;
ALTER DATABASE auction_test OWNER TO auction_owner;
REVOKE ALL ON DATABASE auction_test FROM PUBLIC;
REVOKE ALL ON DATABASE auction_test FROM auction_app;
GRANT CONNECT ON DATABASE auction_test TO auction_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM auction_app;
GRANT USAGE ON SCHEMA public TO auction_app;
