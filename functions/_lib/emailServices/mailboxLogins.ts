// Mailbox logins (CLAUDE.md §40).
//
// For a Purelymail mailbox, ClientKeeper asks Purelymail for an app password
// (createAppPassword) under the service's hosting account and stores it
// encrypted in mail_account_credentials (webmail-kit), keyed by the mailbox's
// webmail account. That one stored login is what webmail sends with (SMTP)
// and what the mail worker reads the inbox with (IMAP). Nobody sees it and
// nobody edits MAIL_SMTP_PROFILES_JSON for it.
//
// The client's own mailbox password is never stored: client login to
// /mail-client still checks it live against the mail server.
//
// Rotating creates the new app password first, stores it, then revokes the
// old one at Purelymail (best effort: a failed revoke is logged, the new
// login is already in place). Secrets never appear in logs or responses.

import { accountCredentialStatement, describeAccountCredential, loadAccountCredential } from "@altasme/webmail-kit/credentials";
import { loadMailbox, loadService, type EngineResult } from "./engine";
import { provisioningLogStatement, type Actor } from "./logs";
import { callProvider, type EmailHostingProvider } from "./provider";
import type { AccountsEnv } from "./providerAccounts";

const nowIso = () => new Date().toISOString();

function fail(status: number, code: string, error: string): { ok: false; status: number; code: string; error: string } {
  return { ok: false, status, code, error };
}

export interface MailboxLoginOutcome {
  mailboxId: string;
  storedAt: string;
  rotated: boolean;
  oldLoginRevoked: boolean | null; // null when there was no earlier login
}

export async function ensureMailboxLogin(
  db: D1Database,
  env: AccountsEnv,
  provider: EmailHostingProvider,
  input: { serviceId: string; mailboxId: string; actor: Actor; rotate?: boolean; now?: string }
): Promise<EngineResult<MailboxLoginOutcome>> {
  const now = input.now ?? nowIso();
  const service = await loadService(db, input.serviceId);
  if (!service) return fail(404, "service_not_found", "Email service not found.");
  if (service.provider !== "purelymail") return fail(409, "legacy_provider", "Automatic logins are only available for Purelymail services.");
  const mailbox = await loadMailbox(db, input.serviceId, input.mailboxId);
  if (!mailbox) return fail(404, "mailbox_not_found", "Mailbox not found.");
  if (mailbox.status !== "active") return fail(409, "mailbox_not_active", "The mailbox must be active before it can get a login.");
  if (!mailbox.mail_account_id) return fail(409, "not_bridged", "This mailbox has no webmail account yet.");
  if (!env.MAIL_CREDENTIALS_KEY) return fail(503, "no_credentials_key", "MAIL_CREDENTIALS_KEY isn't set on this deployment, so a login can't be stored safely.");

  const credEnv = { DB: db, MAIL_CREDENTIALS_KEY: env.MAIL_CREDENTIALS_KEY };
  const existing = await describeAccountCredential(credEnv, mailbox.mail_account_id);
  if (existing && !input.rotate) return { ok: true, value: { mailboxId: mailbox.id, storedAt: existing.updatedAt, rotated: false, oldLoginRevoked: null } };

  // Read the old password before it is overwritten, so it can be revoked.
  let oldPassword: string | null = null;
  if (existing) {
    try {
      const loaded = await loadAccountCredential(credEnv, mailbox.mail_account_id, mailbox.address);
      oldPassword = loaded?.smtp.password ?? null;
    } catch {
      oldPassword = null; // undecryptable: replace it anyway, nothing to revoke
    }
  }

  const ref = { providerServiceId: service.provider_service_id, address: mailbox.address, providerMailboxId: mailbox.provider_mailbox_id };
  const label = `ClientKeeper webmail ${now.slice(0, 10)} ${crypto.randomUUID().slice(0, 8)}`;
  const { result, durationMs } = await callProvider(() => provider.createMailboxLogin({ ...ref, label }));
  if (!result.ok) {
    await provisioningLogStatement(db, {
      serviceId: service.id,
      mailboxId: mailbox.id,
      provider: service.provider,
      operation: "create_login",
      error: result.error,
      durationMs,
      actor: input.actor,
      now,
    }).run();
    return fail(result.error.code === "not_configured" ? 409 : 502, "login_failed", result.error.message);
  }

  const login = result.value;
  await db.batch([
    await accountCredentialStatement(
      credEnv,
      {
        accountId: mailbox.mail_account_id,
        username: login.username,
        password: login.password,
        smtpHost: login.smtp.host,
        smtpPort: login.smtp.port,
        smtpSecurity: login.smtp.security,
        imapHost: login.imap?.host ?? null,
        imapPort: login.imap?.port ?? null,
        issuedBy: service.provider_account_id,
        externalRef: label,
      },
      now
    ),
    provisioningLogStatement(db, {
      serviceId: service.id,
      mailboxId: mailbox.id,
      provider: service.provider,
      operation: "create_login",
      error: null,
      durationMs,
      details: { rotated: Boolean(existing), label },
      actor: input.actor,
      now,
    }),
  ]);

  let oldLoginRevoked: boolean | null = null;
  if (existing) {
    oldLoginRevoked = false;
    if (oldPassword) {
      const revoke = await callProvider(() => provider.revokeMailboxLogin({ ...ref, password: oldPassword! }));
      oldLoginRevoked = revoke.result.ok;
      await provisioningLogStatement(db, {
        serviceId: service.id,
        mailboxId: mailbox.id,
        provider: service.provider,
        operation: "revoke_login",
        error: revoke.result.ok ? null : revoke.result.error,
        durationMs: revoke.durationMs,
        details: { label: existing.externalRef },
        actor: input.actor,
        now,
      }).run();
    }
  }
  return { ok: true, value: { mailboxId: mailbox.id, storedAt: now, rotated: Boolean(existing), oldLoginRevoked } };
}

/** Removes a mailbox's stored login (after the mailbox is deleted at the provider). */
export function deleteMailboxLoginStatement(db: D1Database, mailAccountId: string): D1PreparedStatement {
  return db.prepare(`DELETE FROM mail_account_credentials WHERE account_id = ?`).bind(mailAccountId);
}
