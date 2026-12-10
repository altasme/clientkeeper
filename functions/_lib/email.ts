// Shared Resend email helper (functions/_lib/email.ts).
//
// Duplicated from clienthub's own copy rather than cross-repo imported
// (see CLAUDE.md's "reuses the pattern, not the code" convention already
// used for lib/contact.ts). Cloudflare Workers isn't a Node runtime, so
// this calls Resend's REST API directly via fetch().
//
// This is the email the "Resend Account Setup Email" button on a client's
// detail page sends [2026-09-07 fix]. It used to call WorkOS's own
// sendInvitation() — that stopped being how account creation works at all
// once clienthub's ganap webhook was changed to no longer auto-send WorkOS
// invitations (two concurrent "ways in" confused a real client). This
// button now re-sends the same kind of account-signup nudge as an email,
// pointing at the one real entry point (ACCOUNT_SIGNUP_URL).

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface SendEmailEnv {
  RESEND_API_KEY: string;
  RESEND_FROM_EMAIL: string;
}

export async function sendEmail(
  env: SendEmailEnv,
  {
    to,
    subject,
    html,
    attachments,
  }: {
    to: string;
    subject: string;
    html: string;
    // Resend's real attachment shape: base64 `content`, no data: URI
    // prefix. Added for the Acknowledgment Receipt "Resend Receipt via
    // Email" admin action — every existing caller omits this and is
    // unaffected.
    attachments?: { filename: string; content: string }[];
  }
): Promise<void> {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: env.RESEND_FROM_EMAIL, to: [to], subject, html, attachments }),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Resend failed: ${response.status} ${text}`);
  }
}

export const ACCOUNT_SIGNUP_URL = "https://account.altasme.com/api/auth-start?intent=signup";

export function accountReminderEmail(params: { clientName: string; businessName: string }): {
  subject: string;
  html: string;
} {
  const { clientName, businessName } = params;
  const greetingName = clientName || businessName || "there";

  const html = `
    <p>Hi ${escapeHtml(greetingName)},</p>
    <p>Just a reminder to create your Altaventures account for <strong>${escapeHtml(businessName)}</strong> so you can track your project's progress.</p>
    <p><a href="${ACCOUNT_SIGNUP_URL}">Click here to create your account</a>.</p>
  `;

  return { subject: `Complete Your Account Setup: ${businessName || "Altaventures"}`, html };
}

// The marketing site's standalone e-signature route (altaventureswebsite's
// CLAUDE.md §17) — not part of this app, not part of clienthub, a separate
// unlinked /WSA-free page reached only by direct URL. Staff send this link
// straight to the client so they don't have to be handed it verbally/over
// chat every time (CLAUDE.md §19's "Send WSA" action).
export const WSA_AGREEMENT_URL = "https://altasme.com/WSA-free";

export function wsaAgreementEmail(params: { clientName: string; businessName: string }): {
  subject: string;
  html: string;
} {
  const { clientName, businessName } = params;
  const greetingName = clientName || businessName || "there";

  const html = `
    <p>Hi ${escapeHtml(greetingName)},</p>
    <p>Here is your Free Website Service Agreement for <strong>${escapeHtml(businessName)}</strong>. Please review it and sign electronically using the link below.</p>
    <p><a href="${WSA_AGREEMENT_URL}">Click here to review and sign the agreement</a>.</p>
    <p>If you have any questions before signing, just reply to this email.</p>
  `;

  return { subject: `Your Website Service Agreement: ${businessName || "Altaventures"}`, html };
}

// A domain's expiration is never stored — only its registration date is
// (`clients.domain_registered_at`, d1/schema.sql). Expiration is always
// registration + 1 year, computed here and nowhere else, so ClientKeeper's
// UI and this reminder email can never show two different expiration
// dates for the same client. Same setUTCFullYear() approach as set-plan.ts's
// addInterval(), operating on a plain "YYYY-MM-DD" string.
export function computeDomainExpiration(domainRegisteredAt: string): string {
  const d = new Date(`${domainRegisteredAt}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

function formatDateForEmail(isoDate: string): string {
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}

export function domainRenewalReminderEmail(params: { clientName: string; businessName: string; domainRegisteredAt: string }): {
  subject: string;
  html: string;
} {
  const { clientName, businessName, domainRegisteredAt } = params;
  const greetingName = clientName || businessName || "there";
  const expiresAt = computeDomainExpiration(domainRegisteredAt);

  const html = `
    <p>Hi ${escapeHtml(greetingName)},</p>
    <p>This is a reminder that the domain for <strong>${escapeHtml(businessName)}</strong> is due to expire on <strong>${escapeHtml(formatDateForEmail(expiresAt))}</strong>.</p>
    <p>Reply to this email or message us if you'd like help renewing it before then.</p>
  `;

  return { subject: `Domain Renewal Reminder: ${businessName || "Altaventures"}`, html };
}
