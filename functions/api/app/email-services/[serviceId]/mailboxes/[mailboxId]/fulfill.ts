// POST /api/app/email-services/:serviceId/mailboxes/:mailboxId/fulfill
//   { providerMailboxId, providerServiceId?, smtpProfileKey?, createBridgeAccount? (default true), bridgeDisplayName? }
// Records a mailbox that staff created by hand in the host's own dashboard
// (Purelymail since §39; written for Z.com, §35): reserved | needs_review | failed ->
// active, with the provider id staff typed in (Purelymail: the address), and (by default) a webmail
// bridge account (mail_accounts row with smtp_profile = smtpProfileKey)
// so the mailbox shows up in /mail. No provider call is made.
// Responses: 200 active; 400 validation; 409 already active / wrong state /
// no slot (for a failed one). Owner/admin. CLAUDE.md §35.
//
// No password is accepted here, ever: the mailbox password is set in
// the host's dashboard and the SMTP login goes into the mail worker's
// MAIL_SMTP_PROFILES_JSON secret under smtpProfileKey, outside this app.
// A request that sends one is refused rather than silently ignored, so a
// client bug can't put one on the wire unnoticed.

import type { StaffUser } from "../../../../../../_lib/roles";
import { fulfillMailboxManually, loadService } from "../../../../../../_lib/emailServices/engine";
import { ensureMailboxLogin } from "../../../../../../_lib/emailServices/mailboxLogins";
import { providerForService } from "../../../../../../_lib/emailServices/providerAccounts";
import { engineResponse, json, param, readBody, requireEmailAdmin, staffActor, type EmailEnv } from "../../../../../../_lib/emailServices/http";
import { cleanText } from "../../../../../../_lib/emailServices/validation";

export const onRequestPost: PagesFunction<EmailEnv, "serviceId" | "mailboxId", { staffUser: StaffUser }> = async ({ request, env, params, data }) => {
  if (!env.DB) return json(500, { error: "Not configured" });
  const denied = requireEmailAdmin(data.staffUser);
  if (denied) return denied;
  const body = await readBody(request);
  if (!body) return json(400, { error: "Invalid request body" });
  if ("password" in body) return json(400, { error: "Passwords are never sent to ClientKeeper. For a Purelymail service with a hosting account, ClientKeeper creates the webmail login itself." });
  const providerMailboxId = cleanText(body.providerMailboxId, 200);
  if (!providerMailboxId) return json(400, { error: "Enter the provider mailbox id (for Purelymail, the full address)." });

  const result = await fulfillMailboxManually(env.DB, {
      serviceId: param(params.serviceId),
      mailboxId: param(params.mailboxId),
      providerMailboxId,
      providerServiceId: cleanText(body.providerServiceId, 200),
      smtpProfileKey: typeof body.smtpProfileKey === "string" ? body.smtpProfileKey : null,
      createBridgeAccount: body.createBridgeAccount !== false,
      bridgeDisplayName: cleanText(body.bridgeDisplayName, 200),
      actor: staffActor(data.staffUser),
    });
  if (!result.ok) return engineResponse(result);
  // With a hosting account, ClientKeeper creates and stores the mailbox's
  // webmail login itself (§40); no MAIL_SMTP_PROFILES_JSON edit needed.
  const service = await loadService(env.DB, param(params.serviceId));
  if (service?.provider === "purelymail" && service.provider_account_id && result.value.mailAccountId) {
    const login = await ensureMailboxLogin(env.DB, env, await providerForService(env.DB, env, service), { serviceId: service.id, mailboxId: param(params.mailboxId), actor: staffActor(data.staffUser) });
    return json(200, { ...result.value, login: login.ok ? { storedAt: login.value.storedAt } : { error: login.error } });
  }
  return json(200, result.value);
};
