// Client-side Acknowledgment Receipt PDF/image generation. Cloudflare
// Pages Functions can't render HTML to PDF server-side (no Node/Chromium
// in the Workers runtime), so this renders the receipt off-screen in
// whichever browser calls it (a client's, on this public page, or
// staff's, in ClientKeeper's own near-identical copy of this file) and
// rasterizes it directly with html2canvas.
//
// Deliberately bypasses jsPDF's .html() plugin — the marketing site hit a
// real bug there (altaventureswebsite/CLAUDE.md §71): .html() computes
// PDF coordinates from the source element's real on-page position, and
// an off-screen element (left: -10000px, needed so html2canvas has a
// real laid-out element without it flashing visibly) put every drawn
// element thousands of points off the page — a completely blank PDF that
// still "looked" valid by file size. The fix there, reused verbatim
// here: rasterize with html2canvas directly, then place the resulting
// canvas with doc.addImage() at an explicit, element-position-independent
// origin.

import jsPDF from "jspdf";
import html2canvas from "html2canvas";

export interface ReceiptPdfInput {
  receiptNumber: string;
  billNumber: string;
  amount: number;
  currency: string;
  paymentDate: string; // "YYYY-MM-DD"
  paymentMethodLabel: string;
  paymentReference: string | null;
  clientName: string;
  clientContactPerson: string | null;
  projectDescription: string | null;
  remainingBalanceAfter: number;
  issuedAtLabel: string; // pre-formatted for display
}

function moneyLabel(amount: number, currency: string): string {
  return `${currency === "PHP" ? "₱" : currency + " "}${new Intl.NumberFormat("en-US").format(amount)}`;
}

function buildOffscreenElement(data: ReceiptPdfInput): HTMLDivElement {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

  const el = document.createElement("div");
  el.style.position = "fixed";
  el.style.left = "-10000px";
  el.style.top = "0";
  el.style.width = "640px";
  el.style.background = "#ffffff";
  el.style.padding = "40px";
  el.style.fontFamily = "Arial, Helvetica, sans-serif";
  el.style.color = "#0a0f1c";

  el.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;border-bottom:3px solid #02256f;padding-bottom:16px;margin-bottom:24px;">
      <div>
        <img src="/images/brand/altaventures-logo.png" style="height:36px;" />
        <p style="font-size:11px;color:#5b6479;margin:6px 0 0;">Altaventures Business Development Services</p>
      </div>
      <div style="text-align:right;">
        <p style="font-size:18px;font-weight:bold;color:#02256f;margin:0;">Acknowledgment Receipt</p>
        <p style="font-size:12px;color:#5b6479;margin:2px 0 0;">${esc(data.receiptNumber)}</p>
      </div>
    </div>

    <p style="font-size:10px;color:#8b93a8;margin:0 0 24px;">
      This receipt confirms a payment received. It is not a BIR-issued Service Invoice.
    </p>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:24px;">
      <div>
        <p style="font-size:10px;font-weight:bold;letter-spacing:0.05em;color:#8b93a8;margin:0 0 4px;">RECEIVED FROM</p>
        <p style="font-size:13px;margin:0;">${esc(data.clientName)}</p>
        ${data.clientContactPerson ? `<p style="font-size:11px;color:#5b6479;margin:2px 0 0;">Attn: ${esc(data.clientContactPerson)}</p>` : ""}
      </div>
      <div>
        <p style="font-size:10px;font-weight:bold;letter-spacing:0.05em;color:#8b93a8;margin:0 0 4px;">REFERS TO BILLING INVOICE</p>
        <p style="font-size:13px;margin:0;">${esc(data.billNumber)}</p>
      </div>
    </div>

    <div style="border:1px solid #d8dce6;border-radius:8px;padding:20px;margin-bottom:20px;">
      <div style="display:flex;align-items:center;justify-content:space-between;">
        <p style="font-size:13px;color:#5b6479;margin:0;">Amount Received</p>
        <p style="font-size:24px;font-weight:bold;color:#02256f;margin:0;">${esc(moneyLabel(data.amount, data.currency))}</p>
      </div>
      <div style="margin-top:14px;display:grid;grid-template-columns:1fr 1fr;gap:10px;font-size:12px;">
        <p style="margin:0;color:#5b6479;">Payment Date <span style="color:#0a0f1c;">${esc(data.paymentDate)}</span></p>
        <p style="margin:0;color:#5b6479;">Payment Method <span style="color:#0a0f1c;">${esc(data.paymentMethodLabel)}</span></p>
        ${data.paymentReference ? `<p style="margin:0;color:#5b6479;">Reference <span style="color:#0a0f1c;">${esc(data.paymentReference)}</span></p>` : ""}
        <p style="margin:0;color:#5b6479;">Balance Remaining <span style="color:#0a0f1c;">${esc(moneyLabel(data.remainingBalanceAfter, data.currency))}</span></p>
      </div>
    </div>

    ${data.projectDescription ? `<p style="font-size:11px;color:#5b6479;margin:0 0 20px;">${esc(data.projectDescription)}</p>` : ""}

    <p style="font-size:10px;color:#8b93a8;margin-top:24px;border-top:1px solid #d8dce6;padding-top:12px;">
      Issued ${esc(data.issuedAtLabel)} by Altaventures Business Development Services.
    </p>
  `;
  return el;
}

// Scans upward from `idealY` for an effectively-blank row of pixels, so a
// page break (on the rare long receipt) lands in a gap rather than mid-line.
function findBreakRow(ctx: CanvasRenderingContext2D, width: number, idealY: number, maxLookbackPx: number): number {
  const minY = Math.max(0, idealY - maxLookbackPx);
  for (let y = idealY; y > minY; y--) {
    const row = ctx.getImageData(0, y, width, 1).data;
    let isBlank = true;
    for (let i = 0; i < row.length; i += 4) {
      if (row[i] < 250 || row[i + 1] < 250 || row[i + 2] < 250) {
        isBlank = false;
        break;
      }
    }
    if (isBlank) return y;
  }
  return idealY;
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

async function renderReceiptCanvas(data: ReceiptPdfInput): Promise<HTMLCanvasElement> {
  const el = buildOffscreenElement(data);
  document.body.appendChild(el);
  try {
    return await html2canvas(el, { scale: 2, useCORS: true, backgroundColor: "#ffffff" });
  } finally {
    el.remove();
  }
}

/** Renders the receipt to a single-image PNG, returned as a data URL, for "Download PNG/JPG". */
export async function generateReceiptImageDataUrl(data: ReceiptPdfInput, format: "png" | "jpeg" = "png"): Promise<string> {
  const canvas = await renderReceiptCanvas(data);
  return canvas.toDataURL(format === "png" ? "image/png" : "image/jpeg", 0.92);
}

/** Renders the receipt to a PDF entirely client-side and returns it as base64. */
export async function generateReceiptPdfBase64(data: ReceiptPdfInput): Promise<string> {
  const canvas = await renderReceiptCanvas(data);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not read the rendered receipt canvas.");

  const doc = new jsPDF({ unit: "pt", format: "a4" });
  const margin = 28;
  const pageWidthPt = doc.internal.pageSize.getWidth();
  const pageHeightPt = doc.internal.pageSize.getHeight();
  const contentWidthPt = pageWidthPt - margin * 2;
  const contentHeightPt = pageHeightPt - margin * 2;

  const ratio = contentWidthPt / canvas.width;
  const idealSliceHeightPx = Math.floor(contentHeightPt / ratio);

  let y = 0;
  let isFirstPage = true;
  while (y < canvas.height) {
    const idealEnd = Math.min(y + idealSliceHeightPx, canvas.height);
    const sliceEnd = idealEnd < canvas.height ? findBreakRow(ctx, canvas.width, idealEnd, Math.min(120, idealSliceHeightPx - 1)) : idealEnd;
    const sliceHeightPx = Math.max(1, sliceEnd - y);

    const sliceCanvas = document.createElement("canvas");
    sliceCanvas.width = canvas.width;
    sliceCanvas.height = sliceHeightPx;
    const sliceCtx = sliceCanvas.getContext("2d");
    if (!sliceCtx) throw new Error("Could not prepare a page slice of the receipt canvas.");
    sliceCtx.drawImage(canvas, 0, y, canvas.width, sliceHeightPx, 0, 0, canvas.width, sliceHeightPx);

    if (!isFirstPage) doc.addPage();
    doc.addImage(sliceCanvas.toDataURL("image/jpeg", 0.92), "JPEG", margin, margin, contentWidthPt, sliceHeightPx * ratio);

    y += sliceHeightPx;
    isFirstPage = false;
  }

  const bytes = new Uint8Array(doc.output("arraybuffer") as ArrayBuffer);
  return bytesToBase64(bytes);
}
