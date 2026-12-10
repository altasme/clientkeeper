-- 2026-12-10: accept a proposal without a signature (clientkeeper CLAUDE.md §41).
--
-- Some clients pay directly without signing. Staff (owner/admin) can mark
-- a published proposal as accepted; these columns record who, when and why.
-- No proposal_signatures row is written for it, so it is never mistaken
-- for a signature.
--
-- CANONICAL COPY: clienthub's d1/schema.sql. Add the three columns to the
-- proposals table there too.
--
-- Run ONCE against the shared production D1, e.g.
--   wrangler d1 execute <db-name> --remote --file=docs/migrations/2026-12-10-proposal-signature-override.sql
-- APPLIED to production altaventures_db on 2026-12-10.
-- Plain ADD COLUMNs: no table rebuild, existing rows get NULL. If one line
-- fails with "duplicate column name", that column is already there.
-- The code tolerates these columns being absent until this runs, except
-- the new "Accept without signature" action itself, which needs them.

ALTER TABLE proposals ADD COLUMN signature_override_at TEXT;
ALTER TABLE proposals ADD COLUMN signature_override_by TEXT REFERENCES users(id);
ALTER TABLE proposals ADD COLUMN signature_override_reason TEXT;
