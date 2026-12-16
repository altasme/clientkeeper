// PATCH /api/app/email-provider-accounts/:id   { name?, apiToken?, status? } (owner/admin)
// The token is write-only: it is verified, stored encrypted, never returned.
// CLAUDE.md §40.

import type { StaffUser } from "../../../_lib/roles";
import { updateProviderAccount } from "../../../_lib/emailServices/providerAccounts";
import { engineResponse, json, param, readBody, requireEmailAdmin, staffActor, type EmailEnv } from "../../../_lib/emailServices/http";

export const onRequestPatch: PagesFunction<EmailEnv, "id", { staffUser: StaffUser }> = async ({ request, env, params, data }) => {
  if (!env.DB) return json(500, { error: "Not configured" });
  const denied = requireEmailAdmin(data.staffUser);
  if (denied) return denied;
  const body = await readBody(request);
  if (!body) return json(400, { error: "Invalid request body" });
  return engineResponse(
    await updateProviderAccount(env.DB, env, { id: param(params.id), name: body.name, apiToken: body.apiToken, status: body.status, actor: staffActor(data.staffUser) })
  );
};
