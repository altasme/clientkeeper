// Cloudflare Pages Function: GET /api/app/bills/:id
//
// Full detail for one Bill of Service (the BillDetailPage's data source):
// header fields, line items, payment milestones, issued receipts, and the
// public link staff copy to send to the client.

import { deriveBillStatus, PAYMENT_METHOD_LABELS, type PaymentMethod } from "../../../_lib/billReceipts";

interface Env {
  DB?: D1Database;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export const onRequestGet: PagesFunction<Env, "id"> = async ({ env, params }) => {
  if (!env.DB) return jsonResponse(500, { error: "Not configured" });
  const db = env.DB;

  const bill = await db
    .prepare(
      `SELECT b.id, b.bill_number, b.token, b.client_id, b.client_type, b.recipient_name, b.recipient_contact_person,
              b.recipient_tin, b.recipient_email, b.scope_description, b.currency, b.total_amount, b.validity_days,
              b.issue_date, b.expires_at, b.status, b.notes, b.paid_at, b.created_at,
              c.full_name AS client_full_name, c.business_name AS client_business_name
       FROM bills b
       LEFT JOIN clients c ON c.id = b.client_id
       WHERE b.id = ?`
    )
    .bind(params.id)
    .first<Record<string, unknown>>();

  if (!bill) return jsonResponse(404, { error: "Bill not found" });

  const lineItems = await db
    .prepare(`SELECT description, amount FROM bill_line_items WHERE bill_id = ? ORDER BY sort_order ASC`)
    .bind(params.id)
    .all<{ description: string; amount: number }>();

  const milestones = await db
    .prepare(
      `SELECT m.id, m.label, m.amount_due, m.sort_order, m.status, m.payment_method, m.payment_reference, m.paid_at,
              m.marked_paid_by, u.full_name AS marked_paid_by_name,
              r.id AS receipt_id, r.receipt_number
       FROM bill_milestones m
       LEFT JOIN users u ON u.id = m.marked_paid_by
       LEFT JOIN bill_receipts r ON r.milestone_id = m.id AND r.status = 'issued'
       WHERE m.bill_id = ?
       ORDER BY m.sort_order ASC`
    )
    .bind(params.id)
    .all<{
      id: string;
      label: string;
      amount_due: number;
      sort_order: number;
      status: string;
      payment_method: PaymentMethod | null;
      payment_reference: string | null;
      paid_at: string | null;
      marked_paid_by: string | null;
      marked_paid_by_name: string | null;
      receipt_id: string | null;
      receipt_number: string | null;
    }>();

  const receipts = await db
    .prepare(
      `SELECT r.id, r.receipt_number, r.milestone_id, r.status, r.amount, r.currency, r.payment_date, r.payment_method,
              r.payment_reference, r.remaining_balance_after, r.issued_at, r.voided_at, r.void_reason,
              r.client_name_snapshot, r.client_contact_person_snapshot, r.bill_number_snapshot, r.project_description_snapshot,
              iu.full_name AS issued_by_name, vu.full_name AS voided_by_name
       FROM bill_receipts r
       LEFT JOIN users iu ON iu.id = r.issued_by
       LEFT JOIN users vu ON vu.id = r.voided_by
       WHERE r.bill_id = ?
       ORDER BY r.issued_at DESC`
    )
    .bind(params.id)
    .all<{
      id: string;
      receipt_number: string;
      milestone_id: string;
      status: string;
      amount: number;
      client_name_snapshot: string;
      client_contact_person_snapshot: string | null;
      bill_number_snapshot: string;
      project_description_snapshot: string | null;
      currency: string;
      payment_date: string;
      payment_method: PaymentMethod;
      payment_reference: string | null;
      remaining_balance_after: number;
      issued_at: string;
      voided_at: string | null;
      void_reason: string | null;
      issued_by_name: string | null;
      voided_by_name: string | null;
    }>();

  const totalAmount = bill.total_amount as number;
  const amountCollected = milestones.results.filter((m) => m.status === "paid").reduce((sum, m) => sum + m.amount_due, 0);

  return jsonResponse(200, {
    id: bill.id,
    billNumber: bill.bill_number,
    token: bill.token,
    publicUrl: `https://account.altasme.com/bill/${bill.token as string}`,
    clientId: bill.client_id,
    clientFullName: bill.client_full_name,
    clientBusinessName: bill.client_business_name,
    clientType: bill.client_type,
    recipientName: bill.recipient_name,
    recipientContactPerson: bill.recipient_contact_person,
    recipientTin: bill.recipient_tin,
    recipientEmail: bill.recipient_email,
    scopeDescription: bill.scope_description,
    currency: bill.currency,
    totalAmount,
    amountCollected,
    outstandingBalance: totalAmount - amountCollected,
    validityDays: bill.validity_days,
    issueDate: bill.issue_date,
    expiresAt: bill.expires_at,
    status: bill.status,
    derivedStatus: deriveBillStatus(bill.status as string, totalAmount, amountCollected),
    notes: bill.notes,
    paidAt: bill.paid_at,
    createdAt: bill.created_at,
    lineItems: lineItems.results,
    milestones: milestones.results.map((m) => ({
      id: m.id,
      label: m.label,
      amountDue: m.amount_due,
      sortOrder: m.sort_order,
      status: m.status,
      paymentMethod: m.payment_method,
      paymentMethodLabel: m.payment_method ? PAYMENT_METHOD_LABELS[m.payment_method] : null,
      paymentReference: m.payment_reference,
      paidAt: m.paid_at,
      markedPaidByName: m.marked_paid_by_name,
      receiptId: m.receipt_id,
      receiptNumber: m.receipt_number,
    })),
    receipts: receipts.results.map((r) => ({
      id: r.id,
      receiptNumber: r.receipt_number,
      milestoneId: r.milestone_id,
      status: r.status,
      amount: r.amount,
      currency: r.currency,
      paymentDate: r.payment_date,
      paymentMethod: r.payment_method,
      paymentMethodLabel: PAYMENT_METHOD_LABELS[r.payment_method],
      paymentReference: r.payment_reference,
      clientNameSnapshot: r.client_name_snapshot,
      clientContactPersonSnapshot: r.client_contact_person_snapshot,
      billNumberSnapshot: r.bill_number_snapshot,
      projectDescriptionSnapshot: r.project_description_snapshot,
      remainingBalanceAfter: r.remaining_balance_after,
      issuedAt: r.issued_at,
      issuedByName: r.issued_by_name,
      voidedAt: r.voided_at,
      voidReason: r.void_reason,
      voidedByName: r.voided_by_name,
    })),
  });
};
