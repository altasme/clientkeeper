// POST /api/app/email-provider-accounts/:id/check   test the stored token
// against Purelymail now and record the result (owner/admin). CLAUDE.md §40.

import type { StaffUser } from "../../../../_lib/roles";
import { checkProviderAccount } from "../../../../_lib/emailServices/providerAccounts";
import { engineResponse, json, param, requireEmailAdmin, type EmailEnv } from "../../../../_lib/emailServices/http";

export const onRequestPost: PagesFunction<EmailEnv, "id", { staffUser: StaffUser }> = async ({ env, params, data }) => {
  if (!env.DB) return json(500, { error: "Not configured" });
  const denied = requireEmailAdmin(data.staffUser);
  if (denied) return denied;
  return engineResponse(await checkProviderAccount(env.DB, env, param(params.id)));
};
