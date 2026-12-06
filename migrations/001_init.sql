-- Schema for ARCHITECTURE section 4. Money is bigint paise (1 .. 10^13); times come from the DB clock (SEC-022).
-- Personal data is limited to the PRD NFR-05 fields (SEC-051).

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) <= 254),
  password_hash text NOT NULL CHECK (password_hash LIKE '$argon2id$%'),
  role          text NOT NULL CHECK (role IN ('buyer', 'seller')),
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Layout required by connect-pg-simple (configure it with tableName 'sessions').
CREATE TABLE sessions (
  sid    varchar PRIMARY KEY,
  sess   json NOT NULL,
  expire timestamp(6) NOT NULL
);
CREATE INDEX sessions_expire_idx ON sessions (expire);

CREATE TABLE seller_profiles (
  seller_id     uuid NOT NULL REFERENCES users (id),
  buyer_id      uuid NOT NULL REFERENCES users (id),
  company_name  text NOT NULL CHECK (length(company_name) BETWEEN 1 AND 200),
  gstin         text NOT NULL CHECK (length(gstin) = 15),
  contact_name  text NOT NULL CHECK (length(contact_name) BETWEEN 1 AND 100),
  contact_phone text NOT NULL CHECK (length(contact_phone) BETWEEN 1 AND 15),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reject_reason text CHECK (length(reject_reason) BETWEEN 10 AND 500),
  updated_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (seller_id, buyer_id)
);

CREATE TABLE auctions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  buyer_id          uuid NOT NULL REFERENCES users (id),
  product           text NOT NULL CHECK (length(product) BETWEEN 1 AND 200),
  qty               integer NOT NULL CHECK (qty BETWEEN 1 AND 1000000000),
  unit              text NOT NULL CHECK (length(unit) BETWEEN 1 AND 30),
  delivery_terms    text NOT NULL CHECK (length(delivery_terms) BETWEEN 1 AND 1000),
  ceiling_paise     bigint NOT NULL CHECK (ceiling_paise BETWEEN 1 AND 10000000000000),
  reserve_paise     bigint CHECK (reserve_paise BETWEEN 1 AND 10000000000000),
  step_paise        bigint NOT NULL CHECK (step_paise BETWEEN 1 AND 10000000000000),
  start_at          timestamptz NOT NULL,
  duration_min      integer NOT NULL CHECK (duration_min BETWEEN 1 AND 10080),
  end_at            timestamptz NOT NULL,
  ext_count         integer NOT NULL DEFAULT 0 CHECK (ext_count BETWEEN 0 AND 10),
  state             text NOT NULL DEFAULT 'draft' CHECK (state IN
                      ('draft', 'scheduled', 'live', 'closed', 'cancelled', 'awarded', 'no_bids', 'reserve_not_met')),
  seq               bigint NOT NULL DEFAULT 0,
  l1_bid_id         uuid,  -- FK added below
  closed_at         timestamptz,
  cancel_reason     text CHECK (length(cancel_reason) BETWEEN 10 AND 500),
  override_deadline timestamptz,
  overridden        boolean NOT NULL DEFAULT false,
  current_award_id  uuid,  -- FK added below
  tc_version        text NOT NULL CHECK (length(tc_version) BETWEEN 1 AND 40),
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (reserve_paise <= ceiling_paise),
  CHECK (end_at > start_at)
);
CREATE INDEX auctions_state_end_idx ON auctions (state, end_at);
CREATE INDEX auctions_state_start_idx ON auctions (state, start_at);

CREATE TABLE invitations (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auction_id          uuid NOT NULL REFERENCES auctions (id),
  seller_id           uuid REFERENCES users (id),
  token_hash          text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),  -- SHA-256 hex only (SEC-008)
  expires_at          timestamptz NOT NULL,
  used_at             timestamptz,
  rules_accepted_at   timestamptz,
  tc_version_accepted text,
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (auction_id, seller_id)
);
CREATE INDEX invitations_auction_idx ON invitations (auction_id);

CREATE TABLE bids (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auction_id   uuid NOT NULL REFERENCES auctions (id),
  seller_id    uuid NOT NULL REFERENCES users (id),
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 10000000000000),
  seq          bigint NOT NULL,
  request_id   uuid NOT NULL UNIQUE,
  accepted_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (auction_id, seq)
);
CREATE INDEX bids_auction_amount_idx ON bids (auction_id, amount_paise, seq);

-- Mutable cache of each seller's lowest bid. Ranking: ORDER BY best_paise, best_seq (AR-4).
CREATE TABLE participants (
  auction_id  uuid NOT NULL REFERENCES auctions (id),
  seller_id   uuid NOT NULL REFERENCES users (id),
  best_bid_id uuid NOT NULL REFERENCES bids (id),
  best_paise  bigint NOT NULL CHECK (best_paise BETWEEN 1 AND 10000000000000),
  best_seq    bigint NOT NULL,
  PRIMARY KEY (auction_id, seller_id)
);

CREATE TABLE bid_requests (
  request_id uuid PRIMARY KEY,
  auction_id uuid NOT NULL REFERENCES auctions (id),
  seller_id  uuid NOT NULL REFERENCES users (id),
  outcome    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE awards (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auction_id    uuid NOT NULL REFERENCES auctions (id),
  seller_id     uuid NOT NULL REFERENCES users (id),
  amount_paise  bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 10000000000000),
  kind          text NOT NULL CHECK (kind IN ('auto', 'override')),
  reason        text CHECK (length(reason) BETWEEN 10 AND 500),
  actor_user_id uuid REFERENCES users (id),  -- null = system
  tc_version    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  prev_award_id uuid REFERENCES awards (id),
  UNIQUE (auction_id, kind),  -- one automatic award and at most one override
  CHECK (kind = 'auto' OR (reason IS NOT NULL AND actor_user_id IS NOT NULL AND prev_award_id IS NOT NULL))
);

ALTER TABLE auctions
  ADD FOREIGN KEY (l1_bid_id) REFERENCES bids (id),
  ADD FOREIGN KEY (current_award_id) REFERENCES awards (id);

CREATE TABLE audit_events (
  id            bigserial PRIMARY KEY,
  auction_id    uuid REFERENCES auctions (id),
  actor_user_id uuid REFERENCES users (id),
  type          text NOT NULL,
  data          jsonb NOT NULL DEFAULT '{}',
  ip            inet,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Insert-only tables (SEC-020). Statement-level, so even a statement matching no rows fails.
CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed: table is insert-only', TG_OP, TG_TABLE_NAME;
END $$;

CREATE TRIGGER bids_insert_only BEFORE UPDATE OR DELETE OR TRUNCATE ON bids
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
CREATE TRIGGER bid_requests_insert_only BEFORE UPDATE OR DELETE OR TRUNCATE ON bid_requests
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
CREATE TRIGGER awards_insert_only BEFORE UPDATE OR DELETE OR TRUNCATE ON awards
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
CREATE TRIGGER audit_events_insert_only BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- An approved seller profile is locked (ARCHITECTURE section 4).
CREATE FUNCTION forbid_approved_profile_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'approved seller profile is locked';
END $$;

CREATE TRIGGER seller_profiles_locked BEFORE UPDATE ON seller_profiles
  FOR EACH ROW WHEN (OLD.status = 'approved') EXECUTE FUNCTION forbid_approved_profile_update();
