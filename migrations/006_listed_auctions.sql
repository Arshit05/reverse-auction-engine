-- Rev 9 (ARCHITECTURE 16.3; FR-73..FR-79; SEC-096..SEC-101): listed auctions, the waiting state,
-- join requests and notifications, plus the buyer display-name unique index moved forward from W01.
-- Additive: existing auctions become 'private' and existing invitations 'link'. Run by auction_owner.

-- Auctions: visibility and the waiting state (Listed only).
ALTER TABLE auctions ADD COLUMN visibility text NOT NULL DEFAULT 'private'
  CONSTRAINT auctions_visibility_check CHECK (visibility IN ('private', 'listed'));
ALTER TABLE auctions DROP CONSTRAINT auctions_state_check; -- auto-named in 001
ALTER TABLE auctions ADD CONSTRAINT auctions_state_check CHECK (state IN
  ('draft', 'scheduled', 'live', 'waiting', 'closed', 'cancelled', 'awarded', 'no_bids', 'reserve_not_met'));
ALTER TABLE auctions ADD CONSTRAINT auctions_waiting_listed CHECK (state <> 'waiting' OR visibility = 'listed');

-- Visibility is frozen after publish (FR-73, SEC-096): defence in depth behind the draft-only PATCH.
CREATE FUNCTION forbid_visibility_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'visibility cannot change after publish';
END $$;
CREATE TRIGGER auctions_visibility_locked BEFORE UPDATE OF visibility ON auctions FOR EACH ROW
  WHEN (OLD.state <> 'draft' AND NEW.visibility IS DISTINCT FROM OLD.visibility)
  EXECUTE FUNCTION forbid_visibility_change();
CREATE INDEX auctions_listing_idx ON auctions (start_at) WHERE visibility = 'listed' AND state = 'scheduled';

-- Invitations: an approved join request becomes an accepted invitation with no token (SEC-098).
ALTER TABLE invitations ADD COLUMN kind text NOT NULL DEFAULT 'link'
  CONSTRAINT invitations_kind_check CHECK (kind IN ('link', 'request'));
ALTER TABLE invitations ALTER COLUMN token_hash DROP NOT NULL;
ALTER TABLE invitations ADD CONSTRAINT invitations_token_kind CHECK ((kind = 'link') = (token_hash IS NOT NULL));
ALTER TABLE invitations ADD CONSTRAINT invitations_request_used
  CHECK (kind <> 'request' OR (seller_id IS NOT NULL AND used_at IS NOT NULL));

-- Join requests: per-request copy of the company details; decisions are final (SEC-097, SEC-099).
CREATE TABLE join_requests (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auction_id    uuid NOT NULL REFERENCES auctions (id),
  seller_id     uuid NOT NULL REFERENCES users (id),
  company_name  text NOT NULL CHECK (length(company_name) BETWEEN 1 AND 200),
  gstin         text NOT NULL CHECK (length(gstin) = 15),
  contact_name  text NOT NULL CHECK (length(contact_name) BETWEEN 1 AND 100),
  contact_phone text NOT NULL CHECK (length(contact_phone) BETWEEN 1 AND 15),
  status        text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected', 'lapsed')),
  reject_reason text CHECK (length(reject_reason) BETWEEN 10 AND 500),
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at    timestamptz,
  decided_by    uuid REFERENCES users (id), -- NULL = system (lapsed)
  UNIQUE (auction_id, seller_id),           -- one request per seller per auction, ever (FR-76)
  CONSTRAINT join_requests_reason_rejected CHECK ((status = 'rejected') = (reject_reason IS NOT NULL)),
  CONSTRAINT join_requests_decided_at CHECK ((status = 'requested') = (decided_at IS NULL))
);
CREATE INDEX join_requests_seller_idx ON join_requests (seller_id, created_at DESC);

CREATE FUNCTION forbid_decided_request_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'join request decision is final';
END $$;
CREATE TRIGGER join_requests_final BEFORE UPDATE ON join_requests FOR EACH ROW
  WHEN (OLD.status <> 'requested') EXECUTE FUNCTION forbid_decided_request_update();

-- Notifications: one row per user and event; no free text (SEC-101, SEC-102).
CREATE TABLE notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users (id),
  type       text NOT NULL CHECK (type IN ('join_request_received', 'join_request_approved', 'join_request_rejected',
               'join_request_lapsed', 'auction_waiting', 'auction_rescheduled', 'auction_cancelled')),
  auction_id uuid NOT NULL REFERENCES auctions (id),
  params     jsonb NOT NULL DEFAULT '{}' CHECK (octet_length(params::text) <= 1024),
  dedupe_key text NOT NULL CHECK (length(dedupe_key) <= 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  read_at    timestamptz,
  UNIQUE (user_id, dedupe_key) -- no duplicate notice, even on retry
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC, id);
CREATE INDEX notifications_unread_idx ON notifications (user_id) WHERE read_at IS NULL;

-- FR-74 / FR-72 business name, moved forward from W01. Fails loudly if existing buyers share a name:
-- the operator fixes the data with seed-buyer --display-name, then re-runs.
CREATE UNIQUE INDEX users_buyer_display_name_uq
  ON users (lower(regexp_replace(btrim(display_name), '\s+', ' ', 'g')))
  WHERE role = 'buyer' AND display_name IS NOT NULL;

-- Grants. 003's default privileges already gave auction_app SELECT, INSERT on the new tables.
-- Column-level UPDATE only; no DELETE on either table. Other grants unchanged.
GRANT UPDATE (status, reject_reason, decided_at, decided_by) ON join_requests TO auction_app;
GRANT UPDATE (read_at) ON notifications TO auction_app;
