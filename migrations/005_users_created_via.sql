-- Rev 5 (SEC-088): how an account came to exist, so the invite page can say "This buyer created their
-- own account." Additive. Grants: auction_app already has table-level privileges on users (003); nothing
-- is widened here. Existing sellers who accepted an invite are marked 'invite'; everything else is
-- 'operator' (seed-buyer, demo-seed, operator scripts).
ALTER TABLE users ADD COLUMN created_via text NOT NULL DEFAULT 'operator'
  CONSTRAINT users_created_via_check CHECK (created_via IN ('operator', 'invite', 'signup'));

UPDATE users SET created_via = 'invite'
  WHERE role = 'seller' AND EXISTS (SELECT 1 FROM invitations i WHERE i.seller_id = users.id);
