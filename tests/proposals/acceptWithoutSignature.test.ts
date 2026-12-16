// Accept a proposal without a signature (CLAUDE.md §41). The proposal
// tables live in clienthub's schema, not in this repo's fixture, so they
// are declared here with the columns the routes use, plus the real
// 2026-12-10 migration applied on top.

import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { newDb } from "../emailServices/d1Shim";
import { onRequestPost as accept } from "../../functions/api/app/proposals/[proposalId]/accept-without-signature";
import { onRequestGet as getDetail } from "../../functions/api/app/proposals/[proposalId]";
import { onRequestPost as publish } from "../../functions/api/app/proposals/[proposalId]/publish";

function db() {
  const d = newDb();
  d.raw.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, client_id TEXT REFERENCES clients(id), stage TEXT NOT NULL, created_at TEXT, updated_at TEXT);
    CREATE TABLE stage_history (id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id), from_stage TEXT, to_stage TEXT, actor_id TEXT, reason TEXT, created_at TEXT);
    CREATE TABLE leads (id TEXT PRIMARY KEY, full_name TEXT, business_name TEXT, email TEXT, phone TEXT, source TEXT, status TEXT NOT NULL DEFAULT 'new', notes TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE proposals (id TEXT PRIMARY KEY, client_id TEXT REFERENCES clients(id), lead_id TEXT REFERENCES leads(id), prospect_full_name TEXT, prospect_business_name TEXT, prospect_email TEXT, prospect_phone TEXT,
      slug TEXT, access_token TEXT, title TEXT NOT NULL, content_html TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK (status IN ('draft','published','sent','signed','declined','expired','revoked')),
      current_version INTEGER NOT NULL DEFAULT 0, questionnaire_id TEXT, expires_at TEXT, payment_enabled INTEGER NOT NULL DEFAULT 0, payment_amount_label TEXT NOT NULL DEFAULT '',
      payment_gcash_number TEXT NOT NULL DEFAULT '', payment_gcash_account_name TEXT NOT NULL DEFAULT '', payment_bank_note TEXT NOT NULL DEFAULT '', payment_marked_paid_at TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE proposal_versions (id TEXT PRIMARY KEY, proposal_id TEXT, version_number INTEGER, title TEXT, content_html TEXT, created_by TEXT, created_at TEXT);
    CREATE TABLE proposal_signatures (id TEXT PRIMARY KEY, proposal_id TEXT, version_id TEXT, signer_name TEXT, signer_title TEXT, signature_data_url TEXT, ip_address TEXT, signed_at TEXT);
  `);
  d.raw.exec(readFileSync("docs/migrations/2026-12-10-proposal-signature-override.sql", "utf8"));
  const now = "2026-12-10T00:00:00Z";
  d.raw.prepare(`INSERT INTO users (id, email, full_name, role, created_at) VALUES ('u_owner','o@x','Olive Owner','owner',?), ('u_sales','s@x','Sam','sales',?)`).run(now, now);
  return d;
}
const OWNER = { id: "u_owner", role: "owner" };
const SALES = { id: "u_sales", role: "sales" };
async function call(d: ReturnType<typeof db>, id: string, body: unknown, user = OWNER) {
  const res = await (accept as any)({ request: new Request("http://x", { method: "POST", body: JSON.stringify(body) }), env: { DB: d }, params: { proposalId: id }, data: { staffUser: user } });
  return { status: res.status, json: await res.json() };
}
function proposal(d: ReturnType<typeof db>, id: string, f: Record<string, unknown>) {
  const row = { id, title: "Website build", content_html: "<p>x</p>", status: "published", current_version: 1, client_id: null, lead_id: null, prospect_full_name: null, prospect_business_name: null, prospect_email: null, prospect_phone: null, ...f };
  d.raw.prepare(`INSERT INTO proposals (id, title, content_html, status, current_version, client_id, lead_id, prospect_full_name, prospect_business_name, prospect_email, prospect_phone, slug, access_token, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 's', 't', 'x', 'x')`).run(row.id, row.title, row.content_html, row.status, row.current_version, row.client_id, row.lead_id, row.prospect_full_name, row.prospect_business_name, row.prospect_email, row.prospect_phone);
}
const one = (d: ReturnType<typeof db>, sql: string, ...a: unknown[]) => d.raw.prepare(sql).get(...(a as string[])) as Record<string, any>;

test("standalone: creates client+project, marks signed with override, no signature row, audited", async () => {
  const d = db();
  proposal(d, "p1", { prospect_full_name: "Ana", prospect_business_name: "Acme", prospect_email: "ana@acme.ph", prospect_phone: "0917" });
  assert.equal((await call(d, "p1", { reason: "x", client: {} }, SALES)).status, 403);
  assert.equal((await call(d, "p1", { reason: "" })).status, 400);
  const r = await call(d, "p1", { reason: "Paid by GCash", client: { fullName: "Ana", businessName: "Acme", email: "ana@acme.ph", phone: "0917" } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.createdClient, true);
  const p = one(d, `SELECT * FROM proposals WHERE id='p1'`);
  assert.equal(p.status, "signed");
  assert.equal(p.client_id, r.json.clientId);
  assert.equal(p.signature_override_reason, "Paid by GCash");
  assert.equal(one(d, `SELECT COUNT(*) n FROM proposal_signatures`).n, 0);
  assert.equal(one(d, `SELECT stage FROM projects WHERE client_id=?`, r.json.clientId).stage, "payment_received");
  assert.equal(one(d, `SELECT COUNT(*) n FROM audit_log WHERE action='proposal_accepted_without_signature'`).n, 1);
  assert.equal(one(d, `SELECT COUNT(*) n FROM client_activity WHERE type='proposal_accepted_without_signature'`).n, 1);
  assert.equal((await call(d, "p1", { reason: "again", client: { fullName: "Ana", businessName: "Acme", email: "ana@acme.ph" } })).status, 409);

  const g = await (getDetail as any)({ env: { DB: d }, params: { proposalId: "p1" } });
  const detail = await g.json();
  assert.equal(detail.signatureOverride.byName, "Olive Owner");
  assert.equal(detail.signature, null);

  // republish clears the override
  await (publish as any)({ env: { DB: d }, params: { proposalId: "p1" }, data: { staffUser: OWNER } });
  const after = one(d, `SELECT status, signature_override_at FROM proposals WHERE id='p1'`);
  assert.equal(after.status, "published");
  assert.equal(after.signature_override_at, null);
});

test("standalone: an existing client with that email is linked, not duplicated", async () => {
  const d = db();
  d.raw.prepare(`INSERT INTO clients (id, email, full_name, business_name, created_at, updated_at) VALUES ('c1','ANA@acme.ph','Ana','Acme','x','x')`).run();
  proposal(d, "p1", {});
  const r = await call(d, "p1", { reason: "Paid", client: { fullName: "Ana", businessName: "Acme", email: "ana@acme.ph", phone: "0917" } });
  assert.equal(r.json.clientId, "c1");
  assert.equal(r.json.createdClient, false);
  assert.equal(one(d, `SELECT COUNT(*) n FROM clients`).n, 1);
  assert.equal(one(d, `SELECT mobile FROM clients WHERE id='c1'`).mobile, "0917");
});

test("lead: client only when asked; then lead converted. Drafts can't be overridden", async () => {
  const d = db();
  d.raw.prepare(`INSERT INTO leads (id, full_name, business_name, email, status) VALUES ('l1','Ben','Beta','ben@beta.ph','qualified')`).run();
  proposal(d, "p1", { lead_id: "l1" });
  proposal(d, "p2", { lead_id: "l1" });
  proposal(d, "p3", { status: "draft", current_version: 0, lead_id: "l1" });
  const r1 = await call(d, "p1", { reason: "Paid cash" });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.clientId, null);
  assert.equal(one(d, `SELECT status FROM leads WHERE id='l1'`).status, "qualified");
  const r2 = await call(d, "p2", { reason: "Paid", createClient: true, client: { fullName: "Ben", businessName: "Beta", email: "ben@beta.ph" } });
  assert.equal(r2.json.createdClient, true);
  assert.equal(one(d, `SELECT status FROM leads WHERE id='l1'`).status, "converted");
  assert.equal((await call(d, "p3", { reason: "x" })).status, 409);
});
