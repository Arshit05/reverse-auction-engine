-- T17 (UX-03): buyer-chosen label per invite link and revoke. Tokens stay hashed (SEC-008).
-- A link can be revoked only while unused, so a revoked link never has a seller.
ALTER TABLE invitations
  ADD COLUMN label      text CHECK (label IS NULL OR char_length(label) BETWEEN 1 AND 60),
  ADD COLUMN revoked_at timestamptz,
  ADD CONSTRAINT invitations_revoked_unused CHECK (revoked_at IS NULL OR used_at IS NULL);
