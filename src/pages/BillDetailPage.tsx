import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  fetchBillDetail,
  cancelBill,
  splitBillMilestone,
  markBillMilestonePaid,
  markBillMilestoneUnpaid,
  resendBillReceipt,
  type BillDetail,
  type DerivedBillStatus,
  type BillMilestone,
  type BillReceipt,
  type PaymentMethod,
} from "../lib/api";
import { generateReceiptPdfBase64, generateReceiptImageDataUrl } from "../lib/receiptPdf";

const STATUS_STYLES: Record<DerivedBillStatus, string> = {
  pending: "bg-amber-100 text-amber-700",
  partially_paid: "bg-blue-100 text-blue-700",
  paid: "bg-green-100 text-green-700",
  expired: "bg-ink/10 text-ink/60",
  cancelled: "bg-red-100 text-red-700",
};

const STATUS_LABELS: Record<DerivedBillStatus, string> = {
  pending: "pending",
  partially_paid: "partially paid",
  paid: "paid",
  expired: "expired",
  cancelled: "cancelled",
};

const PAYMENT_METHODS: { value: PaymentMethod; label: string }[] = [
  { value: "gcash", label: "GCash" },
  { value: "bank_transfer", label: "Bank Transfer" },
  { value: "cash", label: "Cash" },
  { value: "other", label: "Other" },
];

const MONEY_FORMATTER = new Intl.NumberFormat("en-US");
function formatMoney(amount: number): string {
  return `₱${MONEY_FORMATTER.format(amount)}`;
}

function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 rounded-xl border border-ink/10 bg-white p-5">
      <h2 className="text-sm font-bold uppercase tracking-wide text-ink/50">{title}</h2>
      <div className="mt-3">{children}</div>
    </div>
  );
}

function MarkPaidForm({ billId, milestone, onDone }: { billId: string; milestone: BillMilestone; onDone: () => void }) {
  const [paymentDate, setPaymentDate] = useState(todayIsoDate());
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>("gcash");
  const [paymentReference, setPaymentReference] = useState("");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      await markBillMilestonePaid(billId, milestone.id, {
        paymentDate,
        paymentMethod,
        paymentReference: paymentReference.trim() || undefined,
        note: note.trim() || undefined,
      });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mt-3 rounded-lg border border-green-200 bg-green-50 p-3">
      <p className="text-sm font-semibold text-green-800">Mark "{milestone.label}" ({formatMoney(milestone.amountDue)}) as paid</p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <div>
          <label className="text-xs text-ink/50">Payment Date</label>
          <input type="date" value={paymentDate} onChange={(e) => setPaymentDate(e.target.value)} className="mt-0.5 w-full rounded border border-ink/15 px-2 py-1 text-xs" />
        </div>
        <div>
          <label className="text-xs text-ink/50">Payment Method</label>
          <select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)} className="mt-0.5 w-full rounded border border-ink/15 px-2 py-1 text-xs">
            {PAYMENT_METHODS.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="text-xs text-ink/50">Reference (optional)</label>
          <input
            type="text"
            value={paymentReference}
            onChange={(e) => setPaymentReference(e.target.value)}
            placeholder="GCash ref #"
            className="mt-0.5 w-full rounded border border-ink/15 px-2 py-1 text-xs"
          />
        </div>
        <div>
          <label className="text-xs text-ink/50">Internal note (optional, not shown to client)</label>
          <input type="text" value={note} onChange={(e) => setNote(e.target.value)} className="mt-0.5 w-full rounded border border-ink/15 px-2 py-1 text-xs" />
        </div>
      </div>
      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          disabled={submitting}
          onClick={handleSubmit}
          className="rounded-full bg-green-600 px-3 py-1 text-xs font-semibold text-white hover:bg-green-700 disabled:opacity-50"
        >
          {submitting ? "Confirming…" : "Confirm Payment & Issue Receipt"}
        </button>
        <button type="button" onClick={onDone} className="text-xs text-ink/50 hover:text-ink">
          Cancel
        </button>
      </div>
    </div>
  );
}

function MarkUnpaidForm({ billId, milestone, onDone }: { billId: string; milestone: BillMilestone; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async () => {
    if (!reason.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await markBillMilestoneUnpaid(billId, milestone.id, { reason: reason.trim() });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3">
      <p className="text-sm text-red-800">Reverse "{milestone.label}" back to unpaid. This voids its issued receipt.</p>
      <input
        type="text"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder="Reason (required)"
        className="mt-2 w-full rounded border border-ink/15 px-2 py-1 text-xs"
      />
      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          disabled={submitting || !reason.trim()}
          onClick={handleSubmit}
          className="rounded-full bg-red-600 px-3 py-1 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
        >
          {submitting ? "Reversing…" : "Confirm Reversal"}
        </button>
        <button type="button" onClick={onDone} className="text-xs text-ink/50 hover:text-ink">
          Never mind
        </button>
      </div>
    </div>
  );
}

function SplitMilestoneForm({ billId, milestone, onDone }: { billId: string; milestone: BillMilestone; onDone: () => void }) {
  const [splitAmount, setSplitAmount] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const amount = Number(splitAmount);
  const canSubmit = Number.isInteger(amount) && amount > 0 && amount < milestone.amountDue && newLabel.trim().length > 0;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      await splitBillMilestone(billId, milestone.id, { splitAmount: amount, newLabel: newLabel.trim() });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mt-3 rounded-lg border border-ink/15 bg-paper-alt p-3">
      <p className="text-sm text-brand-navy">Split "{milestone.label}" ({formatMoney(milestone.amountDue)}) into two milestones</p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <div>
          <label className="text-xs text-ink/50">New milestone's amount (₱)</label>
          <input type="number" value={splitAmount} onChange={(e) => setSplitAmount(e.target.value)} className="mt-0.5 w-full rounded border border-ink/15 px-2 py-1 text-xs" />
        </div>
        <div>
          <label className="text-xs text-ink/50">New milestone's label</label>
          <input
            type="text"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            placeholder="Final Payment"
            className="mt-0.5 w-full rounded border border-ink/15 px-2 py-1 text-xs"
          />
        </div>
      </div>
      <p className="mt-1 text-[11px] text-ink/40">"{milestone.label}" will keep the remaining {formatMoney(splitAmount && amount > 0 ? milestone.amountDue - amount : milestone.amountDue)}.</p>
      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          disabled={submitting || !canSubmit}
          onClick={handleSubmit}
          className="rounded-full bg-brand-blue px-3 py-1 text-xs font-semibold text-white hover:bg-[#0b57cc] disabled:opacity-50"
        >
          {submitting ? "Splitting…" : "Split"}
        </button>
        <button type="button" onClick={onDone} className="text-xs text-ink/50 hover:text-ink">
          Cancel
        </button>
      </div>
    </div>
  );
}

function ReceiptRow({ billId, receipt }: { billId: string; receipt: BillReceipt }) {
  const [email, setEmail] = useState("");
  const [emailOpen, setEmailOpen] = useState(false);
  const [busy, setBusy] = useState<"pdf" | "png" | "email" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const buildInput = () => ({
    receiptNumber: receipt.receiptNumber,
    billNumber: receipt.billNumberSnapshot,
    amount: receipt.amount,
    currency: receipt.currency,
    paymentDate: receipt.paymentDate,
    paymentMethodLabel: receipt.paymentMethodLabel,
    paymentReference: receipt.paymentReference,
    clientName: receipt.clientNameSnapshot,
    clientContactPerson: receipt.clientContactPersonSnapshot,
    projectDescription: receipt.projectDescriptionSnapshot,
    remainingBalanceAfter: receipt.remainingBalanceAfter,
    issuedAtLabel: new Date(receipt.issuedAt).toLocaleDateString(),
  });

  const handleDownloadPdf = async () => {
    setBusy("pdf");
    setError(null);
    try {
      const pdfBase64 = await generateReceiptPdfBase64(buildInput());
      const a = document.createElement("a");
      a.href = `data:application/pdf;base64,${pdfBase64}`;
      a.download = `${receipt.receiptNumber}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't generate the PDF.");
    } finally {
      setBusy(null);
    }
  };

  const handleDownloadPng = async () => {
    setBusy("png");
    setError(null);
    try {
      const dataUrl = await generateReceiptImageDataUrl(buildInput());
      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = `${receipt.receiptNumber}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't generate the image.");
    } finally {
      setBusy(null);
    }
  };

  const handleResend = async () => {
    if (!email.trim()) return;
    setBusy("email");
    setError(null);
    try {
      const pdfBase64 = await generateReceiptPdfBase64(buildInput());
      await resendBillReceipt(billId, receipt.id, { email: email.trim(), pdfBase64 });
      setSent(true);
      setEmailOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't send the email.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="rounded-lg border border-ink/10 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-semibold text-brand-navy">
            {receipt.receiptNumber}
            {receipt.status === "voided" && <span className="ml-2 rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-bold uppercase text-red-700">Voided</span>}
          </p>
          <p className="text-xs text-ink/50">
            {formatMoney(receipt.amount)} · {receipt.paymentMethodLabel} · {receipt.paymentDate}
            {receipt.paymentReference ? ` · Ref: ${receipt.paymentReference}` : ""}
          </p>
          {receipt.status === "voided" && receipt.voidReason && <p className="text-xs text-red-600">Voided by {receipt.voidedByName ?? "staff"}: {receipt.voidReason}</p>}
        </div>
        {receipt.status === "issued" && (
          <div className="flex gap-2">
            <button type="button" disabled={busy !== null} onClick={handleDownloadPdf} className="rounded-full border border-ink/15 px-3 py-1 text-xs font-semibold text-brand-navy hover:border-brand-blue hover:text-brand-blue disabled:opacity-50">
              {busy === "pdf" ? "…" : "PDF"}
            </button>
            <button type="button" disabled={busy !== null} onClick={handleDownloadPng} className="rounded-full border border-ink/15 px-3 py-1 text-xs font-semibold text-brand-navy hover:border-brand-blue hover:text-brand-blue disabled:opacity-50">
              {busy === "png" ? "…" : "Image"}
            </button>
            <button type="button" onClick={() => setEmailOpen((v) => !v)} className="rounded-full border border-ink/15 px-3 py-1 text-xs font-semibold text-brand-navy hover:border-brand-blue hover:text-brand-blue">
              Resend
            </button>
          </div>
        )}
      </div>
      {emailOpen && (
        <div className="mt-2 flex gap-2">
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="client@example.com" className="min-w-0 flex-1 rounded border border-ink/15 px-2 py-1 text-xs" />
          <button type="button" disabled={busy !== null || !email.trim()} onClick={handleResend} className="rounded-full bg-brand-blue px-3 py-1 text-xs font-semibold text-white hover:bg-[#0b57cc] disabled:opacity-50">
            {busy === "email" ? "Sending…" : "Send"}
          </button>
        </div>
      )}
      {sent && <p className="mt-1 text-xs text-green-700">Sent!</p>}
      {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
    </div>
  );
}

export default function BillDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [bill, setBill] = useState<BillDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [activeMilestoneAction, setActiveMilestoneAction] = useState<{ id: string; action: "pay" | "unpay" | "split" } | null>(null);

  const load = () => {
    if (!id) return;
    fetchBillDetail(id)
      .then(setBill)
      .catch((err) => setError(err.message));
  };

  useEffect(load, [id]);

  const handleCopy = () => {
    if (!bill) return;
    navigator.clipboard.writeText(bill.publicUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const handleCancel = async () => {
    if (!id) return;
    setCancelling(true);
    setError(null);
    try {
      await cancelBill(id);
      setConfirmingCancel(false);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong.");
    } finally {
      setCancelling(false);
    }
  };

  if (error && !bill) return <p className="text-sm text-red-600">{error}</p>;
  if (!bill) return <p className="text-sm text-ink/50">Loading&hellip;</p>;

  const handleMilestoneActionDone = () => {
    setActiveMilestoneAction(null);
    load();
  };

  return (
    <div className="max-w-2xl">
      <Link to="/billing" className="text-xs font-semibold text-ink/50 hover:text-ink">
        &larr; Back to Billing
      </Link>

      <div className="mt-2 flex items-start justify-between">
        <div>
          <h1 className="text-2xl font-bold text-brand-navy">{bill.billNumber}</h1>
          <p className="mt-1 text-sm text-ink/60">{bill.recipientName}</p>
        </div>
        <span className={`rounded-full px-3 py-1 text-xs font-bold uppercase tracking-wide ${STATUS_STYLES[bill.derivedStatus]}`}>{STATUS_LABELS[bill.derivedStatus]}</span>
      </div>

      {error && <p className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

      <div className="mt-5 grid gap-4 sm:grid-cols-2">
        <Card title="Payment Link">
          <p className="break-all text-sm text-brand-blue">{bill.publicUrl}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" onClick={handleCopy} className="rounded-full bg-brand-blue px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-[#0b57cc]">
              {copied ? "Copied!" : "Copy Link"}
            </button>
            <a href={bill.publicUrl} target="_blank" rel="noreferrer" className="rounded-full border border-ink/15 px-4 py-1.5 text-xs font-semibold text-brand-navy transition hover:border-brand-blue hover:text-brand-blue">
              View as Client
            </a>
          </div>
        </Card>

        <Card title="Recipient">
          <p className="text-sm font-semibold text-brand-navy capitalize">{bill.clientType}</p>
          <p className="text-sm text-ink/70">{bill.recipientName}</p>
          {bill.recipientContactPerson && <p className="text-xs text-ink/50">Attn: {bill.recipientContactPerson}</p>}
          {bill.recipientTin && <p className="text-xs text-ink/50">TIN: {bill.recipientTin}</p>}
          {bill.recipientEmail && <p className="text-xs text-ink/50">{bill.recipientEmail}</p>}
          {bill.clientId && (
            <Link to={`/clients/${bill.clientId}`} className="mt-2 inline-block text-xs font-semibold text-brand-blue hover:underline">
              View linked client &rarr;
            </Link>
          )}
        </Card>

        <Card title="Dates">
          <p className="text-sm text-ink/70">Issued: {new Date(bill.issueDate).toLocaleDateString()}</p>
          <p className="text-sm text-ink/70">Expires: {new Date(bill.expiresAt).toLocaleDateString()} ({bill.validityDays} days)</p>
          {bill.paidAt && <p className="text-sm text-green-700">Fully Paid: {new Date(bill.paidAt).toLocaleDateString()}</p>}
        </Card>

        <Card title="Payment Progress">
          <p className="text-sm text-ink/70">Total Contract: <span className="font-semibold text-brand-navy">{formatMoney(bill.totalAmount)}</span></p>
          <p className="text-sm text-ink/70">Collected: <span className="font-semibold text-green-700">{formatMoney(bill.amountCollected)}</span></p>
          <p className="text-sm text-ink/70">Outstanding: <span className="font-semibold text-brand-navy">{formatMoney(bill.outstandingBalance)}</span></p>
        </Card>

        <Card title="Service Scope and Description">
          {bill.scopeDescription ? <p className="text-sm text-ink/70">{bill.scopeDescription}</p> : <p className="text-sm text-ink/40">No scope description provided.</p>}
        </Card>

        <div className="sm:col-span-2">
          <Card title="Line Items">
            <div className="divide-y divide-ink/10">
              {bill.lineItems.map((item, i) => (
                <div key={i} className="flex items-center justify-between py-2 text-sm">
                  <p className="text-ink/80">{item.description}</p>
                  <p className="font-semibold text-brand-navy">{formatMoney(item.amount)}</p>
                </div>
              ))}
            </div>
            <div className="mt-2 flex items-center justify-between border-t-2 border-brand-navy pt-2">
              <p className="text-sm font-bold text-brand-navy">Total</p>
              <p className="text-lg font-extrabold text-brand-navy">{formatMoney(bill.totalAmount)}</p>
            </div>
            {bill.notes && <p className="mt-3 text-xs text-ink/50">{bill.notes}</p>}
          </Card>
        </div>

        <div className="sm:col-span-2">
          <Card title="Payment Milestones">
            <div className="space-y-3">
              {bill.milestones.map((m) => (
                <div key={m.id} className="rounded-lg border border-ink/10 p-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-sm font-semibold text-brand-navy">{m.label}</p>
                      {m.status === "paid" && (
                        <p className="text-xs text-ink/50">
                          {m.paymentMethodLabel} on {m.paidAt?.slice(0, 10)} · {m.markedPaidByName ?? "staff"} · Receipt {m.receiptNumber}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-bold text-brand-navy">{formatMoney(m.amountDue)}</p>
                      <span className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ${m.status === "paid" ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700"}`}>
                        {m.status}
                      </span>
                    </div>
                  </div>

                  {bill.status !== "cancelled" && bill.status !== "expired" && (
                    <div className="mt-2 flex gap-3">
                      {m.status === "pending" && activeMilestoneAction?.id !== m.id && (
                        <>
                          <button type="button" onClick={() => setActiveMilestoneAction({ id: m.id, action: "pay" })} className="text-xs font-semibold text-green-700 hover:underline">
                            Mark as Paid
                          </button>
                          <button type="button" onClick={() => setActiveMilestoneAction({ id: m.id, action: "split" })} className="text-xs font-semibold text-brand-blue hover:underline">
                            Split
                          </button>
                        </>
                      )}
                      {m.status === "paid" && activeMilestoneAction?.id !== m.id && (
                        <button type="button" onClick={() => setActiveMilestoneAction({ id: m.id, action: "unpay" })} className="text-xs font-semibold text-red-600 hover:underline">
                          Mark as Unpaid
                        </button>
                      )}
                    </div>
                  )}

                  {activeMilestoneAction?.id === m.id && activeMilestoneAction.action === "pay" && (
                    <MarkPaidForm billId={bill.id} milestone={m} onDone={handleMilestoneActionDone} />
                  )}
                  {activeMilestoneAction?.id === m.id && activeMilestoneAction.action === "unpay" && (
                    <MarkUnpaidForm billId={bill.id} milestone={m} onDone={handleMilestoneActionDone} />
                  )}
                  {activeMilestoneAction?.id === m.id && activeMilestoneAction.action === "split" && (
                    <SplitMilestoneForm billId={bill.id} milestone={m} onDone={handleMilestoneActionDone} />
                  )}
                </div>
              ))}
            </div>
          </Card>
        </div>

        {bill.receipts.length > 0 && (
          <div className="sm:col-span-2">
            <Card title="Acknowledgment Receipts">
              <div className="space-y-2">
                {bill.receipts.map((r) => (
                  <ReceiptRow key={r.id} billId={bill.id} receipt={r} />
                ))}
              </div>
            </Card>
          </div>
        )}
      </div>

      {bill.status === "pending" && (
        <div className="mt-5">
          {!confirmingCancel ? (
            <button type="button" onClick={() => setConfirmingCancel(true)} className="text-xs font-semibold text-red-600 hover:underline">
              Cancel this bill
            </button>
          ) : (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3">
              <p className="text-sm text-red-700">Cancel this bill? The payment link will stop working.</p>
              <div className="mt-2 flex gap-2">
                <button type="button" disabled={cancelling} onClick={handleCancel} className="rounded-full bg-red-600 px-3 py-1 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50">
                  {cancelling ? "Cancelling..." : "Yes, Cancel"}
                </button>
                <button type="button" onClick={() => setConfirmingCancel(false)} className="text-xs text-ink/50 hover:text-ink">
                  Never mind
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
