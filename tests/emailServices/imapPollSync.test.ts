// IMAP inbound poll sync (mail-worker/src/imapPollSync.ts, CLAUDE.md §39),
// against the real schema through the D1 shim, a fake R2 bucket, and a
// scripted IMAP fetcher that follows imapFetchNew()'s contract (the
// protocol itself is tested in @altasme/webmail-kit's test/imap.test.ts).
// Messages go through the package's real processInbound().

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ImapConfig, ImapFetchOptions, ImapFetchResult } from "@altasme/webmail-kit/imap";
import { STAFF, seed } from "./helpers";
import { fulfillMailboxManually, requestMailboxByClient } from "../../functions/_lib/emailServices/engine";
import { MAX_NEW_PER_MAILBOX, loadCursor, resolveImapConfig, runImapPollSync } from "../../mail-worker/src/imapPollSync";

class FakeR2 {
  objects = new Map<string, Uint8Array>();
  async put(key: string, value: Uint8Array | string) {
    this.objects.set(key, typeof value === "string" ? new TextEncoder().encode(value) : value);
    return {};
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
  async get(key: string) {
    return this.objects.get(key) ?? null;
  }
}

const enc = new TextEncoder();
function rawMime(id: string, subject = `Subject ${id}`): Uint8Array {
  return enc.encode(
    [
      `From: Juan Dela Cruz <juan@customer.ph>`,
      `To: sales@acme.ph`,
      `Subject: ${subject}`,
      `Date: Wed, 09 Dec 2026 10:00:00 +0800`,
      `Message-ID: <${id}@customer.ph>`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=utf-8`,
      ``,
      `Body of ${id}`,
      ``,
    ].join("\r\n")
  );
}

interface Box {
  uidValidity: number;
  messages: { uid: number; raw: Uint8Array; size?: number }[];
  fail?: { kind: string; message: string };
}

// Scripted IMAP server, keyed by login username.
class FakeImap {
  boxes = new Map<string, Box>();
  calls: { config: ImapConfig; opts: ImapFetchOptions }[] = [];
  fetch = async (config: ImapConfig, opts: ImapFetchOptions): Promise<ImapFetchResult> => {
    this.calls.push({ config, opts });
    const box = this.boxes.get(config.username);
    if (!box) throw Object.assign(new Error("IMAP login rejected (NO)"), { kind: "auth_failed" });
    if (box.fail) throw Object.assign(new Error(box.fail.message), { kind: box.fail.kind });
    const after = opts.uidValidity === box.uidValidity ? opts.afterUid : 0;
    const fresh = box.messages.filter((m) => m.uid > after).sort((a, b) => a.uid - b.uid);
    const res: ImapFetchResult = { uidValidity: box.uidValidity, uidValidityChanged: opts.uidValidity !== null && opts.uidValidity !== box.uidValidity, messages: [], skipped: [], remaining: 0, lastUid: after };
    let fetched = 0;
    let handled = 0;
    for (const m of fresh) {
      const size = m.size ?? m.raw.length;
      if (size > opts.maxMessageBytes) {
        res.skipped.push({ uid: m.uid, sizeBytes: size, reason: "too_large" });
        res.lastUid = m.uid;
        handled++;
        continue;
      }
      if (fetched >= opts.maxMessages) break;
      res.messages.push({ uid: m.uid, raw: m.raw });
      res.lastUid = m.uid;
      fetched++;
      handled++;
    }
    res.remaining = fresh.length - handled;
    return res;
  };
}

function profiles(locals: string[], extra: Record<string, Record<string, unknown>> = {}) {
  const out: Record<string, Record<string, unknown>> = {};
  for (const l of locals) out[`k-${l}`] = { host: "smtp.purelymail.com", port: 465, security: "tls", username: `${l}@acme.ph`, password: `pw-${l}` };
  return JSON.stringify({ ...out, ...extra });
}

async function bridged(locals: string[]) {
  const { db, serviceId, domainId } = await seed({ planId: "growth" });
  const ids: { mailboxId: string; accountId: string; address: string }[] = [];
  for (const local of locals) {
    const r = await requestMailboxByClient(db, { serviceId, clientId: "client_1", domainId, localPart: local, isPrimary: false, idempotencyKey: null });
    assert.ok(r.ok);
    assert.equal(r.value.mailbox.inbound_source, "imap_poll_sync");
    const f = await fulfillMailboxManually(db, { serviceId, mailboxId: r.value.mailbox.id, providerMailboxId: `${local}@acme.ph`, smtpProfileKey: `k-${local}`, createBridgeAccount: true, actor: STAFF });
    assert.ok(f.ok);
    ids.push({ mailboxId: r.value.mailbox.id, accountId: f.value.mailAccountId!, address: `${local}@acme.ph` });
  }
  const env = { DB: db, MAIL_ATTACHMENTS: new FakeR2() as unknown as R2Bucket, MAIL_SMTP_PROFILES_JSON: profiles(locals) };
  return { db, env, serviceId, ids };
}

type Db = Awaited<ReturnType<typeof bridged>>["db"];
const count = (db: Db, sql: string, ...args: string[]) => (db.raw.prepare(sql).get(...args) as { n: number }).n;
const minutesLater = (n: number) => new Date(Date.now() + n * 60_000).toISOString();

test("imap sync: the service is Purelymail by default and new mail is stored through the package's inbound path", async () => {
  const { db, env, serviceId, ids } = await bridged(["sales"]);
  assert.equal((db.raw.prepare(`SELECT provider FROM email_services WHERE id = ?`).get(serviceId) as { provider: string }).provider, "purelymail");
  const imap = new FakeImap();
  imap.boxes.set("sales@acme.ph", { uidValidity: 11, messages: [{ uid: 4, raw: rawMime("m1") }] });

  const r = await runImapPollSync(env, imap.fetch);
  assert.equal(r.mailboxes.length, 1);
  assert.equal(r.mailboxes[0]!.stored, 1);
  assert.deepEqual(r.mailboxes[0]!.cursor, { uidValidity: 11, lastUid: 4 });

  // Logged in with the mailbox's own profile, Purelymail IMAP derived from the SMTP host.
  const { config, opts } = imap.calls[0]!;
  assert.deepEqual({ host: config.host, port: config.port, security: config.security, username: config.username }, { host: "imap.purelymail.com", port: 993, security: "tls", username: "sales@acme.ph" });
  assert.deepEqual({ mailbox: opts.mailbox, afterUid: opts.afterUid, uidValidity: opts.uidValidity }, { mailbox: "INBOX", afterUid: 0, uidValidity: null });

  const msg = db.raw.prepare(`SELECT * FROM mail_messages WHERE account_id = ?`).get(ids[0]!.accountId) as Record<string, unknown>;
  assert.equal(msg.subject, "Subject m1");
  assert.equal(msg.direction, "inbound");
  assert.equal(msg.folder, "inbox");
  assert.equal(msg.from_email, "juan@customer.ph");
  assert.ok((env.MAIL_ATTACHMENTS as unknown as FakeR2).objects.size >= 1, "raw .eml kept in R2");

  const log = db.raw.prepare(`SELECT outcome, provider, details_json FROM email_provisioning_logs WHERE operation = 'message_sync' AND mailbox_id = ?`).get(ids[0]!.mailboxId) as Record<string, string>;
  assert.equal(log.outcome, "succeeded");
  assert.equal(log.provider, "purelymail");
  assert.ok(!log.details_json.includes("pw-sales"), "password never logged");
  assert.ok((db.raw.prepare(`SELECT last_synced_at FROM email_mailboxes WHERE id = ?`).get(ids[0]!.mailboxId) as { last_synced_at: string | null }).last_synced_at);
});

test("imap sync: the cursor persists between passes, so only newer mail is asked for", async () => {
  const { db, env, serviceId, ids } = await bridged(["sales"]);
  const imap = new FakeImap();
  const box: Box = { uidValidity: 11, messages: [{ uid: 1, raw: rawMime("a") }, { uid: 2, raw: rawMime("b") }] };
  imap.boxes.set("sales@acme.ph", box);
  await runImapPollSync(env, imap.fetch);
  assert.deepEqual(await loadCursor(db, serviceId, ids[0]!.mailboxId), { uidValidity: 11, lastUid: 2 });

  // Within the poll interval: not polled at all.
  assert.equal((await runImapPollSync(env, imap.fetch)).mailboxes.length, 0);

  box.messages.push({ uid: 3, raw: rawMime("c") });
  const r = await runImapPollSync(env, imap.fetch, minutesLater(5));
  assert.equal(imap.calls[1]!.opts.afterUid, 2);
  assert.equal(imap.calls[1]!.opts.uidValidity, 11);
  assert.equal(r.mailboxes[0]!.stored, 1);
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM mail_messages WHERE account_id = ?`, ids[0]!.accountId), 3);
});

test("imap sync: first import is bounded per pass and resumes oldest-first", async () => {
  const { db, env, ids } = await bridged(["sales"]);
  const imap = new FakeImap();
  const total = MAX_NEW_PER_MAILBOX + 5;
  imap.boxes.set("sales@acme.ph", { uidValidity: 1, messages: Array.from({ length: total }, (_, i) => ({ uid: i + 1, raw: rawMime(`bulk${i + 1}`) })) });
  const r1 = await runImapPollSync(env, imap.fetch);
  assert.equal(r1.mailboxes[0]!.stored, MAX_NEW_PER_MAILBOX);
  assert.equal(r1.mailboxes[0]!.remaining, 5);
  const r2 = await runImapPollSync(env, imap.fetch, minutesLater(5));
  assert.equal(r2.mailboxes[0]!.stored, 5);
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM mail_messages WHERE account_id = ?`, ids[0]!.accountId), total);
});

test("imap sync: a UIDVALIDITY change re-reads the mailbox and dedupe absorbs it", async () => {
  const { db, env, ids } = await bridged(["sales"]);
  const imap = new FakeImap();
  imap.boxes.set("sales@acme.ph", { uidValidity: 1, messages: [{ uid: 1, raw: rawMime("x") }] });
  await runImapPollSync(env, imap.fetch);
  imap.boxes.set("sales@acme.ph", { uidValidity: 2, messages: [{ uid: 1, raw: rawMime("x") }, { uid: 2, raw: rawMime("y") }] });
  const r = await runImapPollSync(env, imap.fetch, minutesLater(5));
  assert.equal(r.mailboxes[0]!.uidValidityChanged, true);
  assert.equal(r.mailboxes[0]!.duplicates, 1);
  assert.equal(r.mailboxes[0]!.stored, 1);
  assert.deepEqual(r.mailboxes[0]!.cursor, { uidValidity: 2, lastUid: 2 });
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM mail_messages WHERE account_id = ?`, ids[0]!.accountId), 2);
});

test("imap sync: an oversized message is passed over and the cursor still advances", async () => {
  const { env } = await bridged(["sales"]);
  const imap = new FakeImap();
  imap.boxes.set("sales@acme.ph", { uidValidity: 1, messages: [{ uid: 1, raw: rawMime("small") }, { uid: 2, raw: rawMime("huge"), size: 500 * 1024 * 1024 }, { uid: 3, raw: rawMime("after") }] });
  const r = await runImapPollSync(env, imap.fetch);
  assert.equal(r.mailboxes[0]!.stored, 2);
  assert.equal(r.mailboxes[0]!.skippedTooLarge, 1);
  assert.deepEqual(r.mailboxes[0]!.cursor, { uidValidity: 1, lastUid: 3 });
});

test("imap sync: a storage failure stops the pass at the last good message, keeping the cursor there", async () => {
  const { db, env, serviceId, ids } = await bridged(["sales"]);
  const imap = new FakeImap();
  imap.boxes.set("sales@acme.ph", { uidValidity: 1, messages: [{ uid: 1, raw: rawMime("ok") }, { uid: 2, raw: rawMime("boom") }, { uid: 3, raw: rawMime("later") }] });
  // Disable the account mid-pass: processInbound refuses the 2nd message.
  const realBatch = db.batch.bind(db);
  let stored = 0;
  db.batch = (async (stmts: D1PreparedStatement[]) => {
    const out = await realBatch(stmts);
    if (++stored === 1) db.raw.prepare(`UPDATE mail_accounts SET inbound_enabled = 0 WHERE id = ?`).run(ids[0]!.accountId);
    return out;
  }) as typeof db.batch;
  const r = await runImapPollSync(env, imap.fetch);
  db.batch = realBatch;
  assert.equal(r.mailboxes[0]!.stored, 1);
  assert.equal(r.mailboxes[0]!.ok, false);
  assert.deepEqual(await loadCursor(db, serviceId, ids[0]!.mailboxId), { uidValidity: 1, lastUid: 1 });
  const log = db.raw.prepare(`SELECT outcome FROM email_provisioning_logs WHERE operation = 'message_sync' AND mailbox_id = ?`).get(ids[0]!.mailboxId) as { outcome: string };
  assert.equal(log.outcome, "failed");
});

test("imap sync: one mailbox failing (bad login, server down) doesn't stop the others; the cursor survives a failed pass", async () => {
  const { db, env, serviceId, ids } = await bridged(["sales", "info", "help"]);
  const imap = new FakeImap();
  imap.boxes.set("sales@acme.ph", { uidValidity: 1, messages: [{ uid: 1, raw: rawMime("s1") }] });
  imap.boxes.set("help@acme.ph", { uidValidity: 1, messages: [{ uid: 1, raw: rawMime("h1") }] });
  // info@ has no box -> auth_failed
  const r = await runImapPollSync(env, imap.fetch);
  assert.equal(r.mailboxes.length, 3);
  const codes = db.raw.prepare(`SELECT mailbox_id, outcome, error_code FROM email_provisioning_logs WHERE operation = 'message_sync'`).all() as { mailbox_id: string; outcome: string; error_code: string | null }[];
  assert.equal(codes.find((c) => c.mailbox_id === ids[1]!.mailboxId)!.error_code, "auth_failed");
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM mail_messages WHERE account_id = ?`, ids[2]!.accountId), 1);

  // sales@ then hits a timeout: its cursor is carried forward unchanged.
  imap.boxes.get("sales@acme.ph")!.fail = { kind: "timeout", message: "Timed out waiting for the IMAP server" };
  await runImapPollSync(env, imap.fetch, minutesLater(5));
  assert.deepEqual(await loadCursor(db, serviceId, ids[0]!.mailboxId), { uidValidity: 1, lastUid: 1 });
});

test("imap profile rules: a profile for a different address, a missing profile, or a non-Purelymail host without imapHost are refused", () => {
  const p = profiles(["sales"], {
    shared: { host: "smtp.purelymail.com", username: "other@acme.ph", password: "x" },
    custom: { host: "smtp.example.com", username: "sales@acme.ph", password: "x" },
    explicit: { host: "smtp.example.com", imapHost: "imap.example.com", imapPort: 1993, username: "Sales@Acme.ph", password: "x" },
  });
  assert.ok("config" in resolveImapConfig(p, "k-sales", "sales@acme.ph"));
  const shared = resolveImapConfig(p, "shared", "sales@acme.ph");
  assert.ok("error" in shared && /different address/.test(shared.error.message));
  assert.ok("error" in resolveImapConfig(p, "custom", "sales@acme.ph"));
  assert.ok("error" in resolveImapConfig(p, "missing", "sales@acme.ph"));
  assert.ok("error" in resolveImapConfig(undefined, "k-sales", "sales@acme.ph"));
  assert.ok("error" in resolveImapConfig(p, null, "sales@acme.ph"));
  const explicit = resolveImapConfig(p, "explicit", "sales@acme.ph");
  assert.ok("config" in explicit && explicit.config.host === "imap.example.com" && explicit.config.port === 1993);
  for (const r of [shared]) assert.ok(!JSON.stringify(r).includes('"x"'), "no password in errors");
});

test("imap sync: mailboxes that aren't imap_poll_sync, or aren't bridged, are never polled", async () => {
  const { db, env, ids } = await bridged(["sales"]);
  db.raw.prepare(`UPDATE email_mailboxes SET inbound_source = 'cloudflare_email_routing' WHERE id = ?`).run(ids[0]!.mailboxId);
  const imap = new FakeImap();
  const r = await runImapPollSync(env, imap.fetch);
  assert.equal(r.mailboxes.length, 0);
  assert.equal(imap.calls.length, 0);
});
