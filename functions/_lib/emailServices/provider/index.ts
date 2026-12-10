// Provider registry (CLAUDE.md §34, §39, §40).
//
// A Purelymail service is served by the hosting account it is tied to
// (email_services.provider_account_id), whose API token is stored
// encrypted in ClientKeeper and set up under Email Services -> Hosting
// accounts. Use providerForService() (providerAccounts.ts) in routes and
// jobs; getEmailProvider() is the low-level constructor it calls.
//
//   purelymail + token -> PurelymailProvider for that account
//   anything else      -> NotConfiguredProvider (with a message saying why)
//   zcom               -> always NotConfiguredProvider (legacy, no adapter)

import { NotConfiguredProvider } from "./notConfigured";
import { PurelymailProvider } from "./purelymail";
import type { EmailHostingProvider, ProviderName } from "./types";

// The provider a newly created email service uses.
export const DEFAULT_PROVIDER: ProviderName = "purelymail";

export function getEmailProvider(name: ProviderName, account?: { apiToken: string; accountName?: string; apiBase?: string } | null, notConfiguredMessage?: string): EmailHostingProvider {
  if (name === "purelymail" && account?.apiToken) {
    return new PurelymailProvider({ apiToken: account.apiToken, accountName: account.accountName, apiBase: account.apiBase });
  }
  return new NotConfiguredProvider(name, notConfiguredMessage);
}

export function isProviderName(value: unknown): value is ProviderName {
  return value === "zcom" || value === "purelymail";
}

export * from "./types";
export { PROVIDER_NOT_CONFIGURED_MESSAGE, providerDisplayName } from "./notConfigured";
export { callProvider } from "./call";
