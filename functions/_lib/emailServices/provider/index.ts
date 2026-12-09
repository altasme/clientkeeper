// Provider registry: the single place that decides which adapter serves a
// given provider name (CLAUDE.md §34, §39).
//
//   purelymail -> PurelymailProvider, only when PURELYMAIL_API_TOKEN is set
//                 (a Pages / mail-worker secret, never the database or a
//                 request); otherwise the honest NotConfiguredProvider.
//   zcom       -> NotConfiguredProvider, always. Legacy name: Z.com never
//                 had an adapter and has been replaced by Purelymail.

import { NotConfiguredProvider } from "./notConfigured";
import { PurelymailProvider } from "./purelymail";
import type { EmailHostingProvider, ProviderName } from "./types";

export interface ProviderEnv {
  PURELYMAIL_API_TOKEN?: string;
  // Optional override, for tests against a local stand-in only.
  PURELYMAIL_API_BASE?: string;
}

// The provider a newly created email service uses.
export const DEFAULT_PROVIDER: ProviderName = "purelymail";

export function getEmailProvider(name: ProviderName, env?: ProviderEnv): EmailHostingProvider {
  if (name === "purelymail" && env?.PURELYMAIL_API_TOKEN) {
    return new PurelymailProvider({ apiToken: env.PURELYMAIL_API_TOKEN, apiBase: env.PURELYMAIL_API_BASE });
  }
  return new NotConfiguredProvider(name);
}

export function isProviderName(value: unknown): value is ProviderName {
  return value === "zcom" || value === "purelymail";
}

export * from "./types";
export { PROVIDER_NOT_CONFIGURED_MESSAGE, providerDisplayName } from "./notConfigured";
export { callProvider } from "./call";
