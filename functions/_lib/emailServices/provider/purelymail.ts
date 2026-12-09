// Purelymail adapter (CLAUDE.md §39).
//
// Purelymail's API (spec: https://news.purelymail.com/api/swagger-spec.js,
// read 2026-12-09) is account administration only: every call is
// `POST https://purelymail.com/api/v0/<name>` with a JSON body and the
// account's API token in the `Purelymail-Api-Token` header; a success
// answers `{ "result": ... }`, a failure `{ "code", "message" }`. It has
// NO endpoint that reads message contents, so the three read-only message
// methods return `not_supported`: mail for a Purelymail mailbox is pulled
// over IMAP by mail-worker/src/imapPollSync.ts instead.
//
// Altaventures may run several Purelymail accounts (§40); one instance of
// this adapter speaks for exactly one, with that account's token. Within an
// account there is one pool, not per-client "services": there is no
// service id. providerServiceId is always null here, and a
// mailbox's providerMailboxId is its full address (Purelymail's own user
// name: deleteUser/getUser/modifyUser all take "user@domain").
//
// Outcome rules (types.ts): a structured error answer from Purelymail
// means it refused the request, so outcome 'not_performed'. A network
// failure or a 5xx on a call that changes something is 'unknown' (it may
// have been applied); on a read it is 'not_performed', since nothing
// changed either way. Error messages never include the token, a password
// or the request body.
//
// UNVERIFIED (no live call has been made from any session yet): the exact
// error `code` strings Purelymail returns. Classification below falls back
// on the HTTP status and a few message keywords; check the first real
// failures against this and tighten it.

import type {
  CreateMailboxInput,
  EmailHostingProvider,
  MailboxRef,
  ProviderDomain,
  ProviderError,
  ProviderErrorCode,
  ProviderMailbox,
  ProviderMailboxLogin,
  ProviderResult,
  ProviderServiceDetails,
  ProviderServiceRef,
  ProviderStatus,
  ProviderUsage,
} from "./types";

export const PURELYMAIL_DEFAULT_API_BASE = "https://purelymail.com";
export const PURELYMAIL_SMTP_HOST = "smtp.purelymail.com";
export const PURELYMAIL_IMAP_HOST = "imap.purelymail.com";

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface PurelymailOptions {
  apiToken: string;
  accountName?: string;
  apiBase?: string;
  fetch?: Fetch;
}

function err(code: ProviderErrorCode, message: string, outcome: "not_performed" | "unknown", retryable: boolean): { ok: false; error: ProviderError } {
  return { ok: false, error: { code, message: message.slice(0, 300), outcome, retryable } };
}

// Best-effort mapping of a Purelymail refusal to our categories.
function classify(status: number, code: string, message: string): ProviderErrorCode {
  const text = `${code} ${message}`.toLowerCase();
  if (status === 401 || status === 403 || /token|unauthori[sz]ed|forbidden|permission/.test(text)) return "auth_failed";
  if (status === 429 || /rate.?limit|too many/.test(text)) return "rate_limited";
  if (/already exists|exists already|taken|duplicate|in use/.test(text)) return "duplicate";
  if (/not found|no such|does not exist|unknown (user|domain)/.test(text)) return "not_found";
  if (/credit|balance|quota|limit/.test(text)) return "quota_exceeded";
  if (status === 400 || status === 422 || /invalid|must|required|password/.test(text)) return "invalid_input";
  return "provider_error";
}

export class PurelymailProvider implements EmailHostingProvider {
  readonly name = "purelymail" as const;
  private readonly apiBase: string;
  private readonly doFetch: Fetch;

  constructor(private readonly opts: PurelymailOptions) {
    this.apiBase = (opts.apiBase ?? PURELYMAIL_DEFAULT_API_BASE).replace(/\/+$/, "");
    this.doFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  status(): ProviderStatus {
    return { configured: true, displayName: "Purelymail", message: `Connected through hosting account "${this.opts.accountName ?? "Purelymail"}". Mail is read over IMAP by the mail worker.` };
  }

  // One API call. `mutating` decides what an ambiguous failure means.
  private async call<T>(name: string, body: Record<string, unknown>, mutating: boolean): Promise<ProviderResult<T>> {
    const ambiguous = mutating ? "unknown" : "not_performed";
    let res: Response;
    try {
      res = await this.doFetch(`${this.apiBase}/api/v0/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "Purelymail-Api-Token": this.opts.apiToken },
        body: JSON.stringify(body),
      });
    } catch (e) {
      return err("unavailable", `Could not reach Purelymail (${name}): ${e instanceof Error ? e.message : "network error"}`, ambiguous, !mutating);
    }

    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;

    if (res.ok && obj && "result" in obj && obj.type !== "error") return { ok: true, value: obj.result as T };

    if (res.status >= 500) return err("unavailable", `Purelymail ${name} failed with HTTP ${res.status}.`, ambiguous, !mutating);
    const code = typeof obj?.code === "string" ? obj.code : "";
    const message = typeof obj?.message === "string" ? obj.message : "";
    if (!obj || (!code && !message)) {
      // A 2xx/4xx that isn't Purelymail's documented shape: we can't tell
      // what happened, so treat it like a lost answer.
      return err("provider_error", `Purelymail ${name} returned an unexpected answer (HTTP ${res.status}).`, ambiguous, false);
    }
    const category = classify(res.status, code, message);
    return err(category, `Purelymail ${name}: ${message || code}${code && message ? ` (${code})` : ""}`, "not_performed", category === "rate_limited");
  }

  private toMailbox(address: string): ProviderMailbox {
    return { providerServiceId: null, providerMailboxId: address, address, status: "active", storageUsedMb: null, storageQuotaMb: null };
  }

  private userName(ref: MailboxRef): string {
    return (ref.providerMailboxId || ref.address).toLowerCase();
  }

  async listDomains(_ref: ProviderServiceRef): Promise<ProviderResult<ProviderDomain[]>> {
    const r = await this.call<{ domains: { name: string }[] }>("listDomains", { includeShared: false }, false);
    if (!r.ok) return r;
    return { ok: true, value: (r.value.domains ?? []).map((d) => ({ providerDomainId: d.name, domain: d.name })) };
  }

  async listMailboxes(ref: ProviderServiceRef & { domain: string }): Promise<ProviderResult<ProviderMailbox[]>> {
    const r = await this.call<{ users: string[] }>("listUser", {}, false);
    if (!r.ok) return r;
    const suffix = `@${ref.domain.toLowerCase()}`;
    return { ok: true, value: (r.value.users ?? []).map((u) => u.toLowerCase()).filter((u) => u.endsWith(suffix)).map((u) => this.toMailbox(u)) };
  }

  async getMailboxDetails(ref: MailboxRef): Promise<ProviderResult<ProviderMailbox>> {
    const userName = this.userName(ref);
    const r = await this.call<unknown>("getUser", { userName }, false);
    if (!r.ok) return r;
    return { ok: true, value: this.toMailbox(userName) };
  }

  async createMailbox(input: CreateMailboxInput): Promise<ProviderResult<ProviderMailbox>> {
    // Purelymail has no idempotency key. A retry after a lost answer gets a
    // "user exists" refusal, which the engine already treats as
    // 'duplicate' -> needs_review (slot held), never a second mailbox.
    const r = await this.call<unknown>(
      "createUser",
      {
        userName: input.localPart,
        domainName: input.domain.toLowerCase(),
        password: input.password,
        enablePasswordReset: false,
        enableSearchIndexing: true,
        sendWelcomeEmail: false,
      },
      true
    );
    if (!r.ok) return r;
    return { ok: true, value: this.toMailbox(input.address.toLowerCase()) };
  }

  async deleteMailbox(ref: MailboxRef): Promise<ProviderResult<{ deleted: true }>> {
    const r = await this.call<unknown>("deleteUser", { userName: this.userName(ref) }, true);
    if (!r.ok) return r;
    return { ok: true, value: { deleted: true } };
  }

  async changeMailboxPassword(ref: MailboxRef & { password: string }): Promise<ProviderResult<{ changed: true }>> {
    const r = await this.call<unknown>("modifyUser", { userName: this.userName(ref), newPassword: ref.password }, true);
    if (!r.ok) return r;
    return { ok: true, value: { changed: true } };
  }

  // A Purelymail routing rule for exactly this address. keepCopy keeps
  // delivering to the mailbox itself as one of the targets.
  async configureForwarding(ref: MailboxRef & { forwardTo: string[]; keepCopy: boolean }): Promise<ProviderResult<{ configured: true }>> {
    const address = this.userName(ref);
    const at = address.lastIndexOf("@");
    if (at < 1) return err("invalid_input", "Mailbox address is not valid.", "not_performed", false);
    const targets = [...(ref.keepCopy ? [address] : []), ...ref.forwardTo.map((t) => t.toLowerCase())];
    if (!targets.length) return err("invalid_input", "No forwarding target given.", "not_performed", false);
    const r = await this.call<unknown>(
      "createRoutingRule",
      { domainName: address.slice(at + 1), prefix: false, matchUser: address.slice(0, at), targetAddresses: targets, catchall: false },
      true
    );
    if (!r.ok) return r;
    return { ok: true, value: { configured: true } };
  }

  async getServiceDetails(_ref: ProviderServiceRef): Promise<ProviderResult<ProviderServiceDetails>> {
    const r = await this.listDomains(_ref);
    if (!r.ok) return r;
    return { ok: true, value: { providerServiceId: "purelymail-account", status: "active", domains: r.value } };
  }

  // Purelymail reports no per-mailbox storage through its API.
  async getUsage(_ref: ProviderServiceRef): Promise<ProviderResult<ProviderUsage>> {
    const r = await this.call<{ users: string[] }>("listUser", {}, false);
    if (!r.ok) return r;
    return { ok: true, value: { storageUsedMb: null, mailboxCount: (r.value.users ?? []).length } };
  }

  async checkAccount(): Promise<ProviderResult<{ detail: string }>> {
    const r = await this.call<{ credit: string }>("checkAccountCredit", {}, false);
    if (!r.ok) return r;
    return { ok: true, value: { detail: `Account credit: ${String(r.value.credit ?? "unknown").slice(0, 40)}` } };
  }

  // An app password: works for SMTP and IMAP, revocable on its own, and
  // leaves the mailbox's real password (the client's) untouched.
  async createMailboxLogin(ref: MailboxRef & { label: string }): Promise<ProviderResult<ProviderMailboxLogin>> {
    const userName = this.userName(ref);
    const r = await this.call<{ appPassword: string }>("createAppPassword", { userHandle: userName, name: ref.label.slice(0, 100) }, true);
    if (!r.ok) return r;
    if (typeof r.value.appPassword !== "string" || !r.value.appPassword) return err("provider_error", "Purelymail createAppPassword returned no password.", "unknown", false);
    return {
      ok: true,
      value: { username: userName, password: r.value.appPassword, smtp: { host: PURELYMAIL_SMTP_HOST, port: 465, security: "tls" }, imap: { host: PURELYMAIL_IMAP_HOST, port: 993 } },
    };
  }

  async revokeMailboxLogin(ref: MailboxRef & { password: string }): Promise<ProviderResult<{ revoked: true }>> {
    const r = await this.call<unknown>("deleteAppPassword", { userName: this.userName(ref), appPassword: ref.password }, true);
    if (!r.ok) return r;
    return { ok: true, value: { revoked: true } };
  }

  private noMessageApi<T>(): Promise<ProviderResult<T>> {
    return Promise.resolve(err("not_supported", "Purelymail's API has no message access; mail is read over IMAP by the mail worker.", "not_performed", false));
  }
  listMessages() {
    return this.noMessageApi<never>();
  }
  getMessageDetails() {
    return this.noMessageApi<never>();
  }
  getAttachment() {
    return this.noMessageApi<never>();
  }
}
