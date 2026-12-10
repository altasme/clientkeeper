// ============================================================================
//  NOT A WORKING INTEGRATION.  THIS ADAPTER NEVER TALKS TO ANY PROVIDER.
// ============================================================================
//
// Stands in for a provider with no usable adapter: a Purelymail service
// with no (or a disabled, or undecryptable) hosting account, and the legacy
// name "zcom" always (Z.com never had an adapter; replaced by Purelymail,
// §39/§40). The message says which, so staff know what to fix.
//
// Every operation returns a `not_configured` failure with
// outcome 'not_performed' (we provably did nothing, so the engine releases
// any reserved slot) and retryable false. It never returns success, never
// fabricates an id, and never pretends a mailbox exists. A mailbox can only
// become 'active' once a real adapter replaces this one.
//
// Real adapters are returned from getEmailProvider() in provider/index.ts
// when their credentials are present. Nothing outside provider/ changes.

import type { EmailHostingProvider, ProviderError, ProviderName, ProviderResult, ProviderStatus } from "./types";

export const PROVIDER_NOT_CONFIGURED_MESSAGE =
  "Email provider not configured: choose a Purelymail hosting account for this service (Email Services -> Hosting accounts). Z.com services have no integration. Nothing was sent to any provider.";

export class NotConfiguredProvider implements EmailHostingProvider {
  // Lets anything that holds a provider check, without guessing from
  // results, that it is the placeholder.
  readonly isPlaceholder = true as const;

  constructor(
    readonly name: ProviderName,
    private readonly message: string = PROVIDER_NOT_CONFIGURED_MESSAGE
  ) {}

  status(): ProviderStatus {
    return { configured: false, displayName: providerDisplayName(this.name), message: this.message };
  }

  private fail<T>(): Promise<ProviderResult<T>> {
    const error: ProviderError = {
      code: "not_configured",
      message: this.message,
      outcome: "not_performed",
      retryable: false,
    };
    return Promise.resolve({ ok: false, error });
  }

  listDomains() {
    return this.fail<never>();
  }
  listMailboxes() {
    return this.fail<never>();
  }
  getMailboxDetails() {
    return this.fail<never>();
  }
  createMailbox() {
    return this.fail<never>();
  }
  deleteMailbox() {
    return this.fail<never>();
  }
  changeMailboxPassword() {
    return this.fail<never>();
  }
  configureForwarding() {
    return this.fail<never>();
  }
  getServiceDetails() {
    return this.fail<never>();
  }
  getUsage() {
    return this.fail<never>();
  }
  listMessages() {
    return this.fail<never>();
  }
  getMessageDetails() {
    return this.fail<never>();
  }
  getAttachment() {
    return this.fail<never>();
  }
  checkAccount() {
    return this.fail<never>();
  }
  createMailboxLogin() {
    return this.fail<never>();
  }
  revokeMailboxLogin() {
    return this.fail<never>();
  }
}

export function providerDisplayName(name: ProviderName): string {
  switch (name) {
    case "zcom":
      return "Z.com (legacy)";
    case "purelymail":
      return "Purelymail";
  }
}
