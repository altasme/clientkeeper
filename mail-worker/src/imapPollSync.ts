// Inbound IMAP poll sync for Purelymail-hosted client mailboxes (CLAUDE.md §39).
//
// A Purelymail mailbox's MX points at Purelymail, so Cloudflare Email
// Routing never sees its mail, and Purelymail's API has no message access.
// So on the mail worker's cron, each bridged mailbox
// (email_mailboxes.inbound_source = 'imap_poll_sync', active, linked to an
// active inbound-enabled mail_accounts row) is read over IMAP with
// @altasme/webmail-kit's read-only client (EXAMINE + BODY.PEEK: the
// mailbox is never modified, nothing is marked read) and each new message
// is handed to the package's own processInbound(), exactly like Email
// Routing mail: R2 raw copy, parse, dedupe, threading, attachments, D1.
//
// Credentials: the mailbox's mail_accounts.smtp_profile entry in the
// MAIL_SMTP_PROFILES_JSON secret, the same one used for sending and for
// client login. Purelymail uses one login for SMTP and IMAP. The IMAP host
// is the entry's optional imapHost/imapPort, else imap.purelymail.com:993
// when the SMTP host is smtp.purelymail.com. The entry's username must be
// the mailbox's own address (the same rule client login enforces), so a
// shared or mistyped profile can't pull someone else's mail into this
// account.
//
// Cursor: Purelymail's UIDVALIDITY plus the highest UID handled, kept in
// the details of the mailbox's latest 'message_sync' provisioning-log row
// (every pass writes it, success or not), so no schema change is needed.
// The cursor only moves past a message once processInbound has stored it,
// recognized it as a duplicate, or recorded it as an inbound failure (raw
// copy kept in R2 for a human). Any other error stops that mailbox's pass
// at the last good message; the next pass resumes there.
//
// First pass for a mailbox starts at UID 0: existing mail is imported,
// oldest first, MAX_NEW_PER_MAILBOX per pass.
//
// Bounded per cron tick (Workers cap CPU time and connections): at most
// BATCH_SIZE mailboxes, one IMAP session each, MAX_NEW_PER_MAILBOX bodies
// each. Per-mailbox failures are logged and the batch continues.
//
// Not covered (documented in §39): folders other than INBOX, mail the
// client sends from their own mail app (Purelymail's Sent folder), and
// deletions on Purelymail's side (a message stays in webmail).

import { loadAccountCredential } from "@altasme/webmail-kit/credentials";
import type { ImapConfig, ImapError, ImapFetchOptions, ImapFetchResult } from "@altasme/webmail-kit/imap";
import { processInbound, InboundProcessingError, type WorkerEnv } from "@altasme/webmail-kit/worker/inbound";
import { provisioningLogStatement, type Actor } from "../../functions/_lib/emailServices/logs";
import type { ProviderError, ProviderErrorCode } from "../../functions/_lib/emailServices/provider";

export const BATCH_SIZE = 5;
export const MAX_NEW_PER_MAILBOX = 20;
// A mailbox is not polled again until this long after its last attempt.
export const MIN_POLL_INTERVAL_MS = 2 * 60 * 1000;
// Matches the package's own ceiling for a whole message's attachments
// (POLICY_LIMITS.maxTotalAttachmentBytes) plus base64 overhead.
export const MAX_MESSAGE_BYTES = 40 * 1024 * 1024;
export const IMAP_TIMEOUT_MS = 20_000;

const PURELYMAIL_SMTP_HOST = "smtp.purelymail.com";
const PURELYMAIL_IMAP_HOST = "imap.purelymail.com";

export type ImapFetcher = (config: ImapConfig, opts: ImapFetchOptions) => Promise<ImapFetchResult>;

export interface ImapPollEnv extends WorkerEnv {
  MAIL_SMTP_PROFILES_JSON?: string;
  MAIL_CREDENTIALS_KEY?: string;
}

const SYSTEM: Actor = { type: "system", id: null };

interface Candidate {
  id: string;
  service_id: string;
  provider: string;
  account_id: string;
  account_address: string;
  smtp_profile: string | null;
}

export interface ImapCursor {
  uidValidity: number;
  lastUid: number;
}

export interface MailboxSyncSummary {
  mailboxId: string;
  fetched: number;
  stored: number;
  duplicates: number;
  inboundFailures: number;
  skippedTooLarge: number;
  remaining: number;
  uidValidityChanged: boolean;
  cursor: ImapCursor | null;
  ok: boolean;
}

const fail = (code: ProviderErrorCode, message: string, retryable: boolean): ProviderError => ({ code, message: message.slice(0, 300), outcome: "not_performed", retryable });

async function selectCandidates(db: D1Database, now: string): Promise<Candidate[]> {
  const cutoff = new Date(Date.parse(now) - MIN_POLL_INTERVAL_MS).toISOString();
  const rows = await db
    .prepare(
      `SELECT * FROM (
         SELECT m.id, m.service_id, s.provider, a.id AS account_id, a.email_address AS account_address, a.smtp_profile,
                (SELECT MAX(l.created_at) FROM email_provisioning_logs l WHERE l.service_id = m.service_id AND l.mailbox_id = m.id AND l.operation = 'message_sync') AS last_attempt
         FROM email_mailboxes m
         JOIN email_services s ON s.id = m.service_id
         JOIN mail_accounts a ON a.id = m.mail_account_id AND a.is_active = 1 AND a.inbound_enabled = 1
         WHERE m.inbound_source = 'imap_poll_sync' AND m.status = 'active' AND m.mail_account_id IS NOT NULL AND s.status <> 'cancelled'
       )
       WHERE last_attempt IS NULL OR last_attempt <= ?
       ORDER BY last_attempt ASC NULLS FIRST
       LIMIT ?`
    )
    .bind(cutoff, BATCH_SIZE)
    .all<Candidate>();
  return rows.results;
}

export async function loadCursor(db: D1Database, serviceId: string, mailboxId: string): Promise<ImapCursor | null> {
  const row = await db
    .prepare(
      `SELECT json_extract(details_json, '$.cursor.uidValidity') AS v, json_extract(details_json, '$.cursor.lastUid') AS u
       FROM email_provisioning_logs
       WHERE service_id = ? AND mailbox_id = ? AND operation = 'message_sync' AND json_extract(details_json, '$.cursor.uidValidity') IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`
    )
    .bind(serviceId, mailboxId)
    .first<{ v: number | null; u: number | null }>();
  if (!row || row.v === null || row.u === null) return null;
  return { uidValidity: Number(row.v), lastUid: Number(row.u) };
}

// IMAP settings for a mailbox from its SMTP profile, or a reason why not.
export function resolveImapConfig(profilesJson: string | undefined, profileKey: string | null, accountAddress: string): { config: ImapConfig } | { error: ProviderError } {
  if (!profileKey) return { error: fail("not_configured", "This mailbox's webmail account has no SMTP profile, so there is no login to read it with.", false) };
  if (!profilesJson) return { error: fail("not_configured", "MAIL_SMTP_PROFILES_JSON is not set on the mail worker.", false) };
  let entry: Record<string, unknown> | undefined;
  try {
    entry = (JSON.parse(profilesJson) as Record<string, Record<string, unknown>>)[profileKey];
  } catch {
    return { error: fail("not_configured", "MAIL_SMTP_PROFILES_JSON is not valid JSON.", false) };
  }
  if (!entry || typeof entry.username !== "string" || typeof entry.password !== "string") {
    return { error: fail("not_configured", `SMTP profile "${profileKey}" is missing or has no username/password.`, false) };
  }
  if (entry.username.trim().toLowerCase() !== accountAddress.toLowerCase()) {
    return { error: fail("not_configured", `SMTP profile "${profileKey}" logs in as a different address than this mailbox; refusing to read it.`, false) };
  }
  let host: string | null = typeof entry.imapHost === "string" && entry.imapHost ? entry.imapHost : null;
  if (!host && typeof entry.host === "string" && entry.host.toLowerCase() === PURELYMAIL_SMTP_HOST) host = PURELYMAIL_IMAP_HOST;
  if (!host) return { error: fail("not_configured", `SMTP profile "${profileKey}" has no imapHost, and its SMTP host isn't Purelymail's.`, false) };
  const port = Number(entry.imapPort) || 993;
  return { config: { host, port, security: "tls", username: entry.username, password: entry.password, timeoutMs: IMAP_TIMEOUT_MS } };
}

function imapErrorToProvider(err: unknown): ProviderError {
  const e = err as Partial<ImapError> & { message?: string };
  const message = `IMAP: ${typeof e?.message === "string" ? e.message : String(err)}`;
  switch (e?.kind) {
    case "auth_failed":
      return fail("auth_failed", message, false);
    case "timeout":
      return fail("timeout", message, true);
    case "connection_failed":
      return fail("unavailable", message, true);
    default:
      return fail("provider_error", message, true);
  }
}

// The envelope sender isn't known over IMAP; processInbound only uses it
// for metadata and as a fallback, so the From header's address is enough.
function headerFrom(raw: Uint8Array): string {
  const head = new TextDecoder().decode(raw.subarray(0, 16 * 1024));
  const end = head.search(/\r?\n\r?\n/);
  const headers = (end === -1 ? head : head.slice(0, end)).replace(/\r?\n[ \t]+/g, " ");
  const m = /^from:(.*)$/im.exec(headers);
  const addr = m ? /<([^<>\s]+@[^<>\s]+)>/.exec(m[1])?.[1] ?? /([^\s<>"]+@[^\s<>"]+)/.exec(m[1])?.[1] : null;
  return addr ?? "";
}

async function syncMailbox(env: ImapPollEnv, fetchNew: ImapFetcher, c: Candidate): Promise<{ summary: MailboxSyncSummary; error: ProviderError | null; durationMs: number }> {
  const db = env.DB!;
  const started = Date.now();
  const previous = await loadCursor(db, c.service_id, c.id);
  const summary: MailboxSyncSummary = {
    mailboxId: c.id,
    fetched: 0,
    stored: 0,
    duplicates: 0,
    inboundFailures: 0,
    skippedTooLarge: 0,
    remaining: 0,
    uidValidityChanged: false,
    cursor: previous,
    ok: false,
  };

  // The mailbox's stored login (§40) first; the env profile is the fallback
  // for mailboxes set up by hand before stored logins existed.
  let resolved: { config: ImapConfig } | { error: ProviderError };
  try {
    const stored = await loadAccountCredential({ DB: db, MAIL_CREDENTIALS_KEY: env.MAIL_CREDENTIALS_KEY }, c.account_id, c.account_address);
    resolved = stored?.imap
      ? { config: stored.imap }
      : stored
        ? { error: fail("not_configured", "This mailbox's stored login has no IMAP server.", false) }
        : resolveImapConfig(env.MAIL_SMTP_PROFILES_JSON, c.smtp_profile, c.account_address);
  } catch {
    resolved = { error: fail("not_configured", "This mailbox's stored login can't be decrypted (check MAIL_CREDENTIALS_KEY on the mail worker).", false) };
  }
  if ("error" in resolved) return { summary, error: resolved.error, durationMs: 0 };

  let result: ImapFetchResult;
  try {
    result = await fetchNew(resolved.config, {
      mailbox: "INBOX",
      afterUid: previous?.lastUid ?? 0,
      uidValidity: previous?.uidValidity ?? null,
      maxMessages: MAX_NEW_PER_MAILBOX,
      maxMessageBytes: MAX_MESSAGE_BYTES,
    });
  } catch (err) {
    return { summary, error: imapErrorToProvider(err), durationMs: Date.now() - started };
  }
  summary.fetched = result.messages.length;
  summary.skippedTooLarge = result.skipped.length;
  summary.remaining = result.remaining;
  summary.uidValidityChanged = result.uidValidityChanged;

  // Walk the server's order (fetched + skipped, by UID) so the cursor
  // never jumps over a message that hasn't been dealt with.
  const startUid = result.uidValidity === previous?.uidValidity ? previous.lastUid : 0;
  let cursor: ImapCursor = { uidValidity: result.uidValidity, lastUid: startUid };
  let error: ProviderError | null = null;
  for (const m of result.messages) {
    try {
      const outcome = await processInbound(env, { raw: m.raw, envelopeFrom: headerFrom(m.raw), envelopeTo: c.account_address });
      if (outcome.status === "stored") summary.stored++;
      else if (outcome.status === "duplicate") summary.duplicates++;
      else {
        // The account was disabled between selection and now: stop here,
        // leave the cursor before this message.
        error = fail("provider_error", `Inbound refused: ${outcome.reason}`, true);
        break;
      }
    } catch (err) {
      if (err instanceof InboundProcessingError) {
        // processInbound kept the raw copy in R2 and recorded it in
        // mail_inbound_failures for a human; don't re-read it every pass.
        summary.inboundFailures++;
      } else {
        error = fail("provider_error", `Storing message failed: ${err instanceof Error ? err.message : String(err)}`, true);
        break;
      }
    }
    cursor = { uidValidity: result.uidValidity, lastUid: m.uid };
  }
  if (!error) {
    // Everything handled: oversized/expunged messages up to lastUid too.
    cursor = { uidValidity: result.uidValidity, lastUid: Math.max(cursor.lastUid, result.lastUid) };
  } else {
    // Stopped early: skipped (oversized) UIDs below the stop point are done.
    const stopUid = result.messages.find((m) => m.uid > cursor.lastUid)?.uid ?? Infinity;
    for (const s of result.skipped) if (s.uid < stopUid && s.uid > cursor.lastUid) cursor = { ...cursor, lastUid: s.uid };
  }
  summary.cursor = cursor;
  summary.ok = !error;
  return { summary, error, durationMs: Date.now() - started };
}

export interface ImapPollSummary {
  mailboxes: MailboxSyncSummary[];
}

export async function runImapPollSync(env: ImapPollEnv, fetchNew: ImapFetcher, now = new Date().toISOString()): Promise<ImapPollSummary> {
  const db = env.DB;
  if (!db) throw new Error("DB binding missing");
  const candidates = await selectCandidates(db, now);
  const out: MailboxSyncSummary[] = [];
  for (const c of candidates) {
    let summary: MailboxSyncSummary;
    let error: ProviderError | null;
    let durationMs = 0;
    try {
      ({ summary, error, durationMs } = await syncMailbox(env, fetchNew, c));
    } catch (err) {
      const cursor = await loadCursor(db, c.service_id, c.id).catch(() => null);
      summary = { mailboxId: c.id, fetched: 0, stored: 0, duplicates: 0, inboundFailures: 0, skippedTooLarge: 0, remaining: 0, uidValidityChanged: false, cursor, ok: false };
      error = fail("provider_error", `Sync error: ${err instanceof Error ? err.message : String(err)}`, true);
    }
    const done = new Date().toISOString();
    const statements = [
      provisioningLogStatement(db, { serviceId: c.service_id, mailboxId: c.id, provider: c.provider, operation: "message_sync", error, durationMs, details: summary, actor: SYSTEM, now: done }),
    ];
    if (summary.ok) statements.push(db.prepare(`UPDATE email_mailboxes SET last_synced_at = ? WHERE id = ?`).bind(done, c.id));
    try {
      await db.batch(statements);
    } catch (err) {
      console.error("imap poll sync: could not record outcome", err instanceof Error ? err.message : err);
    }
    out.push(summary);
  }
  return { mailboxes: out };
}
