-- 2026-12-09: Purelymail replaces Z.com as the email host, managed from
-- ClientKeeper with several Purelymail accounts (clientkeeper CLAUDE.md §39, §40).
--
-- 1. email_provider_accounts (new): Purelymail accounts and their API tokens
--    (encrypted under the MAIL_CREDENTIALS_KEY secret).
-- 2. mail_account_credentials (new, @altasme/webmail-kit's table): each
--    mailbox's login (a Purelymail app password), encrypted the same way.
-- 3. email_services rebuilt: provider CHECK gains 'purelymail' (new
--    default) and a provider_account_id column links it to its account.
-- 4. email_mailboxes rebuilt: inbound_source CHECK gains 'imap_poll_sync'
--    (new default).
-- SQLite can't alter a CHECK in place, so 3 and 4 create the new table,
-- copy every row, drop the old one and rename. Step 5 then moves existing
-- Z.com records to Purelymail.
--
-- CANONICAL COPY: clienthub's d1/schema.sql. This session could not write to
-- clienthub, so the four CREATE TABLE statements below (and their indexes)
-- must also be reflected there. They are byte-identical to
-- tests/emailServices/schema.fixture.sql, which the drift guard compares;
-- mail_account_credentials also belongs in the webmail block there.
--
-- APPLIED to production altaventures_db on 2026-12-10 (Time Travel restore
-- point taken first: bookmark 00000231-00000000-0000513d-999e513f4230f692e8d05f6907b673d4).
--
-- To run it elsewhere: send the whole file as ONE statement batch through
-- D1's query path, e.g.
--   wrangler d1 execute <db-name> --remote --command "$(cat docs/migrations/2026-12-09-purelymail-provider.sql)"
-- NOT with --file. --file uploads through D1's import path, which ignores
-- PRAGMA defer_foreign_keys, so dropping the referenced email_services table
-- fails with "FOREIGN KEY constraint failed" (D1 rolls back cleanly). Seen
-- on production 2026-12-10. On the query path defer_foreign_keys lets the
-- referenced tables be swapped inside one transaction; children keep
-- referencing the names email_services / email_mailboxes.
-- Back up first with Time Travel: `wrangler d1 export` refuses this database
-- because of the mail_messages_fts (FTS5) virtual table.
--
-- 5. Every existing 'zcom' service becomes 'purelymail', and every
--    'zcom_poll_sync' mailbox becomes 'imap_poll_sync' (the operator's
--    decision, 2026-12-10: all clients move to Purelymail). Each moved
--    service then needs a hosting account chosen in ClientKeeper, and each
--    existing mailbox a login (Create login), before it can send or sync.

PRAGMA defer_foreign_keys = true;

CREATE TABLE IF NOT EXISTS email_provider_accounts (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('purelymail')),
  name TEXT NOT NULL,
  api_token_ciphertext TEXT NOT NULL,
  api_token_hint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  last_checked_at TEXT,
  last_check_error TEXT,
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_provider_accounts_name ON email_provider_accounts(provider, name);

CREATE TABLE IF NOT EXISTS mail_account_credentials (
  account_id TEXT PRIMARY KEY REFERENCES mail_accounts(id),
  username TEXT NOT NULL,                    -- stored lowercased
  secret_ciphertext TEXT NOT NULL,
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL,
  smtp_security TEXT NOT NULL CHECK (smtp_security IN ('tls', 'starttls')),
  imap_host TEXT,
  imap_port INTEGER,
  issued_by TEXT,
  external_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE email_services_new (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES clients(id),
  provider TEXT NOT NULL DEFAULT 'purelymail' CHECK (provider IN ('zcom', 'purelymail')),
  provider_account_id TEXT REFERENCES email_provider_accounts(id), -- which Purelymail account serves it; NULL = none chosen yet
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
INSERT INTO email_services_new (
  id,
  client_id,
  provider,
  provider_service_id,
  plan_id,
  plan_name_snapshot,
  included_mailboxes,
  storage_quota_mb,
  price_php,
  additional_mailbox_price_php,
  status,
  status_reason,
  starts_at,
  expires_at,
  provider_status,
  storage_used_mb,
  sync_status,
  last_sync_at,
  last_sync_error,
  internal_notes,
  created_by,
  decommissioned_at,
  created_at,
  updated_at
) SELECT
  id,
  client_id,
  provider,
  provider_service_id,
  plan_id,
  plan_name_snapshot,
  included_mailboxes,
  storage_quota_mb,
  price_php,
  additional_mailbox_price_php,
  status,
  status_reason,
  starts_at,
  expires_at,
  provider_status,
  storage_used_mb,
  sync_status,
  last_sync_at,
  last_sync_error,
  internal_notes,
  created_by,
  decommissioned_at,
  created_at,
  updated_at
FROM email_services;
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
INSERT INTO email_mailboxes_new (
  id,
  service_id,
  domain_id,
  local_part,
  address,
  is_primary,
  status,
  inbound_source,
  provider_service_id,
  provider_mailbox_id,
  mail_account_id,
  failure_code,
  last_error,
  idempotency_key,
  reserved_until,
  created_by,
  created_by_type,
  provisioned_at,
  deleted_at,
  last_synced_at,
  created_at,
  updated_at
) SELECT
  id,
  service_id,
  domain_id,
  local_part,
  address,
  is_primary,
  status,
  inbound_source,
  provider_service_id,
  provider_mailbox_id,
  mail_account_id,
  failure_code,
  last_error,
  idempotency_key,
  reserved_until,
  created_by,
  created_by_type,
  provisioned_at,
  deleted_at,
  last_synced_at,
  created_at,
  updated_at
FROM email_mailboxes;
DROP TABLE email_mailboxes;
ALTER TABLE email_mailboxes_new RENAME TO email_mailboxes;
CREATE INDEX IF NOT EXISTS idx_email_mailboxes_service_status ON email_mailboxes(service_id, status);
CREATE INDEX IF NOT EXISTS idx_email_mailboxes_domain_id ON email_mailboxes(domain_id);
CREATE INDEX IF NOT EXISTS idx_email_mailboxes_mail_account_id ON email_mailboxes(mail_account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_mailboxes_live_address ON email_mailboxes(address) WHERE status NOT IN ('deleted', 'discarded');
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_mailboxes_live_primary ON email_mailboxes(service_id) WHERE is_primary = 1 AND status NOT IN ('failed', 'deleted', 'discarded');

-- 5. All existing services move to Purelymail.
UPDATE email_services SET provider = 'purelymail' WHERE provider = 'zcom';
UPDATE email_mailboxes SET inbound_source = 'imap_poll_sync' WHERE inbound_source = 'zcom_poll_sync';

PRAGMA defer_foreign_keys = false;
