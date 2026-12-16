// POST /api/app/email-services/:serviceId/mailboxes/:mailboxId/login
//   { rotate?: boolean }
// Creates (or, with rotate, replaces) the mailbox's webmail login: a
// Purelymail app password under the service's hosting account, stored
// encrypted. The password is never returned. Owner/admin. CLAUDE.md §40.

import type { StaffUser } from "../../../../../../_lib/roles";
import { loadService } from "../../../../../../_lib/emailServices/engine";
import { engineResponse, json, param, readBody, requireEmailAdmin, staffActor, type EmailEnv } from "../../../../../../_lib/emailServices/http";
import { ensureMailboxLogin } from "../../../../../../_lib/emailServices/mailboxLogins";
import { providerForService } from "../../../../../../_lib/emailServices/providerAccounts";

export const onRequestPost: PagesFunction<EmailEnv, "serviceId" | "mailboxId", { staffUser: StaffUser }> = async ({ request, env, params, data }) => {
  if (!env.DB) return json(500, { error: "Not configured" });
  const denied = requireEmailAdmin(data.staffUser);
  if (denied) return denied;
  const body = (await readBody(request)) ?? {};
  const service = await loadService(env.DB, param(params.serviceId));
  if (!service) return json(404, { error: "Email service not found." });
  return engineResponse(
    await ensureMailboxLogin(env.DB, env, await providerForService(env.DB, env, service), {
      serviceId: service.id,
      mailboxId: param(params.mailboxId),
      rotate: body.rotate === true,
      actor: staffActor(data.staffUser),
    })
  );
};
