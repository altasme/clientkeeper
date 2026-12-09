// Purelymail adapter (functions/_lib/emailServices/provider/purelymail.ts,
// CLAUDE.md §39) against a scripted fetch: the request shape Purelymail's
// spec documents, response/error mapping, outcome rules, and a real
// provision through the engine.

import { test } from "node:test";
import assert from "node:assert/strict";
import { PASSWORD, STAFF, seed } from "./helpers";
import { defaultSmtpProfileKey, provisionMailbox } from "../../functions/_lib/emailServices/engine";
import { getEmailProvider } from "../../functions/_lib/emailServices/provider";
import { NotConfiguredProvider } from "../../functions/_lib/emailServices/provider/notConfigured";
import { PurelymailProvider } from "../../functions/_lib/emailServices/provider/purelymail";

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function scripted(responder: (name: string, body: Record<string, unknown>) => { status?: number; json?: unknown; throws?: string }) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url, headers: init.headers as Record<string, string>, body });
    const r = responder(url.split("/").pop()!, body);
    if (r.throws) throw new Error(r.throws);
    return new Response(r.json === undefined ? "not json" : JSON.stringify(r.json), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { calls, provider: new PurelymailProvider({ apiToken: "tok_secret", fetch }) };
}

test("registry: Purelymail only with a hosting account's token; zcom is always the placeholder", () => {
  assert.ok(getEmailProvider("purelymail") instanceof NotConfiguredProvider);
  assert.ok(getEmailProvider("purelymail", null) instanceof NotConfiguredProvider);
  assert.ok(getEmailProvider("purelymail", { apiToken: "" }) instanceof NotConfiguredProvider);
  assert.ok(getEmailProvider("purelymail", { apiToken: "t", accountName: "Main" }) instanceof PurelymailProvider);
  assert.ok(getEmailProvider("zcom", { apiToken: "t" }) instanceof NotConfiguredProvider);
  const custom = getEmailProvider("purelymail", null, "Choose a hosting account first.");
  assert.equal(custom.status().message, "Choose a hosting account first.");
});

test("createMailbox: POST /api/v0/createUser with the token header, local part + domain, no welcome mail", async () => {
  const { calls, provider } = scripted(() => ({ json: { result: {} } }));
  const r = await provider.createMailbox({ providerServiceId: null, domain: "Acme.ph", providerDomainId: null, localPart: "sales", address: "sales@acme.ph", password: "Pw-123456789", storageQuotaMb: null, idempotencyKey: "k" });
  assert.ok(r.ok);
  assert.deepEqual(r.value, { providerServiceId: null, providerMailboxId: "sales@acme.ph", address: "sales@acme.ph", status: "active", storageUsedMb: null, storageQuotaMb: null });
  assert.equal(calls[0]!.url, "https://purelymail.com/api/v0/createUser");
  assert.equal(calls[0]!.headers["Purelymail-Api-Token"], "tok_secret");
  assert.deepEqual(calls[0]!.body, { userName: "sales", domainName: "acme.ph", password: "Pw-123456789", enablePasswordReset: false, enableSearchIndexing: true, sendWelcomeEmail: false });
});

test("full-address calls: delete, password change, details use the full user name", async () => {
  const { calls, provider } = scripted(() => ({ json: { result: { enableSearchIndexing: true } } }));
  assert.ok((await provider.deleteMailbox({ providerServiceId: null, address: "sales@acme.ph", providerMailboxId: "sales@acme.ph" })).ok);
  assert.ok((await provider.changeMailboxPassword({ providerServiceId: null, address: "sales@acme.ph", providerMailboxId: null, password: "N3w-password!" })).ok);
  assert.ok((await provider.getMailboxDetails({ providerServiceId: null, address: "Sales@Acme.ph", providerMailboxId: null })).ok);
  assert.deepEqual(
    calls.map((c) => [c.url.split("/").pop(), c.body]),
    [
      ["deleteUser", { userName: "sales@acme.ph" }],
      ["modifyUser", { userName: "sales@acme.ph", newPassword: "N3w-password!" }],
      ["getUser", { userName: "sales@acme.ph" }],
    ]
  );
});

test("listMailboxes: only this domain's users; listDomains maps names", async () => {
  const { provider } = scripted((name) =>
    name === "listUser" ? { json: { result: { users: ["sales@acme.ph", "info@ACME.ph", "boss@other.ph", "x@notacme.ph"] } } } : { json: { result: { domains: [{ name: "acme.ph", isShared: false }] } } }
  );
  const boxes = await provider.listMailboxes({ providerServiceId: null, domain: "acme.ph", providerDomainId: null });
  assert.ok(boxes.ok);
  assert.deepEqual(boxes.value.map((b) => b.address), ["sales@acme.ph", "info@acme.ph"]);
  const domains = await provider.listDomains({ providerServiceId: null });
  assert.ok(domains.ok);
  assert.deepEqual(domains.value, [{ providerDomainId: "acme.ph", domain: "acme.ph" }]);
});

test("forwarding: a routing rule for exactly this address, keeping a copy when asked", async () => {
  const { calls, provider } = scripted(() => ({ json: { result: {} } }));
  assert.ok((await provider.configureForwarding({ providerServiceId: null, address: "sales@acme.ph", providerMailboxId: null, forwardTo: ["Boss@Gmail.com"], keepCopy: true })).ok);
  assert.deepEqual(calls[0]!.body, { domainName: "acme.ph", prefix: false, matchUser: "sales", targetAddresses: ["sales@acme.ph", "boss@gmail.com"], catchall: false });
});

test("errors: refusals are not_performed with a category; ambiguous failures on writes are unknown; token never leaks", async () => {
  const refusal = (code: string, message: string, status = 400) => scripted(() => ({ status, json: { type: "error", code, message } })).provider;
  const create = (p: PurelymailProvider) => p.createMailbox({ providerServiceId: null, domain: "acme.ph", providerDomainId: null, localPart: "sales", address: "sales@acme.ph", password: "Pw-123456789", storageQuotaMb: null, idempotencyKey: "k" });

  const dup = await create(refusal("userExists", "User already exists"));
  assert.ok(!dup.ok && dup.error.code === "duplicate" && dup.error.outcome === "not_performed");
  const auth = await create(refusal("invalidToken", "Invalid API token", 401));
  assert.ok(!auth.ok && auth.error.code === "auth_failed");
  const pw = await create(refusal("invalidPassword", "Password must be at least 8 characters"));
  assert.ok(!pw.ok && pw.error.code === "invalid_input");
  const credit = await create(refusal("noCredit", "Account credit balance too low"));
  assert.ok(!credit.ok && credit.error.code === "quota_exceeded");

  const net = await create(scripted(() => ({ throws: "connection reset" })).provider);
  assert.ok(!net.ok && net.error.outcome === "unknown" && net.error.code === "unavailable");
  const fiveHundred = await create(scripted(() => ({ status: 502, json: { message: "bad gateway" } })).provider);
  assert.ok(!fiveHundred.ok && fiveHundred.error.outcome === "unknown");
  const garbage = await create(scripted(() => ({ status: 200 })).provider);
  assert.ok(!garbage.ok && garbage.error.outcome === "unknown");

  // Reads: an ambiguous failure changed nothing.
  const readNet = await scripted(() => ({ throws: "dns" })).provider.listDomains({ providerServiceId: null });
  assert.ok(!readNet.ok && readNet.error.outcome === "not_performed" && readNet.error.retryable);

  for (const r of [dup, auth, pw, credit, net, fiveHundred, garbage]) assert.ok(!JSON.stringify(r).includes("tok_secret") && !JSON.stringify(r).includes("Pw-123456789"));
});

test("message API: not_supported (mail is read over IMAP instead)", async () => {
  const { calls, provider } = scripted(() => ({ json: { result: {} } }));
  const r = await provider.listMessages();
  assert.ok(!r.ok && r.error.code === "not_supported");
  assert.equal(calls.length, 0);
});

test("engine: provisioning a mailbox through Purelymail ends active, ready for the IMAP sync", async () => {
  const { db, serviceId, domainId } = await seed({ planId: "growth" });
  const { calls, provider } = scripted(() => ({ json: { result: {} } }));
  const r = await provisionMailbox(db, provider, { serviceId, domainId, localPart: "sales", password: PASSWORD, isPrimary: true, idempotencyKey: null, actor: STAFF });
  assert.ok(r.ok);
  assert.equal(r.value.mailbox.status, "active");
  assert.equal(r.value.mailbox.provider_mailbox_id, "sales@acme.ph");
  assert.equal(r.value.mailbox.inbound_source, "imap_poll_sync");
  assert.equal(calls.length, 1);
  // Linked to webmail at once, under the default profile key, with access for the staff member.
  const acct = db.raw.prepare(`SELECT a.id, a.email_address, a.smtp_profile, a.inbound_enabled FROM mail_accounts a JOIN email_mailboxes m ON m.mail_account_id = a.id WHERE m.id = ?`).get(r.value.mailbox.id) as Record<string, unknown>;
  assert.equal(acct.email_address, "sales@acme.ph");
  assert.equal(acct.smtp_profile, defaultSmtpProfileKey(serviceId, "sales@acme.ph"));
  assert.equal(acct.inbound_enabled, 1);
  assert.equal((db.raw.prepare(`SELECT COUNT(*) AS n FROM mail_account_access WHERE account_id = ? AND user_id = ?`).get(acct.id as string, STAFF.id!) as { n: number }).n, 1);
  // The password went to Purelymail and nowhere else.
  const dump = JSON.stringify([db.raw.prepare(`SELECT * FROM email_mailboxes`).all(), db.raw.prepare(`SELECT * FROM email_provisioning_logs`).all(), db.raw.prepare(`SELECT * FROM email_audit_logs`).all(), db.raw.prepare(`SELECT * FROM mail_accounts`).all()]);
  assert.ok(!dump.includes(PASSWORD));

  // A "user exists" refusal holds the slot for review instead of releasing it.
  const dupProvider = scripted(() => ({ status: 400, json: { code: "userExists", message: "User already exists" } })).provider;
  const r2 = await provisionMailbox(db, dupProvider, { serviceId, domainId, localPart: "info", password: PASSWORD, isPrimary: false, idempotencyKey: null, actor: STAFF });
  assert.ok(r2.ok);
  assert.equal(r2.value.mailbox.status, "needs_review");
  assert.equal(r2.value.mailbox.mail_account_id, null, "no bridge for a mailbox that isn't confirmed");
});

test("UI and engine agree on the default SMTP profile key", async () => {
  const ui = await import("../../src/lib/emailServicesApi");
  for (const [svc, addr] of [["3f2a9c1e-aaaa-bbbb", "sales@acme.ph"], ["X-Y_z", "first.last+tag@b.ph"]] as const) {
    assert.equal(ui.defaultSmtpProfileKey(svc, addr), defaultSmtpProfileKey(svc, addr));
  }
});

test("mailbox login: createAppPassword for the full address; the password comes back only in the result", async () => {
  const { calls, provider } = scripted(() => ({ json: { result: { appPassword: "generated-app-pw" } } }));
  const r = await provider.createMailboxLogin({ providerServiceId: null, address: "Sales@Acme.ph", providerMailboxId: "sales@acme.ph", label: "ClientKeeper webmail" });
  assert.ok(r.ok);
  assert.deepEqual(r.value, { username: "sales@acme.ph", password: "generated-app-pw", smtp: { host: "smtp.purelymail.com", port: 465, security: "tls" }, imap: { host: "imap.purelymail.com", port: 993 } });
  assert.equal(calls[0]!.url, "https://purelymail.com/api/v0/createAppPassword");
  assert.deepEqual(calls[0]!.body, { userHandle: "sales@acme.ph", name: "ClientKeeper webmail" });

  const empty = scripted(() => ({ json: { result: {} } }));
  const r2 = await empty.provider.createMailboxLogin({ providerServiceId: null, address: "sales@acme.ph", providerMailboxId: null, label: "x" });
  assert.ok(!r2.ok && r2.error.outcome === "unknown");
});

test("mailbox login: revoke is deleteAppPassword; checkAccount is checkAccountCredit", async () => {
  const { calls, provider } = scripted((name) => ({ json: { result: name === "checkAccountCredit" ? { credit: "12.50" } : {} } }));
  const revoke = await provider.revokeMailboxLogin({ providerServiceId: null, address: "sales@acme.ph", providerMailboxId: null, password: "old-pw" });
  assert.ok(revoke.ok);
  assert.deepEqual(calls[0]!.body, { userName: "sales@acme.ph", appPassword: "old-pw" });
  const check = await provider.checkAccount();
  assert.ok(check.ok);
  assert.equal(calls[1]!.url, "https://purelymail.com/api/v0/checkAccountCredit");
  const bad = scripted(() => ({ status: 401, json: { type: "error", code: "invalidToken", message: "Invalid token" } }));
  const r = await bad.provider.checkAccount();
  assert.ok(!r.ok && r.error.code === "auth_failed");
});
