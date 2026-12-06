-- CR-1 / SEC-020 / SEC-064: least-privilege grants for the runtime role.
-- Run by the owner role (auction_owner), which owns every object. auction_app owns nothing, so it
-- cannot DISABLE or DROP the insert-only triggers, and it gets no TRUNCATE, REFERENCES, TRIGGER or
-- CREATE. Roles are created by scripts/setup-roles.sql. The grants apply to the current schema.
DO $grants$
DECLARE
  s text := quote_ident(current_schema());
  t text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auction_app') THEN
    RAISE EXCEPTION 'role auction_app does not exist: run scripts/setup-roles.sql first';
  END IF;

  EXECUTE format('REVOKE CREATE ON SCHEMA %s FROM PUBLIC', s);
  EXECUTE format('REVOKE CREATE ON SCHEMA %s FROM auction_app', s);
  EXECUTE format('GRANT USAGE ON SCHEMA %s TO auction_app', s);

  -- Start from nothing, then grant exactly what the app needs.
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %s FROM auction_app', s);
  EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA %s FROM auction_app', s);

  FOREACH t IN ARRAY ARRAY['users', 'sessions', 'seller_profiles', 'auctions', 'invitations', 'participants'] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s.%I TO auction_app', s, t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['bids', 'bid_requests', 'awards', 'audit_events'] LOOP
    EXECUTE format('GRANT SELECT, INSERT ON %s.%I TO auction_app', s, t);
  END LOOP;
  EXECUTE format('GRANT SELECT ON %s.schema_migrations TO auction_app', s);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %s TO auction_app', s);

  -- Future tables and sequences created by the owner: fail closed (SELECT, INSERT). A migration
  -- that adds a mutable table must grant UPDATE and DELETE explicitly.
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE auction_owner IN SCHEMA %s GRANT SELECT, INSERT ON TABLES TO auction_app', s);
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE auction_owner IN SCHEMA %s GRANT USAGE, SELECT ON SEQUENCES TO auction_app', s);
END
$grants$;
