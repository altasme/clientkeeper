// Hosting accounts and stored mailbox logins (CLAUDE.md §40), against the
// real schema through the D1 shim. Purelymail itself is replaced by the
// scripted FakeProvider; the adapter's own HTTP calls are covered in
// purelymail.test.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateCredentialsKey, loadAccountCredential, resolveAccountSmtpConfig } from "@altasme/webmail-kit/credentials";
import type { ImapConfig, ImapFetchOptions, ImapFetchResult } from "@altasme/webmail-kit/imap";
import { FakeProvider, PASSWORD, STAFF, seed } from "./helpers";
import { deleteMailbox, provisionMailbox } from "../../functions/_lib/emailServices/engine";
import { ensureMailboxLogin } from "../../functions/_lib/emailServices/mailboxLogins";
import { NotConfiguredProvider } from "../../functions/_lib/emailServices/provider/notConfigured";
import {
  checkProviderAccount,
  createProviderAccount,
  listProviderAccounts,
  providerForService,
  updateProviderAccount,
  type ProviderFactory,
} from "../../functions/_lib/emailServices/providerAccounts";
import { createService, getServiceDetail, setServiceProviderAccount } from "../../functions/_lib/emailServices/services";
import { runImapPollSync } from "../../mail-worker/src/imapPollSync";

const TOKEN = "pm-token-SECRET-1234";
const KEY = generateCredentialsKey();

// A factory that records which token each adapter was built with.
function recordingFactory(fake = new FakeProvider()) {
  const tokens: string[] = [];
  const factory: ProviderFactory = (_provider, account) => {
    tokens.push(account.apiToken);
    return fake;
  };
  return { factory, tokens, fake };
}

type Db = Awaited<ReturnType<typeof seed>>["db"];
const all = (db: Db, sql: string, ...args: string[]) => db.raw.prepare(sql).all(...args) as Record<string, unknown>[];

async function withAccount(name = "Main") {
  const { db, serviceId, domainId } = await seed({ planId: "growth" });
  const env = { DB: db, MAIL_CREDENTIALS_KEY: KEY };
  const rec = recordingFactory();
  const created = await createProviderAccount(db, env, { name, apiToken: TOKEN, actor: STAFF }, rec.factory);
  assert.ok(created.ok, created.ok ? "" : created.error);
  return { db, env, serviceId, domainId, accountId: created.value.account.id, ...rec };
}

test("hosting account: token is verified, stored encrypted, and never returned or audited", async () => {
  const { db, accountId, tokens } = await withAccount();
  assert.deepEqual(tokens, [TOKEN], "verified against Purelymail before saving");
  const row = db.raw.prepare(`SELECT * FROM email_provider_accounts WHERE id = ?`).get(accountId) as Record<string, string>;
  assert.ok(row.api_token_ciphertext.startsWith("v1:"));
  assert.ok(!row.api_token_ciphertext.includes(TOKEN));
  assert.equal(row.api_token_hint, "1234");

  const list = await listProviderAccounts(db);
  assert.equal(list.length, 1);
  assert.ok(!JSON.stringify(list).includes(TOKEN));
  assert.ok(!JSON.stringify(list).includes(row.api_token_ciphertext), "ciphertext not exposed either");

  const audits = all(db, `SELECT * FROM audit_log WHERE entity_type = 'email_provider_account'`);
  assert.equal(audits.length, 1);
  assert.ok(!JSON.stringify(audits).includes(TOKEN));
});

test("hosting account: refused without the master key, with a rejected token, or a taken name", async () => {
  const { db } = await seed();
  const fake = new FakeProvider();
  const factory: ProviderFactory = () => fake;
  const noKey = await createProviderAccount(db, { DB: db }, { name: "A", apiToken: TOKEN, actor: STAFF }, factory);
  assert.ok(!noKey.ok && noKey.status === 503);

  fake.checkBehavior = { code: "auth_failed", message: "Invalid token", outcome: "not_performed", retryable: false };
  const rejected = await createProviderAccount(db, { DB: db, MAIL_CREDENTIALS_KEY: KEY }, { name: "A", apiToken: TOKEN, actor: STAFF }, factory);
  assert.ok(!rejected.ok && rejected.code === "token_rejected");
  assert.equal(all(db, `SELECT id FROM email_provider_accounts`).length, 0, "nothing saved");

  fake.checkBehavior = "ok";
  assert.ok((await createProviderAccount(db, { DB: db, MAIL_CREDENTIALS_KEY: KEY }, { name: "A", apiToken: TOKEN, actor: STAFF }, factory)).ok);
  const dup = await createProviderAccount(db, { DB: db, MAIL_CREDENTIALS_KEY: KEY }, { name: "A", apiToken: TOKEN, actor: STAFF }, factory);
  assert.ok(!dup.ok && dup.status === 409);
});

test("per-service provider: each service uses its own account's token; none or disabled gives the placeholder", async () => {
  const { db, env, serviceId, accountId, factory, tokens } = await withAccount("First");
  const second = await createProviderAccount(db, env, { name: "Second", apiToken: "pm-token-OTHER-9999", actor: STAFF }, factory);
  assert.ok(second.ok);

  const unassigned = await providerForService(db, env, { provider: "purelymail", provider_account_id: null }, factory);
  assert.ok(unassigned instanceof NotConfiguredProvider);
  assert.match(unassigned.status().message, /hosting account/i);

  assert.ok((await setServiceProviderAccount(db, { serviceId, providerAccountId: second.value.account.id, actor: STAFF })).ok);
  tokens.length = 0;
  await providerForService(db, env, { provider: "purelymail", provider_account_id: second.value.account.id }, factory);
  await providerForService(db, env, { provider: "purelymail", provider_account_id: accountId }, factory);
  assert.deepEqual(tokens, ["pm-token-OTHER-9999", TOKEN]);

  assert.ok((await updateProviderAccount(db, env, { id: accountId, status: "disabled", actor: STAFF }, factory)).ok);
  assert.ok((await providerForService(db, env, { provider: "purelymail", provider_account_id: accountId }, factory)) instanceof NotConfiguredProvider);

  const wrongKey = await providerForService(db, { DB: db, MAIL_CREDENTIALS_KEY: generateCredentialsKey() }, { provider: "purelymail", provider_account_id: second.value.account.id }, factory);
  assert.ok(wrongKey instanceof NotConfiguredProvider, "an undecryptable token is never used");
});

test("service account: chosen at creation (active accounts only); can't move once mailboxes exist", async () => {
  const { db, env, serviceId, domainId, accountId, fake } = await withAccount();
  db.raw.prepare(`INSERT INTO clients (id, email, full_name, business_name, created_at, updated_at) VALUES ('client_2', 'b@beta.ph', 'Ben', 'Beta', 'x', 'x')`).run();
  const created = await createService(db, { clientId: "client_2", planId: null, domain: null, internalNotes: null, providerServiceId: null, providerAccountId: accountId, actor: STAFF });
  assert.ok(created.ok);
  const bogus = await createService(db, { clientId: "client_2", planId: null, domain: null, internalNotes: null, providerServiceId: null, providerAccountId: "nope", actor: STAFF });
  assert.ok(!bogus.ok && bogus.code === "invalid_provider_account");

  assert.ok((await setServiceProviderAccount(db, { serviceId, providerAccountId: accountId, actor: STAFF })).ok);
  const p = await provisionMailbox(db, fake, { serviceId, domainId, localPart: "sales", password: PASSWORD, isPrimary: true, idempotencyKey: null, actor: STAFF });
  assert.ok(p.ok && p.value.mailbox.status === "active");
  const moved = await setServiceProviderAccount(db, { serviceId, providerAccountId: null, actor: STAFF });
  assert.ok(!moved.ok && moved.code === "mailboxes_exist");

  const detail = await getServiceDetail(db, serviceId, env);
  assert.equal(detail!.provider.account!.id, accountId);
  assert.ok(!JSON.stringify(detail).includes(TOKEN));
});

async function activeMailbox() {
  const ctx = await withAccount();
  ctx.fake.name = "purelymail";
  assert.ok((await setServiceProviderAccount(ctx.db, { serviceId: ctx.serviceId, providerAccountId: ctx.accountId, actor: STAFF })).ok);
  const p = await provisionMailbox(ctx.db, ctx.fake, { serviceId: ctx.serviceId, domainId: ctx.domainId, localPart: "sales", password: PASSWORD, isPrimary: true, idempotencyKey: null, actor: STAFF });
  assert.ok(p.ok && p.value.mailbox.mail_account_id, "bridged to a webmail account");
  return { ...ctx, mailbox: p.value.mailbox, mailAccountId: p.value.mailbox.mail_account_id! };
}

test("mailbox login: an app password is created and stored encrypted for sending and IMAP; never logged", async () => {
  const { db, env, serviceId, mailbox, mailAccountId, fake } = await activeMailbox();
  const r = await ensureMailboxLogin(db, env, fake, { serviceId, mailboxId: mailbox.id, actor: STAFF });
  assert.ok(r.ok && !r.value.rotated);
  assert.equal(fake.logins.length, 1);

  const row = db.raw.prepare(`SELECT * FROM mail_account_credentials WHERE account_id = ?`).get(mailAccountId) as Record<string, string>;
  assert.ok(!row.secret_ciphertext.includes("app-pw-1"));
  assert.equal(row.username, "sales@acme.ph");
  const loaded = await loadAccountCredential(env, mailAccountId, "sales@acme.ph");
  assert.equal(loaded!.smtp.password, "app-pw-1");
  assert.equal(loaded!.imap!.host, "imap.example.test");

  // Sending uses it with no MAIL_SMTP_PROFILES_JSON at all.
  const smtp = await resolveAccountSmtpConfig(env, { id: mailAccountId, email_address: "sales@acme.ph", smtp_profile: "anything" });
  assert.equal(smtp!.host, "smtp.example.test");

  // Asking again without rotate is a no-op.
  const again = await ensureMailboxLogin(db, env, fake, { serviceId, mailboxId: mailbox.id, actor: STAFF });
  assert.ok(again.ok && !again.value.rotated);
  assert.equal(fake.logins.length, 1);

  const logs = all(db, `SELECT * FROM email_provisioning_logs WHERE operation = 'create_login'`);
  assert.equal(logs.length, 1);
  assert.ok(!JSON.stringify(logs).includes("app-pw-1"));
});

test("mailbox login: rotate stores the new one first, then revokes the old one", async () => {
  const { db, env, serviceId, mailbox, mailAccountId, fake } = await activeMailbox();
  assert.ok((await ensureMailboxLogin(db, env, fake, { serviceId, mailboxId: mailbox.id, actor: STAFF })).ok);
  const r = await ensureMailboxLogin(db, env, fake, { serviceId, mailboxId: mailbox.id, actor: STAFF, rotate: true });
  assert.ok(r.ok && r.value.rotated && r.value.oldLoginRevoked === true);
  assert.deepEqual(fake.revoked, ["app-pw-1"]);
  assert.equal((await loadAccountCredential(env, mailAccountId, "sales@acme.ph"))!.smtp.password, "app-pw-2");

  // A failed revoke still leaves the new login in place and is logged.
  fake.revokeBehavior = { code: "unavailable", message: "down", outcome: "not_performed", retryable: true };
  const r2 = await ensureMailboxLogin(db, env, fake, { serviceId, mailboxId: mailbox.id, actor: STAFF, rotate: true });
  assert.ok(r2.ok && r2.value.oldLoginRevoked === false);
  assert.equal((await loadAccountCredential(env, mailAccountId, "sales@acme.ph"))!.smtp.password, "app-pw-3");
  assert.equal(all(db, `SELECT id FROM email_provisioning_logs WHERE operation = 'revoke_login' AND outcome = 'failed'`).length, 1);
});

test("mailbox login: refused without the master key; a provider failure stores nothing", async () => {
  const { db, env, serviceId, mailbox, mailAccountId, fake } = await activeMailbox();
  const noKey = await ensureMailboxLogin(db, { DB: db }, fake, { serviceId, mailboxId: mailbox.id, actor: STAFF });
  assert.ok(!noKey.ok && noKey.status === 503);
  fake.loginBehavior = { code: "auth_failed", message: "Invalid token", outcome: "not_performed", retryable: false };
  const failed = await ensureMailboxLogin(db, env, fake, { serviceId, mailboxId: mailbox.id, actor: STAFF });
  assert.ok(!failed.ok);
  assert.equal(all(db, `SELECT account_id FROM mail_account_credentials WHERE account_id = ?`, mailAccountId).length, 0);
  assert.equal(all(db, `SELECT id FROM email_provisioning_logs WHERE operation = 'create_login' AND outcome = 'failed'`).length, 1);
});

test("deleting a mailbox at the provider removes its stored login", async () => {
  const { db, env, serviceId, mailbox, mailAccountId, fake } = await activeMailbox();
  assert.ok((await ensureMailboxLogin(db, env, fake, { serviceId, mailboxId: mailbox.id, actor: STAFF })).ok);
  const d = await deleteMailbox(db, fake, { serviceId, mailboxId: mailbox.id, reason: "client left", actor: STAFF });
  assert.ok(d.ok && d.value.mailbox.status === "deleted");
  assert.equal(all(db, `SELECT account_id FROM mail_account_credentials WHERE account_id = ?`, mailAccountId).length, 0);
});

test("imap sync reads with the stored login, ahead of any env profile", async () => {
  const { db, env, serviceId, mailbox, fake } = await activeMailbox();
  assert.ok((await ensureMailboxLogin(db, env, fake, { serviceId, mailboxId: mailbox.id, actor: STAFF })).ok);
  const seen: ImapConfig[] = [];
  const fetchNew = async (config: ImapConfig, opts: ImapFetchOptions): Promise<ImapFetchResult> => {
    seen.push(config);
    return { uidValidity: 1, uidValidityChanged: false, messages: [], skipped: [], remaining: 0, lastUid: opts.afterUid };
  };
  const workerEnv = { ...env, MAIL_ATTACHMENTS: {} as R2Bucket, MAIL_SMTP_PROFILES_JSON: JSON.stringify({ x: { host: "smtp.other", username: "nope", password: "nope" } }) };
  const r = await runImapPollSync(workerEnv, fetchNew);
  assert.equal(r.mailboxes.length, 1);
  assert.deepEqual({ host: seen[0]!.host, username: seen[0]!.username, password: seen[0]!.password }, { host: "imap.example.test", username: "sales@acme.ph", password: "app-pw-1" });
});

test("check records the result on the account", async () => {
  const { db, env, accountId, factory, fake } = await withAccount();
  fake.checkBehavior = { code: "auth_failed", message: "Token revoked", outcome: "not_performed", retryable: false };
  const r = await checkProviderAccount(db, env, accountId, factory);
  assert.ok(r.ok && !r.value.ok);
  const row = db.raw.prepare(`SELECT last_check_error, last_checked_at FROM email_provider_accounts WHERE id = ?`).get(accountId) as Record<string, string | null>;
  assert.ok(row.last_checked_at);
  assert.match(row.last_check_error ?? "", /revoked/i);
});
