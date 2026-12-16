// Cloudflare Pages Function: POST /api/app/bills/:id/receipts/:receiptId/resend
//
// The spec's "Resend Receipt via Email" admin action. The PDF itself is
// generated client-side (Cloudflare Workers has no Node runtime, so there
// is no server-side PDF renderer) — ClientKeeper's own browser renders
// the receipt off-screen via html2canvas, same technique already proven
// on the marketing site's proposal PDFs, and this endpoint just emails
// whatever bytes it's handed, after confirming the receipt is real and
// still issued.

import type { StaffUser } from "../../../../../../_lib/roles";
import { sendEmail } from "../../../../../../_lib/email";

interface Env {
  DB?: D1Database;
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_PDF_BASE64_LENGTH = 8_000_000;

export const onRequestPost: PagesFunction<Env, "id" | "receiptId", { staffUser: StaffUser }> = async ({ request, env, params }) => {
  if (!env.DB) return jsonResponse(500, { error: "Not configured" });
  if (!env.RESEND_API_KEY || !env.RESEND_FROM_EMAIL) {
    console.error("bill receipt resend: RESEND_API_KEY/RESEND_FROM_EMAIL not configured");
    return jsonResponse(500, { error: "Email sending isn't configured yet." });
  }
  const db = env.DB;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: "Invalid request body" });
  }
  const b = body as Record<string, unknown>;
  const email = typeof b.email === "string" ? b.email.trim() : "";
  const pdfBase64 = typeof b.pdfBase64 === "string" ? b.pdfBase64 : "";

  if (!EMAIL_RE.test(email)) return jsonResponse(400, { error: "That doesn't look like a valid email address." });
  if (!pdfBase64 || pdfBase64.length > MAX_PDF_BASE64_LENGTH) return jsonResponse(400, { error: "Missing or oversized PDF." });

  const receipt = await db
    .prepare(`SELECT r.id, r.receipt_number, r.status, r.amount, b.bill_number FROM bill_receipts r JOIN bills b ON b.id = r.bill_id WHERE r.id = ? AND r.bill_id = ?`)
    .bind(params.receiptId, params.id)
    .first<{ id: string; receipt_number: string; status: string; amount: number; bill_number: string }>();
  if (!receipt) return jsonResponse(404, { error: "Receipt not found on this bill." });
  if (receipt.status !== "issued") return jsonResponse(400, { error: "This receipt has been voided and can't be resent." });

  try {
    await sendEmail(
      { RESEND_API_KEY: env.RESEND_API_KEY, RESEND_FROM_EMAIL: env.RESEND_FROM_EMAIL },
      {
        to: email,
        subject: `Altaventures Acknowledgment Receipt ${receipt.receipt_number}`,
        html: `<p>Attached is your Acknowledgment Receipt ${receipt.receipt_number} for ₱${receipt.amount}, referencing Bill of Service ${receipt.bill_number}.</p><p>This receipt is not a BIR-issued Service Invoice.</p>`,
        attachments: [{ filename: `${receipt.receipt_number}.pdf`, content: pdfBase64 }],
      }
    );
  } catch (err) {
    console.error("bill receipt resend: Resend call failed", err);
    return jsonResponse(502, { error: "Couldn't send the email right now. Try again in a moment." });
  }

  return jsonResponse(200, { ok: true });
};
