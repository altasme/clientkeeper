// Cloudflare Pages Function: POST /api/app/bills/:id/milestones/:milestoneId/mark-paid
//
// Manual payment confirmation (GCash preferred, bank transfer on
// request), replacing ganap.net's webhook/reconcile for Bill of Service.
// Staff confirm the money actually arrived before calling this — there is
// no payment gateway behind it anymore, this IS the confirmation. Marking
// a milestone paid always issues its Acknowledgment Receipt in the same
// write (CLAUDE.md's "removed ganap from Bill of Service" section): "no
// duplicate receipt generation for the same collection" is enforced by
// clienthub's own partial unique index on bill_receipts(milestone_id)
// WHERE status = 'issued', not just by this endpoint's own pending-status
// check (defense in depth against a double-click/race).

import type { StaffUser } from "../../../../../../_lib/roles";
import { generateReceiptNumber, isPaymentMethod } from "../../../../../../_lib/billReceipts";

interface Env {
  DB?: D1Database;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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

  const paymentDate = typeof b.paymentDate === "string" ? b.paymentDate.trim() : "";
  const paymentMethod = b.paymentMethod;
  const paymentReference = typeof b.paymentReference === "string" && b.paymentReference.trim() ? b.paymentReference.trim() : null;
  const note = typeof b.note === "string" && b.note.trim() ? b.note.trim() : null;

  if (!DATE_RE.test(paymentDate)) return jsonResponse(400, { error: "Payment date must be a valid YYYY-MM-DD date." });
  if (!isPaymentMethod(paymentMethod)) return jsonResponse(400, { error: "Payment method must be one of gcash, bank_transfer, cash, other." });

  const bill = await db
    .prepare(
      `SELECT id, client_id, bill_number, status, total_amount, recipient_name, recipient_contact_person, recipient_tin,
              scope_description
       FROM bills WHERE id = ?`
    )
    .bind(params.id)
    .first<{
      id: string;
      client_id: string | null;
      bill_number: string;
      status: string;
      total_amount: number;
      recipient_name: string;
      recipient_contact_person: string | null;
      recipient_tin: string | null;
      scope_description: string | null;
    }>();
  if (!bill) return jsonResponse(404, { error: "Bill not found" });
  if (bill.status === "cancelled" || bill.status === "expired") {
    return jsonResponse(400, { error: `This bill is ${bill.status} and can't take a payment.` });
  }

  const milestone = await db
    .prepare(`SELECT id, bill_id, label, amount_due, status FROM bill_milestones WHERE id = ? AND bill_id = ?`)
    .bind(params.milestoneId, params.id)
    .first<{ id: string; bill_id: string; label: string; amount_due: number; status: string }>();
  if (!milestone) return jsonResponse(404, { error: "Milestone not found on this bill." });
  if (milestone.status === "paid") return jsonResponse(400, { error: "This milestone is already marked paid." });

  const now = new Date().toISOString();

  const alreadyPaidRow = await db
    .prepare(`SELECT COALESCE(SUM(amount_due), 0) AS sum FROM bill_milestones WHERE bill_id = ? AND status = 'paid'`)
    .bind(params.id)
    .first<{ sum: number }>();
  const remainingBalanceAfter = bill.total_amount - (alreadyPaidRow?.sum ?? 0) - milestone.amount_due;

  const receiptNumber = await generateReceiptNumber(db);
  const receiptId = crypto.randomUUID();

  await db.batch([
    db
      .prepare(`UPDATE bill_milestones SET status = 'paid', payment_method = ?, payment_reference = ?, paid_at = ?, marked_paid_by = ?, updated_at = ? WHERE id = ?`)
      .bind(paymentMethod, paymentReference, paymentDate, data.staffUser.id, now, milestone.id),
    db
      .prepare(
        `INSERT INTO bill_receipts (
           id, receipt_number, bill_id, milestone_id, status, amount, currency, payment_date, payment_method, payment_reference,
           client_name_snapshot, client_contact_person_snapshot, client_tin_snapshot, bill_number_snapshot,
           project_description_snapshot, remaining_balance_after, issued_by, issued_at
         ) VALUES (?, ?, ?, ?, 'issued', ?, 'PHP', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        receiptId,
        receiptNumber,
        params.id,
        milestone.id,
        milestone.amount_due,
        paymentDate,
        paymentMethod,
        paymentReference,
        bill.recipient_name,
        bill.recipient_contact_person,
        bill.recipient_tin,
        bill.bill_number,
        bill.scope_description,
        remainingBalanceAfter,
        data.staffUser.id,
        now
      ),
    // Flips the bill itself to 'paid' only once every OTHER milestone is
    // already paid too — excluding this milestone's own id from the
    // subquery, rather than relying on statement-ordering within the
    // batch, so this check is correct regardless of execution order.
    db
      .prepare(
        `UPDATE bills SET status = 'paid', paid_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'
           AND NOT EXISTS (SELECT 1 FROM bill_milestones WHERE bill_id = ? AND status = 'pending' AND id != ?)`
      )
      .bind(now, now, params.id, params.id, milestone.id),
  ]);

  await db
    .prepare(
      `INSERT INTO audit_log (id, actor_id, action, entity_type, entity_id, before, after, reason, created_at)
       VALUES (?, ?, 'bill_milestone_marked_paid', 'bill_milestone', ?, ?, ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      data.staffUser.id,
      milestone.id,
      JSON.stringify({ status: "pending" }),
      JSON.stringify({ status: "paid", paymentMethod, paymentReference, paymentDate, receiptNumber }),
      note,
      now
    )
    .run();

  if (bill.client_id) {
    await db
      .prepare(`INSERT INTO client_activity (id, client_id, type, description, actor_id, created_at) VALUES (?, ?, 'bill_milestone_paid', ?, ?, ?)`)
      .bind(
        crypto.randomUUID(),
        bill.client_id,
        `${milestone.label} on ${bill.bill_number} marked paid (₱${milestone.amount_due}), receipt ${receiptNumber} issued`,
        data.staffUser.id,
        now
      )
      .run();
  }

  return jsonResponse(200, { ok: true, receiptNumber });
};
