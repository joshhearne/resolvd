import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { api } from "../utils/api";

// The Xero app + organisation connection, at the top of the Xero
// invoices card. An Admin registers an app at developer.xero.com (Web
// app, redirect URI shown here), pastes its client ID and secret, then
// connects. Once connected, invoices can be pushed straight into Xero.

export function xeroInvoiceUrl(id) {
  return `https://go.xero.com/AccountsReceivable/View.aspx?InvoiceID=${encodeURIComponent(id)}`;
}

export default function XeroConnection({ status, onChange }) {
  const [clientId, setClientId] = useState(status.client_id || "");
  const [secret, setSecret] = useState("");
  const [editing, setEditing] = useState(!status.configured);
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState(null);
  const [tenants, setTenants] = useState(null);

  useEffect(() => { setClientId(status.client_id || ""); }, [status.client_id]);

  async function call(fn) {
    setBusy(true);
    try { return await fn(); }
    catch (e) { toast.error(e.message); return null; }
    finally { setBusy(false); }
  }

  const saveApp = () => call(async () => {
    const next = await api.put("/api/integrations/xero/app", { client_id: clientId, client_secret: secret });
    setSecret("");
    setEditing(false);
    onChange(next);
    toast.success("Xero app saved");
  });

  const setOption = (patch) => call(async () => onChange(await api.put("/api/integrations/xero/app", patch)));

  const connect = () => call(async () => {
    const { authorize_url: url } = await api.post("/api/integrations/xero/connect", {});
    window.location.href = url;
  });

  const disconnect = () => {
    if (!window.confirm(`Disconnect ${status.tenant_name || "Xero"}? Pushing stops until you connect again. Invoices already in Xero stay there.`)) return;
    call(async () => {
      await api.post("/api/integrations/xero/disconnect", {});
      setCheck(null);
      onChange(await api.get("/api/integrations/xero/status"));
    });
  };

  const runCheck = () => call(async () => setCheck(await api.get("/api/integrations/xero/check")));
  const loadTenants = () => call(async () => setTenants(await api.get("/api/integrations/xero/tenants")));
  const pickTenant = (id) => call(async () => {
    await api.put("/api/integrations/xero/tenant", { tenant_id: id });
    setTenants(null);
    setCheck(null);
    onChange(await api.get("/api/integrations/xero/status"));
  });

  return (
    <div className="rounded border border-border bg-surface-2/40 p-3 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inline-block w-2 h-2 rounded-full ${status.connected ? "bg-emerald-500" : "bg-fg-dim"}`} />
        <span className="text-sm text-fg">
          {status.connected ? <>Connected to <b>{status.tenant_name || "Xero"}</b></> : "Not connected to Xero"}
        </span>
        <span className="ml-auto flex flex-wrap gap-2">
          {status.connected && (
            <>
              <button onClick={runCheck} disabled={busy} className="btn btn-sm btn-secondary">Check</button>
              <button onClick={loadTenants} disabled={busy} className="btn btn-sm btn-secondary">Switch organisation</button>
              <button onClick={disconnect} disabled={busy} className="btn btn-sm btn-secondary">Disconnect</button>
            </>
          )}
          {!status.connected && status.configured && !editing && (
            <button onClick={connect} disabled={busy} className="btn btn-sm btn-primary">Connect to Xero</button>
          )}
        </span>
      </div>

      {check && (
        <div className="text-xs text-fg-muted space-y-1">
          <p>
            Organisation <b className="text-fg">{check.organisation}</b>
            {check.base_currency && <> · base currency {check.base_currency}</>}
            {check.country && <> · {check.country}</>}
            {check.tax_type && <> · tax rate code <span className="font-mono">{check.tax_type}</span></>}
          </p>
          {check.warnings.length === 0
            ? <p className="text-emerald-700 dark:text-emerald-300">Everything checks out.</p>
            : check.warnings.map((w) => <p key={w} className="text-amber-700 dark:text-amber-300">{w}</p>)}
        </div>
      )}

      {tenants && (
        <div className="text-sm space-y-1">
          {tenants.map((t) => (
            <div key={t.tenant_id} className="flex items-center gap-2">
              <span>{t.name}</span>
              {t.current
                ? <span className="text-xs text-fg-muted">(current)</span>
                : <button onClick={() => pickTenant(t.tenant_id)} disabled={busy} className="text-xs text-brand hover:underline">use this one</button>}
            </div>
          ))}
          <p className="text-xs text-fg-dim">To add an organisation, disconnect and connect again, and pick it on Xero's screen.</p>
        </div>
      )}

      {editing ? (
        <div className="space-y-2">
          <p className="text-xs text-fg-muted">
            Create an app at <b>developer.xero.com → My Apps → New app</b> (integration type <b>Web app</b>) with this
            redirect URI, then paste its client ID and a client secret here.
          </p>
          <code className="block text-xs bg-surface px-2 py-1 rounded border border-border break-all select-all">{status.redirect_uri}</code>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs text-fg-muted">
              Client ID
              <input value={clientId} onChange={(e) => setClientId(e.target.value)} className="input py-1 text-sm font-mono" autoComplete="off" />
            </label>
            <label className="flex flex-col gap-1 text-xs text-fg-muted">
              Client secret {status.client_secret_set && <span className="text-fg-dim">(saved; leave blank to keep)</span>}
              <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} className="input py-1 text-sm font-mono" autoComplete="new-password" />
            </label>
          </div>
          <div className="flex gap-2">
            <button onClick={saveApp} disabled={busy || !clientId.trim() || (!secret && !status.client_secret_set)} className="btn btn-sm btn-primary">Save app</button>
            {status.configured && <button onClick={() => setEditing(false)} className="btn btn-sm btn-secondary">Cancel</button>}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-end gap-x-4 gap-y-2 text-xs text-fg-muted">
          <span>App <span className="font-mono">{status.client_id}</span>{status.from_env && " (from server settings)"}</span>
          {!status.from_env && <button onClick={() => setEditing(true)} className="text-brand hover:underline">change app</button>}
          <label className="flex items-center gap-1">
            Push invoices as
            <select value={status.push_status} onChange={(e) => setOption({ push_status: e.target.value })} disabled={busy} className="input py-0.5 text-xs">
              <option value="DRAFT">Draft</option>
              <option value="AUTHORISED">Approved</option>
            </select>
          </label>
          <label className="flex items-center gap-1" title="Xero apps created from March 2026 must use granular scopes; older apps may still use the broad ones. Reconnect after changing.">
            Scopes
            <select value={status.scope_mode} onChange={(e) => setOption({ scope_mode: e.target.value })} disabled={busy} className="input py-0.5 text-xs">
              <option value="granular">Granular (accounting.invoices)</option>
              <option value="broad">Broad (accounting.transactions)</option>
            </select>
          </label>
        </div>
      )}
    </div>
  );
}
