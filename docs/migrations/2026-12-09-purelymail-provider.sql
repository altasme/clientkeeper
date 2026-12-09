-- 2026-12-09: Purelymail replaces Z.com as the email host (clientkeeper CLAUDE.md §39).
--
-- Two CHECK constraints only allowed Z.com:
--   email_services.provider          IN ('zcom')                         -> + 'purelymail' (now the default)
--   email_mailboxes.inbound_source   IN (..., 'zcom_poll_sync')          -> + 'imap_poll_sync' (now the default)
-- SQLite can't alter a CHECK in place, so both tables are rebuilt: create
-- the new table, copy every row (same column order), drop the old one,
-- rename. No data changes; existing 'zcom' rows stay 'zcom'.
--
-- CANONICAL COPY: clienthub's d1/schema.sql. This session could not write to
-- clienthub, so the two CREATE TABLE statements below must also be pasted
-- over the matching ones there (they are byte-identical to the updated
-- tests/emailServices/schema.fixture.sql, which the drift guard compares).
--
-- Run ONCE against the shared production D1, e.g.
--   wrangler d1 execute <db-name> --remote --file=docs/migrations/2026-12-09-purelymail-provider.sql
-- Take a backup first (wrangler d1 export / Time Travel). defer_foreign_keys
-- lets the referenced tables be swapped inside one transaction; children
-- keep referencing the names email_services / email_mailboxes.
--
-- Optional, afterwards, only if every existing service really moved to
-- Purelymail (check first: SELECT id, provider FROM email_services;):
--   UPDATE email_services SET provider = 'purelymail' WHERE provider = 'zcom';
--   UPDATE email_mailboxes SET inbound_source = 'imap_poll_sync' WHERE inbound_source = 'zcom_poll_sync';

PRAGMA defer_foreign_keys = true;

CREATE TABLE email_services_new (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id),
  provider TEXT NOT NULL DEFAULT 'purelymail' CHECK (provider IN ('zcom', 'purelymail')),
  provider_service_id TEXT,
  plan_id TEXT REFERENCES email_plans(id),
  plan_name_snapshot TEXT,
  included_mailboxes INTEGER NOT NULL DEFAULT 0 CHECK (included_mailboxes >= 0),
  storage_quota_mb INTEGER,
  price_php INTEGER,
  additional_mailbox_price_php INTEGER,
  status TEXT NOT NULL DEFAULT 'pending_setup' CHECK (status IN ('pending_setup', 'active', 'suspended', 'expired', 'cancelled', 'provisioning_error')),
  status_reason TEXT,
  starts_at TEXT,
  expires_at TEXT,
  -- Provider-reported data, NULL until a real provider sync has run.
  provider_status TEXT,
  storage_used_mb INTEGER,
  sync_status TEXT NOT NULL DEFAULT 'never' CHECK (sync_status IN ('never', 'ok', 'discrepancies', 'error')),
  last_sync_at TEXT,
  last_sync_error TEXT,
  internal_notes TEXT,
  created_by TEXT REFERENCES users(id),
  decommissioned_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO email_services_new SELECT * FROM email_services;
DROP TABLE email_services;
ALTER TABLE email_services_new RENAME TO email_services;
CREATE INDEX IF NOT EXISTS idx_email_services_client_id ON email_services(client_id);
CREATE INDEX IF NOT EXISTS idx_email_services_plan_id ON email_services(plan_id);
CREATE INDEX IF NOT EXISTS idx_email_services_status ON email_services(status);

CREATE TABLE email_mailboxes_new (
  id TEXT PRIMARY KEY,
  service_id TEXT NOT NULL REFERENCES email_services(id),
  domain_id TEXT NOT NULL REFERENCES email_domains(id),
  local_part TEXT NOT NULL,
  address TEXT NOT NULL,                     -- local_part@domain, lowercased
  is_primary INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'provisioning', 'active', 'failed', 'needs_review', 'deleting', 'deleted', 'discarded')),
  inbound_source TEXT NOT NULL DEFAULT 'imap_poll_sync' CHECK (inbound_source IN ('cloudflare_email_routing', 'zcom_poll_sync', 'imap_poll_sync')),
  provider_service_id TEXT,
  provider_mailbox_id TEXT,
  mail_account_id TEXT REFERENCES mail_accounts(id),
  failure_code TEXT,                         -- normalized provider error code of the last failure
  last_error TEXT,                           -- redacted, human-readable
  idempotency_key TEXT UNIQUE,
  reserved_until TEXT,
  created_by TEXT,                           -- users.id or clients.id, see created_by_type
  created_by_type TEXT NOT NULL DEFAULT 'staff' CHECK (created_by_type IN ('staff', 'client', 'system')),
  provisioned_at TEXT,
  deleted_at TEXT,
  last_synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO email_mailboxes_new SELECT * FROM email_mailboxes;
DROP TABLE email_mailboxes;
ALTER TABLE email_mailboxes_new RENAME TO email_mailboxes;
CREATE INDEX IF NOT EXISTS idx_email_mailboxes_service_status ON email_mailboxes(service_id, status);
CREATE INDEX IF NOT EXISTS idx_email_mailboxes_domain_id ON email_mailboxes(domain_id);
CREATE INDEX IF NOT EXISTS idx_email_mailboxes_mail_account_id ON email_mailboxes(mail_account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_mailboxes_live_address ON email_mailboxes(address) WHERE status NOT IN ('deleted', 'discarded');
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_mailboxes_live_primary ON email_mailboxes(service_id) WHERE is_primary = 1 AND status NOT IN ('failed', 'deleted', 'discarded');

PRAGMA defer_foreign_keys = false;
