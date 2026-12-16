// GET  /api/app/email-provider-accounts   list hosting accounts (any staff role; no tokens)
// POST /api/app/email-provider-accounts   add one: { name, apiToken } (owner/admin)
// CLAUDE.md §40.

import type { StaffUser } from "../../../_lib/roles";
import { createProviderAccount, listProviderAccounts } from "../../../_lib/emailServices/providerAccounts";
import { engineResponse, json, readBody, requireEmailAdmin, staffActor, type EmailEnv } from "../../../_lib/emailServices/http";

export const onRequestGet: PagesFunction<EmailEnv> = async ({ env }) => {
  if (!env.DB) return json(500, { error: "Not configured" });
  return json(200, { accounts: await listProviderAccounts(env.DB), credentialsKeySet: Boolean(env.MAIL_CREDENTIALS_KEY) });
};

export const onRequestPost: PagesFunction<EmailEnv, string, { staffUser: StaffUser }> = async ({ request, env, data }) => {
  if (!env.DB) return json(500, { error: "Not configured" });
  const denied = requireEmailAdmin(data.staffUser);
  if (denied) return denied;
  const body = await readBody(request);
  if (!body) return json(400, { error: "Invalid request body" });
  return engineResponse(await createProviderAccount(env.DB, env, { name: body.name, apiToken: body.apiToken, actor: staffActor(data.staffUser) }), 201);
};
