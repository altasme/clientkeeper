// /email-services/accounts -- the Purelymail accounts ClientKeeper works
// with (CLAUDE.md §40). Each email service is tied to one of them. API
// tokens are write-only: pasted here, verified with Purelymail, stored
// encrypted; only their last 4 characters are ever shown again.

import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import Modal from "../components/Modal";
import { useMe } from "../lib/MeContext";
import { canManageEmail, checkProviderAccount, createProviderAccount, fetchProviderAccounts, formatDateTime, updateProviderAccount, type ProviderAccount } from "../lib/emailServicesApi";

const inputClass = "w-full rounded-lg border border-ink/15 px-3 py-2 text-sm outline-none focus:border-brand-blue";

type Editing = { mode: "add" } | { mode: "rename"; account: ProviderAccount } | { mode: "token"; account: ProviderAccount };

export default function EmailHostingAccountsPage() {
  const { staffUser } = useMe();
  const canManage = canManageEmail(staffUser);
  const [accounts, setAccounts] = useState<ProviderAccount[]>([]);
  const [keySet, setKeySet] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);

  const load = () =>
    fetchProviderAccounts()
      .then((r) => {
        setAccounts(r.accounts);
        setKeySet(r.credentialsKeySet);
      })
      .catch((err: Error) => setError(err.message));
  useEffect(() => {
    load();
  }, []);

  const act = async (id: string, fn: () => Promise<string>) => {
    setBusy(id);
    setError(null);
    setNotice(null);
    try {
      setNotice(await fn());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
      load();
    }
  };

  return (
    <div>
      <Link to="/email-services" className="text-xs font-semibold text-brand-blue hover:underline">
        ← Email Services
      </Link>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-brand-navy">Hosting Accounts</h1>
        {canManage && (
          <button type="button" onClick={() => setEditing({ mode: "add" })} disabled={!keySet} className="rounded-full bg-brand-blue px-4 py-2 text-sm font-semibold text-white transition hover:bg-[#0b57cc] disabled:opacity-50">
            + Add Account
          </button>
        )}
      </div>
      <p className="mt-1 max-w-3xl text-sm text-ink/60">
        The Purelymail accounts client mailboxes are created in. Each email service uses one of them. A token is checked with Purelymail before it is saved, kept encrypted, and never shown again.
      </p>
      {!keySet && (
        <p className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          MAIL_CREDENTIALS_KEY isn't set on this deployment, so tokens and mailbox logins can't be stored. Set it in Cloudflare (Pages and the mail worker) first. See CLAUDE.md §40.
        </p>
      )}
      {error && <p className="mt-4 text-sm text-red-600">{error}</p>}
      {notice && <p className="mt-4 text-sm text-emerald-700">{notice}</p>}

      <div className="mt-4 grid grid-cols-1 gap-3 md:hidden">
        {accounts.map((a) => (
          <div key={a.id} className={`min-w-0 rounded-xl border border-ink/10 bg-white p-4 ${a.status === "disabled" ? "opacity-60" : ""}`}>
            <AccountSummary account={a} />
            {canManage && <AccountActions account={a} busy={busy === a.id} onEdit={setEditing} onAct={act} />}
          </div>
        ))}
      </div>

      <div className="mt-4 hidden overflow-x-auto rounded-xl border border-ink/10 bg-white md:block">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-ink/10 text-xs uppercase tracking-wide text-ink/40">
            <tr>
              <th className="px-4 py-3">Account</th>
              <th className="px-4 py-3">Token</th>
              <th className="px-4 py-3">Services</th>
              <th className="px-4 py-3">Live mailboxes</th>
              <th className="px-4 py-3">Last check</th>
              <th className="px-4 py-3" />
            </tr>
          </thead>
          <tbody>
            {accounts.map((a) => (
              <tr key={a.id} className={`border-b border-ink/5 align-top last:border-0 ${a.status === "disabled" ? "opacity-60" : ""}`}>
                <td className="px-4 py-3">
                  <span className="font-semibold text-brand-navy">{a.name}</span>
                  {a.status === "disabled" && <span className="ml-2 rounded-full bg-ink/10 px-2 py-0.5 text-xs text-ink/60">Disabled</span>}
                </td>
                <td className="whitespace-nowrap px-4 py-3 font-mono text-xs text-ink/60">••••{a.tokenHint}</td>
                <td className="px-4 py-3 text-ink/70">{a.serviceCount}</td>
                <td className="px-4 py-3 text-ink/70">{a.liveMailboxCount}</td>
                <td className="px-4 py-3 text-xs">
                  <CheckState account={a} />
                </td>
                <td className="px-4 py-3 text-right">{canManage && <AccountActions account={a} busy={busy === a.id} onEdit={setEditing} onAct={act} />}</td>
              </tr>
            ))}
            {accounts.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-ink/40">
                  No hosting accounts yet. Add your Purelymail account to start creating mailboxes from ClientKeeper.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {accounts.length === 0 && <p className="mt-4 text-center text-sm text-ink/40 md:hidden">No hosting accounts yet.</p>}

      {editing && (
        <AccountModal
          editing={editing}
          onClose={() => setEditing(null)}
          onSaved={(msg) => {
            setEditing(null);
            setNotice(msg);
            load();
          }}
        />
      )}
    </div>
  );
}

function CheckState({ account }: { account: ProviderAccount }) {
  if (!account.lastCheckedAt) return <span className="text-ink/40">Never</span>;
  return account.lastCheckError ? (
    <span className="text-red-600">
      Failed {formatDateTime(account.lastCheckedAt)}: {account.lastCheckError}
    </span>
  ) : (
    <span className="text-emerald-700">OK {formatDateTime(account.lastCheckedAt)}</span>
  );
}

function AccountSummary({ account: a }: { account: ProviderAccount }) {
  return (
    <div className="min-w-0">
      <p className="break-words font-semibold text-brand-navy">
        {a.name}
        {a.status === "disabled" && <span className="ml-2 rounded-full bg-ink/10 px-2 py-0.5 text-xs font-normal text-ink/60">Disabled</span>}
      </p>
      <p className="mt-1 text-xs text-ink/60">
        Token ••••{a.tokenHint} · {a.serviceCount} service{a.serviceCount === 1 ? "" : "s"} · {a.liveMailboxCount} live mailbox{a.liveMailboxCount === 1 ? "" : "es"}
      </p>
      <p className="mt-1 text-xs">
        <CheckState account={a} />
      </p>
    </div>
  );
}

function AccountActions({ account: a, busy, onEdit, onAct }: { account: ProviderAccount; busy: boolean; onEdit: (e: Editing) => void; onAct: (id: string, fn: () => Promise<string>) => void }) {
  const link = "text-xs font-semibold text-brand-blue hover:underline disabled:opacity-50";
  return (
    <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 md:mt-0 md:justify-end">
      <button type="button" className={link} disabled={busy} onClick={() => onAct(a.id, async () => {
        const r = await checkProviderAccount(a.id);
        return r.ok ? `${a.name}: token works. ${r.detail}` : `${a.name}: ${r.detail}`;
      })}>
        {busy ? "Working…" : "Check"}
      </button>
      <button type="button" className={link} disabled={busy} onClick={() => onEdit({ mode: "rename", account: a })}>
        Rename
      </button>
      <button type="button" className={link} disabled={busy} onClick={() => onEdit({ mode: "token", account: a })}>
        Replace token
      </button>
      <button
        type="button"
        className={link}
        disabled={busy}
        onClick={() =>
          onAct(a.id, async () => {
            await updateProviderAccount(a.id, { status: a.status === "active" ? "disabled" : "active" });
            return a.status === "active" ? `${a.name} disabled. Its services can't reach Purelymail until it is enabled again.` : `${a.name} enabled.`;
          })
        }
      >
        {a.status === "active" ? "Disable" : "Enable"}
      </button>
    </div>
  );
}

function AccountModal({ editing, onClose, onSaved }: { editing: Editing; onClose: () => void; onSaved: (msg: string) => void }) {
  const current = editing.mode === "add" ? null : editing.account;
  const [name, setName] = useState(current?.name ?? "");
  const [token, setToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const askName = editing.mode !== "token";
  const askToken = editing.mode !== "rename";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      if (editing.mode === "add") {
        const r = await createProviderAccount({ name: name.trim(), apiToken: token.trim() });
        onSaved(`${r.account.name} added. ${r.check}`);
      } else if (editing.mode === "rename") {
        await updateProviderAccount(editing.account.id, { name: name.trim() });
        onSaved("Account renamed.");
      } else {
        await updateProviderAccount(editing.account.id, { apiToken: token.trim() });
        onSaved(`Token for ${editing.account.name} replaced.`);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const title = editing.mode === "add" ? "Add Hosting Account" : editing.mode === "rename" ? "Rename Account" : `Replace Token: ${editing.account.name}`;
  return (
    <Modal open onClose={onClose} title={title}>
      <form onSubmit={submit} className="space-y-3">
        {askName && (
          <div>
            <label className="text-xs font-semibold text-ink/60" htmlFor="ha-name">
              Name
            </label>
            <input id="ha-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Purelymail Main" maxLength={80} className={`${inputClass} mt-1`} />
          </div>
        )}
        {askToken && (
          <div>
            <label className="text-xs font-semibold text-ink/60" htmlFor="ha-token">
              Purelymail API token
            </label>
            <input id="ha-token" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} className={`${inputClass} mt-1 font-mono`} />
            <p className="mt-1 text-xs text-ink/50">From Purelymail: Account, API. It is checked now, stored encrypted, and never shown again.</p>
          </div>
        )}
        {error && <p className="text-sm text-red-600">{error}</p>}
        <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
          <button type="button" onClick={onClose} className="rounded-full px-4 py-2 text-sm font-semibold text-ink/60 hover:bg-paper-alt">
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting || (askName && !name.trim()) || (askToken && !token.trim())}
            className="rounded-full bg-brand-blue px-4 py-2 text-sm font-semibold text-white transition hover:bg-[#0b57cc] disabled:opacity-50"
          >
            {submitting ? "Checking…" : "Save"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
