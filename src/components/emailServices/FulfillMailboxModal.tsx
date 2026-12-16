// "Fulfill manually" dialog for EmailServiceDetailPage (CLAUDE.md §35, §39).
// Staff create the mailbox in Purelymail's own dashboard, then record it
// here: Purelymail's id for it (the full address, prefilled) plus the SMTP
// profile key the mail worker will use for it, for sending and for the
// IMAP inbound sync. There is deliberately no password field: the mailbox
// password lives in Purelymail. When the service has a hosting account
// (§40), ClientKeeper creates and stores the webmail login itself (an app
// password) after fulfilling; without one, the login goes into the
// MAIL_SMTP_PROFILES_JSON secret by hand. With a hosting account staff
// would normally create the mailbox from ClientKeeper instead; this dialog
// is for mailboxes made in Purelymail's dashboard.)

import { useEffect, useState, type FormEvent } from "react";
import Modal from "../Modal";
import { defaultSmtpProfileKey, fulfillEmailMailbox, type EmailMailbox } from "../../lib/emailServicesApi";

const inputClass = "w-full rounded-lg border border-ink/15 px-3 py-2 text-sm outline-none focus:border-brand-blue";
const primaryBtn = "rounded-full bg-brand-blue px-4 py-2 text-sm font-semibold text-white transition hover:bg-[#0b57cc] disabled:opacity-50";

export default function FulfillMailboxModal({
  serviceId,
  serviceProviderId,
  hostingAccountName,
  mailbox,
  onClose,
  onDone,
}: {
  serviceId: string;
  serviceProviderId: string | null;
  hostingAccountName: string | null;
  mailbox: EmailMailbox | null;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [providerMailboxId, setProviderMailboxId] = useState("");
  const [providerServiceId, setProviderServiceId] = useState("");
  const [smtpProfileKey, setSmtpProfileKey] = useState("");
  const [createBridge, setCreateBridge] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!mailbox) return;
    setProviderMailboxId(mailbox.providerMailboxId ?? mailbox.address);
    setProviderServiceId(mailbox.providerServiceId ?? serviceProviderId ?? "");
    setSmtpProfileKey(defaultSmtpProfileKey(serviceId, mailbox.address));
    setCreateBridge(true);
    setError(null);
  }, [mailbox, serviceId, serviceProviderId]);

  if (!mailbox) return null;
  const domain = mailbox.address.split("@")[1] ?? "";
  const key = smtpProfileKey.trim() || "(enter a key above)";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!providerMailboxId.trim()) {
      setError("Provider mailbox id is required (for Purelymail, the full address).");
      return;
    }
    if (createBridge && !smtpProfileKey.trim()) {
      setError("SMTP profile key is required to create the webmail bridge account.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await fulfillEmailMailbox(serviceId, mailbox.id, {
        providerMailboxId: providerMailboxId.trim(),
        providerServiceId: providerServiceId.trim() || undefined,
        smtpProfileKey: createBridge ? smtpProfileKey.trim() : undefined,
        createBridgeAccount: createBridge,
      });
      onDone(
        r.login
          ? "error" in r.login
            ? `${mailbox.address} is active and linked to webmail, but its login wasn't created: ${r.login.error} Use "Create login" on the mailbox to try again.`
            : `${mailbox.address} is active and linked to webmail, with its login stored.`
          : r.smtpProfile
            ? `${mailbox.address} is active and linked to webmail. SMTP profile key: "${r.smtpProfile}".`
            : `${mailbox.address} is active.`
      );
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={`Fulfill ${mailbox.address} manually`}>
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm text-ink/60">Records a mailbox you created yourself in Purelymail's dashboard. Nothing is sent to Purelymail from here.</p>
        <div>
          <label className="text-xs font-semibold text-ink/60" htmlFor="fulfill-mailbox-id">
            Provider mailbox id (Purelymail: the full address)
          </label>
          <input id="fulfill-mailbox-id" className={`${inputClass} mt-1`} autoComplete="off" value={providerMailboxId} onChange={(e) => setProviderMailboxId(e.target.value)} />
        </div>
        <div>
          <label className="text-xs font-semibold text-ink/60" htmlFor="fulfill-service-id">
            Provider service id (optional; leave blank for Purelymail)
          </label>
          <input id="fulfill-service-id" className={`${inputClass} mt-1`} autoComplete="off" value={providerServiceId} onChange={(e) => setProviderServiceId(e.target.value)} />
        </div>
        <label className="flex items-start gap-2 text-sm text-ink/80">
          <input type="checkbox" className="mt-1" checked={createBridge} onChange={(e) => setCreateBridge(e.target.checked)} />
          <span>Create webmail bridge account (so this mailbox appears in /mail and its inbox syncs from Purelymail over IMAP)</span>
        </label>
        {createBridge && (
          <div>
            <label className="text-xs font-semibold text-ink/60" htmlFor="fulfill-smtp-key">
              SMTP profile key
            </label>
            <input id="fulfill-smtp-key" className={`${inputClass} mt-1 font-mono`} autoComplete="off" value={smtpProfileKey} onChange={(e) => setSmtpProfileKey(e.target.value)} />
            <p className="mt-1 text-xs text-ink/50">A name only, not a password. Lowercase letters, numbers, dots, dashes, underscores.</p>
          </div>
        )}

        <div className="rounded-xl border border-ink/10 bg-paper-alt p-3 text-xs text-ink/70">
          <p className="mb-1 font-semibold text-ink/80">Runbook</p>
          <ol className="list-decimal space-y-1 pl-4">
            <li>
              Create the mailbox <span className="font-mono">{mailbox.address}</span> in Purelymail's own dashboard (Users page).
            </li>
            <li>Set its password there. Never type it into ClientKeeper.</li>
            <li>The mailbox id above is prefilled with the address, which is what Purelymail uses. Click Fulfill.</li>
            {createBridge && hostingAccountName && (
              <li>
                ClientKeeper then creates this mailbox's webmail login itself (a Purelymail app password under <span className="font-semibold">{hostingAccountName}</span>) and stores it encrypted. It is used to send and for
                the IMAP inbox sync. Nothing to add to any secret.
              </li>
            )}
            {createBridge && !hostingAccountName && (
              <li>
                Give Claude the password for {mailbox.address} (as a file, never in chat) and this exact profile key: <span className="font-mono">"{key}"</span>. It goes into the{" "}
                <span className="font-mono">MAIL_SMTP_PROFILES_JSON</span> secret on both the mail worker and the Pages project as{" "}
                <span className="font-mono">smtp.purelymail.com</span>:465, username {mailbox.address}, then both are redeployed. The same login is used to send, for client login, and for the IMAP inbox sync. Until then, sending fails with "not configured" and no mail syncs. (Choosing a hosting account for this service avoids this step.)
              </li>
            )}
            <li>
              Altaventures manages DNS for <span className="font-mono">{domain}</span>: if the domain is new to Purelymail, add it there first, then Claude publishes Purelymail's records in Cloudflare (MX, SPF, the three DKIM
              CNAMEs, DMARC, and the account's ownership TXT) if they aren't there already.
            </li>
          </ol>
        </div>

        {error && <p className="text-sm text-red-600">{error}</p>}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="rounded-full px-4 py-2 text-sm font-semibold text-ink/60 hover:bg-paper-alt">
            Cancel
          </button>
          <button type="submit" disabled={busy} className={primaryBtn}>
            {busy ? "Working…" : "Fulfill"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
