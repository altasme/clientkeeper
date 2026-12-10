// Acknowledgment Receipt numbering + the shared payment-method vocabulary,
// used by every endpoint that can issue one (bills/[id]/milestones/
// [milestoneId]/mark-paid.ts today; a future reissue-after-void action
// would reuse the same generateReceiptNumber). Mirrors
// functions/api/app/bills/index.ts's own generateBillNumber — same
// {prefix}-{Manila year}-{seq} shape and the same "COUNT(*) + 1, no
// transaction" tolerance already accepted there for a single-operator,
// low-concurrency tool. See CLAUDE.md's "removed ganap from Bill of
// Service, added milestones + receipts" section.

const MANILA_YEAR_FORMATTER = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric" });

export async function generateReceiptNumber(db: D1Database): Promise<string> {
  const year = MANILA_YEAR_FORMATTER.format(new Date());
  const prefix = `ALTAV-AR-${year}-`;
  const row = await db.prepare(`SELECT COUNT(*) AS count FROM bill_receipts WHERE receipt_number LIKE ?`).bind(`${prefix}%`).first<{ count: number }>();
  const seq = (row?.count ?? 0) + 1;
  return `${prefix}${String(seq).padStart(3, "0")}`;
}

// GCash is the primary, recommended method (the operator's own real
// account: 09212836683, Van Da Vinci Amaranto); bank transfer is
// available on request. Both are genuinely manual — staff confirm the
// money actually arrived before marking a milestone paid, there is no
// payment gateway behind either option anymore.
export type PaymentMethod = "gcash" | "bank_transfer" | "cash" | "other";
export const PAYMENT_METHODS: PaymentMethod[] = ["gcash", "bank_transfer", "cash", "other"];

export function isPaymentMethod(value: unknown): value is PaymentMethod {
  return typeof value === "string" && (PAYMENT_METHODS as string[]).includes(value);
}

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  gcash: "GCash",
  bank_transfer: "Bank Transfer",
  cash: "Cash",
  other: "Other",
};

// "Partially paid" is deliberately never stored in bills.status (see the
// schema's own comment on why — a CHECK-constraint change on a live
// table). It's computed here, the one place both the bill list and detail
// endpoints derive it from, so the two can't disagree.
export type DerivedBillStatus = "pending" | "partially_paid" | "paid" | "expired" | "cancelled";

export function deriveBillStatus(status: string, totalAmount: number, amountCollected: number): DerivedBillStatus {
  if (status === "pending" && amountCollected > 0 && amountCollected < totalAmount) return "partially_paid";
  return status as DerivedBillStatus;
}
