-- CR-3: buyer business name shown on the public invite page (SEC-008 note: intentionally public to link
-- holders). Operator-set only (seed-buyer). Additive. Grants: auction_app already has table-level
-- SELECT/INSERT/UPDATE/DELETE on users (003), which cover the new column; nothing is widened here.
ALTER TABLE users ADD COLUMN display_name text NULL
  CONSTRAINT users_display_name_length CHECK (char_length(display_name) BETWEEN 1 AND 80);
