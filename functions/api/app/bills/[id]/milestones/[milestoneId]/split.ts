// Cloudflare Pages Function: POST /api/app/bills/:id/milestones/:milestoneId/split
//
// Staff can generate a milestone on a bill after it was created — the
// operator's own confirmed decision — implemented as splitting an
// existing PENDING milestone into two smaller pending ones, rather than
// an open-ended "add any amount" action. This keeps the invariant
// "sum(bill's milestones' amount_due) === bills.total_amount" trivially
// true forever: a split only ever divides money that was already
// accounted for, never adds net-new money to the contract. A PAID
// milestone can't be split — that money already changed hands.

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

  const splitAmount = typeof b.splitAmount === "number" ? b.splitAmount : NaN;
  const newLabel = typeof b.newLabel === "string" ? b.newLabel.trim() : "";
  const originalLabel = typeof b.originalLabel === "string" && b.originalLabel.trim() ? b.originalLabel.trim() : null;

  if (!Number.isInteger(splitAmount) || splitAmount <= 0) {
    return jsonResponse(400, { error: "The split amount must be a positive whole-peso number." });
  }
  if (!newLabel) return jsonResponse(400, { error: "The new milestone needs a label (e.g. \"Final Payment\")." });

  const milestone = await db
    .prepare(`SELECT id, bill_id, label, amount_due, sort_order, status FROM bill_milestones WHERE id = ? AND bill_id = ?`)
    .bind(params.milestoneId, params.id)
    .first<{ id: string; bill_id: string; label: string; amount_due: number; sort_order: number; status: string }>();
  if (!milestone) return jsonResponse(404, { error: "Milestone not found on this bill." });
  if (milestone.status !== "pending") return jsonResponse(400, { error: "A paid milestone can't be split." });
  if (splitAmount >= milestone.amount_due) {
    return jsonResponse(400, { error: `The split amount must be less than this milestone's own amount (₱${milestone.amount_due}).` });
  }

  const maxSortRow = await db
    .prepare(`SELECT COALESCE(MAX(sort_order), -1) AS max_sort FROM bill_milestones WHERE bill_id = ?`)
    .bind(params.id)
    .first<{ max_sort: number }>();
  const nextSortOrder = (maxSortRow?.max_sort ?? -1) + 1;

  const now = new Date().toISOString();
  const remainingAmount = milestone.amount_due - splitAmount;
  const newMilestoneId = crypto.randomUUID();

  await db.batch([
    db
      .prepare(`UPDATE bill_milestones SET amount_due = ?, label = ?, updated_at = ? WHERE id = ?`)
      .bind(remainingAmount, originalLabel ?? milestone.label, now, milestone.id),
    db
      .prepare(
        `INSERT INTO bill_milestones (id, bill_id, label, amount_due, sort_order, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .bind(newMilestoneId, params.id, newLabel, splitAmount, nextSortOrder, now, now),
  ]);

  await db
    .prepare(
      `INSERT INTO audit_log (id, actor_id, action, entity_type, entity_id, before, after, reason, created_at)
       VALUES (?, ?, 'bill_milestone_split', 'bill_milestone', ?, ?, ?, NULL, ?)`
    )
    .bind(
      crypto.randomUUID(),
      data.staffUser.id,
      milestone.id,
      JSON.stringify({ label: milestone.label, amountDue: milestone.amount_due }),
      JSON.stringify({ remainingLabel: originalLabel ?? milestone.label, remainingAmount, newMilestoneId, newLabel, splitAmount }),
      now
    )
    .run();

  return jsonResponse(200, { ok: true, newMilestoneId });
};
