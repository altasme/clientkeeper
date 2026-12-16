// Cloudflare Pages Function: POST /api/app/bills/:id/milestones/:milestoneId/mark-unpaid
//
// The spec's "Mark as Unpaid / Pending" correction action. A reason is
// required — every manual status change on this feature is auditable,
// never silent (clienthub's bill_receipts schema comment). Voids the
// milestone's issued receipt rather than deleting it: the spec's own
// "never modify an already-issued receipt silently" rule applies to
// unwinding one too, so the original stays on record, just marked voided,
// with who/when/why. If marking this milestone unpaid was the thing that
// had the bill itself showing 'paid', the bill reverts to 'pending' too.

import type { StaffUser } from "../../../../../../_lib/roles";

interface Env {
  DB?: D1Database;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export const onRequestPost: PagesFunction<Env, "id" | "milestoneId", { staffUser: StaffUser }> = async ({ request, env, params, data }) => {
  if (!env.DB) return jsonResponse(500, { error: "Not configured" });
  const db = env.DB;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: "Invalid request body" });
  }
  const b = body as Record<string, unknown>;
  const reason = typeof b.reason === "string" ? b.reason.trim() : "";
  if (!reason) return jsonResponse(400, { error: "A reason is required to mark a payment as unpaid." });

  const bill = await db.prepare(`SELECT id, client_id, bill_number, status FROM bills WHERE id = ?`).bind(params.id).first<{
    id: string;
    client_id: string | null;
    bill_number: string;
    status: string;
  }>();
  if (!bill) return jsonResponse(404, { error: "Bill not found" });

  const milestone = await db
    .prepare(`SELECT id, bill_id, label, amount_due, status, payment_method, payment_reference, paid_at FROM bill_milestones WHERE id = ? AND bill_id = ?`)
    .bind(params.milestoneId, params.id)
    .first<{ id: string; bill_id: string; label: string; amount_due: number; status: string; payment_method: string | null; payment_reference: string | null; paid_at: string | null }>();
  if (!milestone) return jsonResponse(404, { error: "Milestone not found on this bill." });
  if (milestone.status !== "paid") return jsonResponse(400, { error: "This milestone isn't marked paid, so there's nothing to reverse." });

  const receipt = await db
    .prepare(`SELECT id, receipt_number FROM bill_receipts WHERE milestone_id = ? AND status = 'issued'`)
    .bind(milestone.id)
    .first<{ id: string; receipt_number: string }>();

  const now = new Date().toISOString();

  const statements = [
    db
      .prepare(`UPDATE bill_milestones SET status = 'pending', payment_method = NULL, payment_reference = NULL, paid_at = NULL, marked_paid_by = NULL, updated_at = ? WHERE id = ?`)
      .bind(now, milestone.id),
    // If the bill had flipped to 'paid' (this was its last pending
    // milestone before being paid), reverting this one means it no
    // longer qualifies — back to 'pending'. A bill that was never fully
    // paid (still had other pending milestones) is untouched by this.
    db.prepare(`UPDATE bills SET status = 'pending', paid_at = NULL, updated_at = ? WHERE id = ? AND status = 'paid'`).bind(now, params.id),
  ];
  if (receipt) {
    statements.push(
      db
        .prepare(`UPDATE bill_receipts SET status = 'voided', voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?`)
        .bind(now, data.staffUser.id, reason, receipt.id)
    );
  }
  await db.batch(statements);

  await db
    .prepare(
      `INSERT INTO audit_log (id, actor_id, action, entity_type, entity_id, before, after, reason, created_at)
       VALUES (?, ?, 'bill_milestone_marked_unpaid', 'bill_milestone', ?, ?, ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      data.staffUser.id,
      milestone.id,
      JSON.stringify({ status: "paid", paymentMethod: milestone.payment_method, paymentReference: milestone.payment_reference, paidAt: milestone.paid_at, voidedReceiptNumber: receipt?.receipt_number ?? null }),
      JSON.stringify({ status: "pending" }),
      reason,
      now
    )
    .run();

  if (bill.client_id) {
    await db
      .prepare(`INSERT INTO client_activity (id, client_id, type, description, actor_id, created_at) VALUES (?, ?, 'bill_milestone_unpaid', ?, ?, ?)`)
      .bind(crypto.randomUUID(), bill.client_id, `${milestone.label} on ${bill.bill_number} reverted to unpaid: ${reason}`, data.staffUser.id, now)
      .run();
  }

  return jsonResponse(200, { ok: true });
};
