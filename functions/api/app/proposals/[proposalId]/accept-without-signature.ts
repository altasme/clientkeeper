// Cloudflare Pages Function:
// POST /api/app/proposals/:proposalId/accept-without-signature
//   { reason, createClient?, client?: { fullName, businessName, email, phone? } }
//
// [2026-12-10] CLAUDE.md §41. Some clients pay directly without ever
// signing the proposal. Staff (owner/admin) can then mark a published,
// unsigned proposal as accepted. It is NOT a signature and is never shown
// as one:
//   - no proposal_signatures row is written;
//   - proposals.signature_override_at/_by/_reason record who did it, when
//     and why (the reason is required);
//   - status becomes 'signed', so everything downstream treats the
//     proposal as accepted, exactly as after a real signature.
//
// Client record, matching what a real signature does (§26):
//   - a standalone proposal (no client, no lead) always gets one, from
//     the client details sent here (prefilled from its prospect fields);
//   - a lead's proposal gets one only when createClient is true, and the
//     lead is then marked 'converted';
//   - a client-backed proposal already has one.
// An existing client with the same email (case-insensitive) is linked
// instead of creating a duplicate; its stored phone is kept.
//
// Republishing the proposal (publish.ts) clears the override along with
// the acceptance, like it clears a real signature's effect.

import type { StaffUser } from "../../../../_lib/roles";
import { isMyCafeAdmin } from "../../../../_lib/roles";

interface Env {
  DB?: D1Database;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OVERRIDABLE = ["published", "sent", "expired"];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function normalizeParam(value: string | string[]): string {
  return Array.isArray(value) ? value[0]! : value;
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export const onRequestPost: PagesFunction<Env, "proposalId", { staffUser: StaffUser }> = async ({ request, env, params, data }) => {
  if (!env.DB) return jsonResponse(500, { error: "Not configured" });
  if (!isMyCafeAdmin(data.staffUser)) return jsonResponse(403, { error: "Only owners and admins can accept a proposal without a signature." });
  const db = env.DB;
  const proposalId = normalizeParam(params.proposalId);

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: "Invalid request body" });
  }
  const reason = text(body.reason, 500);
  if (!reason) return jsonResponse(400, { error: "Say why it is accepted without a signature (e.g. paid directly by GCash)." });

  const proposal = await db
    .prepare(`SELECT id, client_id, lead_id, title, status, current_version FROM proposals WHERE id = ?`)
    .bind(proposalId)
    .first<{ id: string; client_id: string | null; lead_id: string | null; title: string; status: string; current_version: number }>();
  if (!proposal) return jsonResponse(404, { error: "Proposal not found" });
  if (proposal.status === "signed") return jsonResponse(409, { error: "This proposal is already signed or accepted." });
  if (!OVERRIDABLE.includes(proposal.status) || proposal.current_version < 1) {
    return jsonResponse(409, { error: `Only a published proposal can be accepted without a signature (this one is ${proposal.status}).` });
  }

  const now = new Date().toISOString();
  const actorId = data.staffUser.id;
  const statements: D1PreparedStatement[] = [];
  let clientId = proposal.client_id;
  let createdClient = false;
  const wantClient = !proposal.client_id && (!proposal.lead_id || body.createClient === true);

  if (wantClient) {
    const c = (body.client ?? {}) as Record<string, unknown>;
    const fullName = text(c.fullName, 200);
    const businessName = text(c.businessName, 200);
    const email = text(c.email, 320);
    const phone = text(c.phone, 50);
    if (!fullName) return jsonResponse(400, { error: "Client name is required to create the client." });
    if (!businessName) return jsonResponse(400, { error: "Business name is required to create the client." });
    if (!email || !EMAIL_RE.test(email)) return jsonResponse(400, { error: "A valid email is required to create the client." });

    const existing = await db.prepare(`SELECT id FROM clients WHERE LOWER(email) = LOWER(?)`).bind(email).first<{ id: string }>();
    if (existing) {
      clientId = existing.id;
      if (phone) statements.push(db.prepare(`UPDATE clients SET mobile = COALESCE(mobile, ?), updated_at = ? WHERE id = ?`).bind(phone, now, clientId));
    } else {
      clientId = crypto.randomUUID();
      createdClient = true;
      const projectId = crypto.randomUUID();
      statements.push(
        db
          .prepare(`INSERT INTO clients (id, email, full_name, business_name, mobile, invitation_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`)
          .bind(clientId, email, fullName, businessName, phone || null, now, now),
        db.prepare(`INSERT INTO projects (id, client_id, stage, created_at, updated_at) VALUES (?, ?, 'payment_received', ?, ?)`).bind(projectId, clientId, now, now),
        db
          .prepare(`INSERT INTO stage_history (id, project_id, from_stage, to_stage, actor_id, reason, created_at) VALUES (?, ?, NULL, 'payment_received', ?, ?, ?)`)
          .bind(crypto.randomUUID(), projectId, actorId, `Proposal accepted without signature: ${reason}`.slice(0, 500), now)
      );
    }
    if (proposal.lead_id) {
      statements.push(db.prepare(`UPDATE leads SET status = 'converted', updated_at = ? WHERE id = ?`).bind(now, proposal.lead_id));
    }
  }

  if (clientId !== proposal.client_id) statements.push(db.prepare(`UPDATE proposals SET client_id = ? WHERE id = ?`).bind(clientId, proposalId));
  if (clientId) {
    statements.push(
      db
        .prepare(`INSERT INTO client_activity (id, client_id, type, description, actor_id, created_at) VALUES (?, ?, 'proposal_accepted_without_signature', ?, ?, ?)`)
        .bind(crypto.randomUUID(), clientId, `Proposal "${proposal.title}" accepted without a signature: ${reason}`.slice(0, 1000), actorId, now)
    );
  }
  statements.push(
    db
      .prepare(`INSERT INTO audit_log (id, actor_id, action, entity_type, entity_id, before, after, reason, created_at) VALUES (?, ?, 'proposal_accepted_without_signature', 'proposal', ?, ?, ?, ?, ?)`)
      .bind(
        crypto.randomUUID(),
        actorId,
        proposalId,
        JSON.stringify({ status: proposal.status, clientId: proposal.client_id }),
        JSON.stringify({ status: "signed", clientId, createdClient, leadConverted: Boolean(wantClient && proposal.lead_id) }),
        reason,
        now
      )
  );

  // Claim the proposal first, guarded on the status read above, so a
  // signature arriving at the same moment wins and nothing else is written.
  const claimed = await db
    .prepare(
      `UPDATE proposals SET status = 'signed', signature_override_at = ?, signature_override_by = ?, signature_override_reason = ?, updated_at = ?
       WHERE id = ? AND status = ?`
    )
    .bind(now, actorId, reason, now, proposalId, proposal.status)
    .run();
  if ((claimed.meta.changes ?? 0) === 0) return jsonResponse(409, { error: "This proposal changed while you were working. Refresh and try again." });
  try {
    await db.batch(statements);
  } catch (err) {
    // Put the proposal back so staff can simply try again.
    await db
      .prepare(`UPDATE proposals SET status = ?, signature_override_at = NULL, signature_override_by = NULL, signature_override_reason = NULL WHERE id = ? AND signature_override_at = ?`)
      .bind(proposal.status, proposalId, now)
      .run();
    throw err;
  }
  return jsonResponse(200, { status: "signed", clientId, createdClient });
};
