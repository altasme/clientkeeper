// Hosting-provider accounts (CLAUDE.md §40).
//
// Altaventures may run several Purelymail accounts. Each one is a row in
// email_provider_accounts, added by staff under Email Services -> Hosting
// accounts with its API token. Each email service is tied to one account
// (email_services.provider_account_id), and every provider call for that
// service is made with that account's token, through providerForService().
//
// Tokens:
//   - stored encrypted (webmail-kit encryptSecret: AES-256-GCM under the
//     MAIL_CREDENTIALS_KEY secret, bound to "email_provider_accounts:<id>"),
//     so a database dump alone doesn't reveal them;
//   - verified against Purelymail (checkAccountCredit) before being saved;
//   - never returned by any endpoint: only the last 4 characters (hint);
//   - replaced, never read back, when staff rotate one.
// Every change is audited in audit_log (entity_type 'email_provider_account'),
// without the token.

import { decryptSecret, encryptSecret } from "@altasme/webmail-kit/credentials";
import type { EngineResult, ServiceRow } from "./engine";
import type { Actor } from "./logs";
import { callProvider, getEmailProvider, type EmailHostingProvider, type ProviderName } from "./provider";

export interface AccountsEnv {
  DB?: D1Database;
  MAIL_CREDENTIALS_KEY?: string;
}

export interface ProviderAccountRow {
  id: string;
  provider: "purelymail";
  name: string;
  api_token_ciphertext: string;
  api_token_hint: string;
  status: "active" | "disabled";
  last_checked_at: string | null;
  last_check_error: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

// Lets tests (and nothing else) swap the adapter used for token checks.
export type ProviderFactory = (provider: ProviderName, account: { apiToken: string; accountName: string }) => EmailHostingProvider;
const defaultFactory: ProviderFactory = (provider, account) => getEmailProvider(provider, account);

const nowIso = () => new Date().toISOString();
const tokenContext = (id: string) => `email_provider_accounts:${id}`;

function fail(status: number, code: string, error: string): { ok: false; status: number; code: string; error: string } {
  return { ok: false, status, code, error };
}

export function normalizeAccountName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().replace(/\s+/g, " ");
  return v.length >= 1 && v.length <= 80 ? v : null;
}

export function normalizeApiToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return v.length >= 8 && v.length <= 500 && !/\s/.test(v) ? v : null;
}

const hint = (token: string) => token.slice(-4);

function auditAccount(db: D1Database, actor: Actor, action: string, id: string, before: unknown, after: unknown, now: string): D1PreparedStatement {
  return db
    .prepare(`INSERT INTO audit_log (id, actor_id, action, entity_type, entity_id, before, after, reason, created_at) VALUES (?, ?, ?, 'email_provider_account', ?, ?, ?, NULL, ?)`)
    .bind(crypto.randomUUID(), actor.id ?? "system", action, id, before === null ? null : JSON.stringify(before), after === null ? null : JSON.stringify(after), now);
}

export async function loadProviderAccount(db: D1Database, id: string): Promise<ProviderAccountRow | null> {
  return db.prepare(`SELECT * FROM email_provider_accounts WHERE id = ?`).bind(id).first<ProviderAccountRow>();
}

async function decryptToken(env: AccountsEnv, row: ProviderAccountRow): Promise<string> {
  return decryptSecret(env.MAIL_CREDENTIALS_KEY, row.api_token_ciphertext, tokenContext(row.id));
}

/** The adapter for one hosting account, or the placeholder with the reason it can't be used. */
export async function providerForAccount(db: D1Database, env: AccountsEnv, accountId: string | null, factory: ProviderFactory = defaultFactory): Promise<EmailHostingProvider> {
  if (!accountId) return getEmailProvider("purelymail", null, "No Purelymail hosting account is chosen for this service. Pick one on the service page (Email Services -> Hosting accounts to add one). Nothing was sent to any provider.");
  const row = await loadProviderAccount(db, accountId);
  if (!row) return getEmailProvider("purelymail", null, "This service's hosting account no longer exists. Pick another one. Nothing was sent to any provider.");
  if (row.status !== "active") return getEmailProvider(row.provider, null, `Hosting account "${row.name}" is disabled. Enable it or pick another one. Nothing was sent to any provider.`);
  let apiToken: string;
  try {
    apiToken = await decryptToken(env, row);
  } catch {
    return getEmailProvider(row.provider, null, `Hosting account "${row.name}"'s API token can't be read (is MAIL_CREDENTIALS_KEY set, and the same one it was saved with?). Re-enter the token. Nothing was sent to any provider.`);
  }
  return factory(row.provider, { apiToken, accountName: row.name });
}

/** The adapter every route and job uses for a service. */
export async function providerForService(db: D1Database, env: AccountsEnv, service: Pick<ServiceRow, "provider" | "provider_account_id">, factory: ProviderFactory = defaultFactory): Promise<EmailHostingProvider> {
  if (service.provider !== "purelymail") return getEmailProvider(service.provider);
  return providerForAccount(db, env, service.provider_account_id, factory);
}

async function verifyToken(provider: ProviderName, name: string, apiToken: string, factory: ProviderFactory): Promise<{ ok: true; detail: string } | { ok: false; error: string }> {
  const { result } = await callProvider(() => factory(provider, { apiToken, accountName: name }).checkAccount());
  if (result.ok) return { ok: true, detail: result.value.detail };
  return { ok: false, error: `Purelymail didn't accept that token: ${result.error.message}` };
}

export interface ProviderAccountView {
  id: string;
  provider: string;
  name: string;
  tokenHint: string;
  status: string;
  lastCheckedAt: string | null;
  lastCheckError: string | null;
  serviceCount: number;
  liveMailboxCount: number;
  createdAt: string;
  updatedAt: string;
}

export async function listProviderAccounts(db: D1Database): Promise<ProviderAccountView[]> {
  const rows = await db
    .prepare(
      `SELECT a.*,
         (SELECT COUNT(*) FROM email_services s WHERE s.provider_account_id = a.id AND s.status <> 'cancelled') AS service_count,
         (SELECT COUNT(*) FROM email_mailboxes m JOIN email_services s ON s.id = m.service_id
            WHERE s.provider_account_id = a.id AND m.status IN ('active', 'provisioning', 'needs_review', 'deleting')) AS live_mailbox_count
       FROM email_provider_accounts a ORDER BY a.status ASC, a.name ASC`
    )
    .all<ProviderAccountRow & { service_count: number; live_mailbox_count: number }>();
  return rows.results.map(serializeAccount);
}

function serializeAccount(r: ProviderAccountRow & { service_count?: number; live_mailbox_count?: number }): ProviderAccountView {
  return {
    id: r.id,
    provider: r.provider,
    name: r.name,
    tokenHint: r.api_token_hint,
    status: r.status,
    lastCheckedAt: r.last_checked_at,
    lastCheckError: r.last_check_error,
    serviceCount: r.service_count ?? 0,
    liveMailboxCount: r.live_mailbox_count ?? 0,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function createProviderAccount(
  db: D1Database,
  env: AccountsEnv,
  input: { name: unknown; apiToken: unknown; actor: Actor; now?: string },
  factory: ProviderFactory = defaultFactory
): Promise<EngineResult<{ account: ProviderAccountView; check: string }>> {
  const now = input.now ?? nowIso();
  if (input.actor.type !== "staff") return fail(403, "staff_only", "Only staff can add hosting accounts.");
  const name = normalizeAccountName(input.name);
  if (!name) return fail(400, "invalid_name", "Give the account a name (up to 80 characters).");
  const apiToken = normalizeApiToken(input.apiToken);
  if (!apiToken) return fail(400, "invalid_token", "Paste the account's Purelymail API token.");
  if (!env.MAIL_CREDENTIALS_KEY) return fail(503, "no_credentials_key", "MAIL_CREDENTIALS_KEY isn't set on this deployment, so the token can't be stored safely.");
  const taken = await db.prepare(`SELECT 1 AS hit FROM email_provider_accounts WHERE provider = 'purelymail' AND name = ?`).bind(name).first();
  if (taken) return fail(409, "name_taken", "Another hosting account already has that name.");

  const check = await verifyToken("purelymail", name, apiToken, factory);
  if (!check.ok) return fail(400, "token_rejected", check.error);

  const id = crypto.randomUUID();
  const ciphertext = await encryptSecret(env.MAIL_CREDENTIALS_KEY, apiToken, tokenContext(id));
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO email_provider_accounts (id, provider, name, api_token_ciphertext, api_token_hint, status, last_checked_at, last_check_error, created_by, created_at, updated_at)
           VALUES (?, 'purelymail', ?, ?, ?, 'active', ?, NULL, ?, ?, ?)`
        )
        .bind(id, name, ciphertext, hint(apiToken), now, input.actor.id, now, now),
      auditAccount(db, input.actor, "provider_account_created", id, null, { name, provider: "purelymail", tokenHint: hint(apiToken) }, now),
    ]);
  } catch (err) {
    if (String(err instanceof Error ? err.message : err).includes("UNIQUE")) return fail(409, "name_taken", "Another hosting account already has that name.");
    throw err;
  }
  return { ok: true, value: { account: serializeAccount((await loadProviderAccount(db, id))!), check: check.detail } };
}

export async function updateProviderAccount(
  db: D1Database,
  env: AccountsEnv,
  input: { id: string; name?: unknown; apiToken?: unknown; status?: unknown; actor: Actor; now?: string },
  factory: ProviderFactory = defaultFactory
): Promise<EngineResult<{ account: ProviderAccountView }>> {
  const now = input.now ?? nowIso();
  if (input.actor.type !== "staff") return fail(403, "staff_only", "Only staff can change hosting accounts.");
  const before = await loadProviderAccount(db, input.id);
  if (!before) return fail(404, "account_not_found", "Hosting account not found.");

  let name = before.name;
  if (input.name !== undefined) {
    const n = normalizeAccountName(input.name);
    if (!n) return fail(400, "invalid_name", "Give the account a name (up to 80 characters).");
    name = n;
  }
  let status = before.status;
  if (input.status !== undefined) {
    if (input.status !== "active" && input.status !== "disabled") return fail(400, "invalid_status", "Status must be active or disabled.");
    status = input.status;
  }
  let ciphertext = before.api_token_ciphertext;
  let tokenHint = before.api_token_hint;
  let checkedAt = before.last_checked_at;
  let checkError = before.last_check_error;
  if (input.apiToken !== undefined) {
    const apiToken = normalizeApiToken(input.apiToken);
    if (!apiToken) return fail(400, "invalid_token", "Paste the account's Purelymail API token.");
    if (!env.MAIL_CREDENTIALS_KEY) return fail(503, "no_credentials_key", "MAIL_CREDENTIALS_KEY isn't set on this deployment, so the token can't be stored safely.");
    const check = await verifyToken(before.provider, name, apiToken, factory);
    if (!check.ok) return fail(400, "token_rejected", check.error);
    ciphertext = await encryptSecret(env.MAIL_CREDENTIALS_KEY, apiToken, tokenContext(before.id));
    tokenHint = hint(apiToken);
    checkedAt = now;
    checkError = null;
  }
  if (name === before.name && status === before.status && ciphertext === before.api_token_ciphertext) return fail(400, "nothing_to_update", "Nothing to update.");

  try {
    await db.batch([
      db
        .prepare(`UPDATE email_provider_accounts SET name = ?, status = ?, api_token_ciphertext = ?, api_token_hint = ?, last_checked_at = ?, last_check_error = ?, updated_at = ? WHERE id = ?`)
        .bind(name, status, ciphertext, tokenHint, checkedAt, checkError, now, before.id),
      auditAccount(
        db,
        input.actor,
        "provider_account_updated",
        before.id,
        { name: before.name, status: before.status, tokenHint: before.api_token_hint },
        { name, status, tokenHint, tokenReplaced: ciphertext !== before.api_token_ciphertext },
        now
      ),
    ]);
  } catch (err) {
    if (String(err instanceof Error ? err.message : err).includes("UNIQUE")) return fail(409, "name_taken", "Another hosting account already has that name.");
    throw err;
  }
  return { ok: true, value: { account: serializeAccount((await loadProviderAccount(db, before.id))!) } };
}

/** Re-checks a stored token against Purelymail and records the result. */
export async function checkProviderAccount(db: D1Database, env: AccountsEnv, id: string, factory: ProviderFactory = defaultFactory, now = nowIso()): Promise<EngineResult<{ ok: boolean; detail: string }>> {
  const row = await loadProviderAccount(db, id);
  if (!row) return fail(404, "account_not_found", "Hosting account not found.");
  let detail: string;
  let ok = false;
  try {
    const apiToken = await decryptToken(env, row);
    const r = await verifyToken(row.provider, row.name, apiToken, factory);
    ok = r.ok;
    detail = r.ok ? r.detail : r.error;
  } catch {
    detail = "The stored token can't be decrypted (MAIL_CREDENTIALS_KEY missing or changed). Re-enter it.";
  }
  await db.prepare(`UPDATE email_provider_accounts SET last_checked_at = ?, last_check_error = ? WHERE id = ?`).bind(now, ok ? null : detail.slice(0, 500), id).run();
  return { ok: true, value: { ok, detail } };
}
