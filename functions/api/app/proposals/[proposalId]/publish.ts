// Cloudflare Pages Function: POST /api/app/proposals/:proposalId/publish
//
// [2026-10-15] Flattened out of /clients/:id/proposals/:proposalId/
// publish for the same reason as the sibling detail endpoint -- a
// proposal can now belong to a client or a lead (CLAUDE.md §25), so it's
// resolved by its own id rather than requiring a client parent in the
// URL. The `client_activity` timeline entry is written only when the
// proposal actually has a client_id; a lead-backed proposal has no
// client timeline to write to, and there is no equivalent "lead
// activity" table in this schema -- the global `audit_log` entry below
// still records the action regardless of which parent the proposal has.
//
// Snapshots the current draft buffer (proposals.title/content_html) into
// a new, immutable proposal_versions row and flips status to
// 'published' -- the client-facing page always renders the LATEST
// version, never the live draft directly, so an admin can keep editing
// after publish without the client seeing half-finished changes until
// the next publish. Republishing a 'signed' proposal is the documented
// "material revision" path (CLAUDEproposalquestionnaire.md's "do not
// allow published or signed proposals to be silently modified...
// require a new acceptance"): it resets status to 'published', leaving
// the prior proposal_signatures row untouched as the historical record
// of what was actually accepted before, and the client must sign again
// against the new version.
//
// [2026-10-29] Also blocks publishing with payment_enabled on but no
// payment_amount_label set, and clears payment_marked_paid_at on a
// republish of a previously-signed proposal -- see CLAUDE.md §27.

import type { StaffUser } from "../../../../_lib/roles";

interface Env {
  DB?: D1Database;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function normalizeParam(value: string | string[]): string {
  return Array.isArray(value) ? value[0]! : value;
}

export const onRequestPost: PagesFunction<Env, "proposalId", { staffUser: StaffUser }> = async ({ env, params, data }) => {
  if (!env.DB) return jsonResponse(500, { error: "Not configured" });
  const db = env.DB;
  const proposalId = normalizeParam(params.proposalId);

  const proposal = await db
    .prepare(`SELECT id, client_id, title, content_html, status, current_version, payment_enabled, payment_amount_label FROM proposals WHERE id = ?`)
    .bind(proposalId)
    .first<{
      id: string;
      client_id: string | null;
      title: string;
      content_html: string;
      status: string;
      current_version: number;
      payment_enabled: number;
      payment_amount_label: string;
    }>();
  if (!proposal) return jsonResponse(404, { error: "Proposal not found" });
  if (["expired", "revoked"].includes(proposal.status)) {
    return jsonResponse(409, { error: `Cannot publish a proposal that is ${proposal.status}.` });
  }
  if (!proposal.content_html.trim()) return jsonResponse(400, { error: "Write the proposal content before publishing." });
  // [2026-10-29] CLAUDE.md §27: a blank "Amount: " on a live client-facing
  // payment screen would look unfinished, exactly the thing that payment
  // screen's whole purpose (convincing, easy to sell) argues against --
  // same spirit as the content-html check just above.
  if (proposal.payment_enabled && !proposal.payment_amount_label.trim()) {
    return jsonResponse(400, { error: "Set a payment amount before publishing, or turn off the payment request for this proposal." });
  }

  const now = new Date().toISOString();
  const versionNumber = proposal.current_version + 1;
  const versionId = crypto.randomUUID();
  const wasSigned = proposal.status === "signed";
  const newStatus = "published";

  await db
    .prepare(`INSERT INTO proposal_versions (id, proposal_id, version_number, title, content_html, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(versionId, proposalId, versionNumber, proposal.title, proposal.content_html, data.staffUser.id, now)
    .run();

  // [2026-10-29] A republish of an already-signed proposal (wasSigned)
  // also clears payment_marked_paid_at, same reasoning as why it forces
  // a fresh signature: the client's "I paid" claim was against the old
  // terms, and republishing a brand-new (never-signed) proposal has
  // nothing to clear in the first place.
  await db
    .prepare(
      wasSigned
        ? `UPDATE proposals SET status = ?, current_version = ?, payment_marked_paid_at = NULL, updated_at = ? WHERE id = ?`
        : `UPDATE proposals SET status = ?, current_version = ?, updated_at = ? WHERE id = ?`
    )
    .bind(newStatus, versionNumber, now, proposalId)
    .run();
  // [2026-12-10] §41: a republish also ends an acceptance-without-signature,
  // like it ends a real one. Skipped quietly if the columns don't exist yet.
  if (wasSigned) {
    try {
      await db.prepare(`UPDATE proposals SET signature_override_at = NULL, signature_override_by = NULL, signature_override_reason = NULL WHERE id = ?`).bind(proposalId).run();
    } catch {
      /* migration 2026-12-10 not run yet: nothing to clear */
    }
  }

  if (proposal.client_id) {
    await db
      .prepare(`INSERT INTO client_activity (id, client_id, type, description, actor_id, created_at) VALUES (?, ?, 'proposal_published', ?, ?, ?)`)
      .bind(
        crypto.randomUUID(),
        proposal.client_id,
        wasSigned ? `Proposal "${proposal.title}" revised (v${versionNumber}) -- client must re-sign` : `Proposal "${proposal.title}" published (v${versionNumber})`,
        data.staffUser.id,
        now
      )
      .run();
  }

  await db
    .prepare(`INSERT INTO audit_log (id, actor_id, action, entity_type, entity_id, before, after, reason, created_at) VALUES (?, ?, 'proposal_published', 'proposal', ?, ?, ?, NULL, ?)`)
    .bind(crypto.randomUUID(), data.staffUser.id, proposalId, JSON.stringify({ status: proposal.status }), JSON.stringify({ status: newStatus, versionNumber }), now)
    .run();

  return jsonResponse(200, { status: newStatus, versionNumber });
};
