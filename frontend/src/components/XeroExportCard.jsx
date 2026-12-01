import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { api } from "../utils/api";
import NumberInput from "./NumberInput";
import XeroConnection, { xeroInvoiceUrl } from "./XeroConnection";

// Admin → Time tracking → Xero invoices (MSP mode). Builds Xero's
// sales-invoice import CSV from everything not yet invoiced in a range:
// one invoice per customer with a line per ticket (billed time), ticket
// minimums, and contract fees. Connected to Xero, "Push to Xero" creates
// them through the API and records them in one step. Otherwise, after the
// CSV import, "Mark as
// invoiced" locks that time and records the fees so they never export
// again. Settings here save with the page's Save bar.

function ymd(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function money(cents, currency) {
  return `${((Number(cents) || 0) / 100).toFixed(2)} ${currency || ""}`.trim();
}

function Field({ label, children, help }) {
  return (
    <label className="flex flex-col gap-1 text-xs text-fg-muted">
      {label}
      {children}
      {help && <span className="text-fg-dim">{help}</span>}
    </label>
  );
}

export default function XeroExportCard({ v, set, dirty, onSettingsChanged }) {
  const now = new Date();
  const [from, setFrom] = useState(ymd(new Date(now.getFullYear(), now.getMonth() - 1, 1)));
  const [to, setTo] = useState(ymd(new Date(now.getFullYear(), now.getMonth(), 0)));
  const [invoiceDate, setInvoiceDate] = useState("");
  // Recurring charges (contract fees, products) bill in advance: this month.
  const [recurringMonth, setRecurringMonth] = useState(ymd(now).slice(0, 7));
  const [approvedOnly, setApprovedOnly] = useState(!!v.billing_require_approval);
  const [preview, setPreview] = useState(null);
  const [download, setDownload] = useState(null); // { token, params }
  const [marked, setMarked] = useState(null);
  const [busy, setBusy] = useState(false);
  const [xero, setXero] = useState(null); // connection status
  const [pushed, setPushed] = useState(null);
  const [log, setLog] = useState([]);

  const loadLog = () => api.get("/api/integrations/xero/log").then(setLog).catch(() => {});
  useEffect(() => {
    api.get("/api/integrations/xero/status").then(setXero).catch(() => {});
    loadLog();
    // Back from Xero's sign-in screen.
    const q = new URLSearchParams(window.location.search);
    if (q.get("xero_connected")) toast.success(`Connected to ${q.get("xero_connected")}`);
    if (q.get("xero_error")) toast.error(q.get("xero_error"));
    if (q.get("xero_connected") || q.get("xero_error")) {
      window.history.replaceState(null, "", window.location.pathname + window.location.hash);
      document.getElementById("xero")?.scrollIntoView();
    }
  }, []);

  function params() {
    const [fy, fm, fd] = from.split("-").map(Number);
    const [ty, tm, td] = to.split("-").map(Number);
    const start = new Date(fy, fm - 1, fd);
    const end = new Date(ty, tm - 1, td + 1); // whole "to" day, local time
    if (!(end > start)) throw new Error("End date must be on or after the start date");
    const p = { from: start.toISOString(), to: end.toISOString() };
    if (approvedOnly) p.approved_only = "1";
    if (invoiceDate) p.invoice_date = invoiceDate;
    if (recurringMonth) p.recurring_month = recurringMonth;
    return p;
  }

  function reset() { setPreview(null); setDownload(null); setMarked(null); setPushed(null); }

  async function runPush() {
    if (!preview?.invoices?.length) return;
    const n = preview.invoices.length;
    if (!window.confirm(`Create ${n} invoice(s) in ${xero.tenant_name || "Xero"} as ${xero.push_status === "AUTHORISED" ? "approved" : "drafts"}, totalling ${money(total, preview.currency)}? Their time locks and their fees won't bill again.`)) return;
    setBusy(true);
    try {
      const r = await api.post("/api/integrations/xero/push", { ...params(), token: preview.token });
      setPushed(r);
      setPreview(null);
      loadLog();
      if (r.failed) toast.error(`${r.created} created, ${r.failed} not created. See below.`);
      else toast.success(`${r.created} invoice(s) created in Xero`);
    } catch (e) { toast.error(e.message); }
    finally { setBusy(false); }
  }

  async function runPreview() {
    setBusy(true);
    try {
      const p = params();
      setPreview(await api.get(`/api/time-tracking/xero/preview?${new URLSearchParams(p)}`));
      setDownload(null);
      setMarked(null);
    } catch (e) { toast.error(e.message); }
    finally { setBusy(false); }
  }

  async function runDownload() {
    setBusy(true);
    try {
      const p = params();
      const res = await fetch(`/api/time-tracking/xero/export?${new URLSearchParams(p)}`, { credentials: "include" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const name = (res.headers.get("Content-Disposition") || "").match(/filename="([^"]+)"/)?.[1] || "xero-invoices.csv";
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setDownload({ token: res.headers.get("X-Export-Token"), params: p });
      setMarked(null);
    } catch (e) { toast.error(e.message); }
    finally { setBusy(false); }
  }

  async function runMark() {
    if (!download) return;
    const n = preview?.invoices?.length;
    if (!window.confirm(`Mark ${n ? `these ${n} invoice(s)` : "this export"} as invoiced? Their time locks and their fees won't export again. Do this after the import into Xero worked.`)) return;
    setBusy(true);
    try {
      const r = await api.post("/api/time-tracking/xero/mark", { ...download.params, token: download.token });
      setMarked(r);
      setDownload(null);
      onSettingsChanged?.(); // the next invoice number moved on
      toast.success(`Marked ${r.invoices.length} invoice(s): ${r.entries} time entries, ${r.fees} fee(s)`);
    } catch (e) { toast.error(e.message); }
    finally { setBusy(false); }
  }

  async function runUndo() {
    if (!marked) return;
    if (!window.confirm(`Undo invoices ${marked.invoices.join(", ")}? Their time unlocks and their fees can export again. The next invoice number stays where it is.`)) return;
    setBusy(true);
    try {
      const r = await api.post("/api/time-tracking/xero/unmark", { invoice_numbers: marked.invoices });
      toast.success(`Undone: ${r.entries} time entries, ${r.fees} fee(s)`);
      setMarked(null);
    } catch (e) { toast.error(e.message); }
    finally { setBusy(false); }
  }

  const total = (preview?.invoices || []).reduce((n, i) => n + i.total_cents, 0);

  return (
    <div id="xero" className="bg-surface border border-border rounded-lg p-4 space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-fg mb-1">Xero invoices</h3>
        <p className="text-xs text-fg-muted">
          One invoice per customer with everything not yet invoiced: billable
          time from the date range (in arrears, defaulting to last month), and
          contract fees and products due through the chosen month (in advance,
          defaulting to this month, and catching up anything missed in the
          last year). Customers with no tickets still get their recurring
          charges. Covered time and time inside a prepaid block bill $0 and
          are left off. Connected to Xero, push the
          invoices straight in; or download a CSV for Xero's import
          (Business → Invoices → Import) and mark it as invoiced afterwards.
          Either way nothing bills twice.
        </p>
      </div>

      {xero && <XeroConnection status={xero} onChange={setXero} />}

      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Sales account code" help="Xero account for each line, e.g. 200 Sales.">
          <input value={v.xero_account_code ?? ""} onChange={(e) => set({ xero_account_code: e.target.value })} className="input py-1 text-sm font-mono" />
        </Field>
        <Field label="Tax rate" help="As named in Xero, e.g. Tax Exempt. Blank: the account's default.">
          <input value={v.xero_tax_type ?? ""} onChange={(e) => set({ xero_tax_type: e.target.value })} className="input py-1 text-sm" />
        </Field>
        <Field label="Bill type code goes in">
          <select value={v.xero_code_as || "item"} onChange={(e) => set({ xero_code_as: e.target.value })} className="input py-1 text-sm">
            <option value="item">Item code (InventoryItemCode)</option>
            <option value="account">Account code (overrides the one above)</option>
            <option value="none">Nowhere</option>
          </select>
        </Field>
        <Field label="Date format" help="CSV only. Match your Xero organisation's region.">
          <select value={v.xero_date_format || "MM/DD/YYYY"} onChange={(e) => set({ xero_date_format: e.target.value })} className="input py-1 text-sm">
            <option value="MM/DD/YYYY">MM/DD/YYYY (US)</option>
            <option value="DD/MM/YYYY">DD/MM/YYYY</option>
          </select>
        </Field>
        <Field label="Due after (days)">
          <NumberInput min="0" max="365" value={v.xero_due_days} onChange={(n) => set({ xero_due_days: n })} className="input py-1 text-sm" />
        </Field>
        <Field label="Invoice numbers" help="CSV only (pushed invoices take Xero's next number). Follow on from Xero's.">
          <span className="flex gap-1">
            <input value={v.xero_invoice_prefix ?? ""} onChange={(e) => set({ xero_invoice_prefix: e.target.value })} className="input py-1 text-sm font-mono w-20" aria-label="Prefix" />
            <NumberInput min="1" value={v.xero_next_invoice_number} onChange={(n) => set({ xero_next_invoice_number: n })} className="input py-1 text-sm font-mono flex-1" aria-label="Next number" />
          </span>
        </Field>
      </div>

      <div className="border-t border-border pt-3 space-y-3">
        {dirty && <p className="text-xs text-amber-700 dark:text-amber-300">Save your changes first: exports use the saved settings.</p>}
        <div className="flex flex-wrap items-end gap-2 text-sm">
          <Field label="Billable time from">
            <input type="date" value={from} onChange={(e) => { setFrom(e.target.value); reset(); }} className="input py-1 w-40" />
          </Field>
          <Field label="to">
            <input type="date" value={to} onChange={(e) => { setTo(e.target.value); reset(); }} className="input py-1 w-40" />
          </Field>
          <Field label="Contract fees & products through">
            <input type="month" value={recurringMonth} onChange={(e) => { setRecurringMonth(e.target.value); reset(); }} className="input py-1 w-40" title="Fees and products due up to the end of this month that haven't been invoiced yet" />
          </Field>
          <Field label="Invoice date">
            <input type="date" value={invoiceDate} onChange={(e) => { setInvoiceDate(e.target.value); reset(); }} className="input py-1 w-40" title="Blank: the last day of the range" />
          </Field>
          <label className="inline-flex items-center gap-1 text-xs pb-1.5">
            <input type="checkbox" checked={approvedOnly} onChange={(e) => { setApprovedOnly(e.target.checked); reset(); }} />
            approved time only
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button onClick={runPreview} disabled={busy || dirty} className="btn btn-sm btn-secondary">Preview</button>
          {xero?.connected && (
            <button
              onClick={runPush}
              disabled={busy || dirty || !preview?.invoices?.length}
              title={preview ? "" : "Preview first, then push what you see"}
              className="btn btn-sm btn-primary"
            >
              Push to Xero
            </button>
          )}
          <button onClick={runDownload} disabled={busy || dirty} className={`btn btn-sm ${xero?.connected ? "btn-secondary" : "btn-primary"}`}>Download Xero CSV</button>
          {download && (
            <button onClick={runMark} disabled={busy} className="btn btn-sm btn-secondary">Imported OK: mark as invoiced</button>
          )}
          {marked && (
            <button onClick={runUndo} disabled={busy} className="btn btn-sm btn-secondary">Undo {marked.invoices.join(", ")}</button>
          )}
        </div>

        {preview && (
          preview.invoices.length === 0 ? (
            <p className="text-sm text-fg-dim">Nothing to invoice in that range.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-fg-muted border-b border-border">
                    <th className="py-1 pr-3 font-medium">Invoice</th>
                    <th className="py-1 pr-3 font-medium">Customer</th>
                    <th className="py-1 pr-3 font-medium text-right">Lines</th>
                    <th className="py-1 pr-3 font-medium text-right">Time entries</th>
                    <th className="py-1 pr-3 font-medium text-right">Fees</th>
                    <th className="py-1 font-medium text-right">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.invoices.map((i) => (
                    <tr key={i.number} className="border-b border-border/60">
                      <td className="py-1 pr-3 font-mono">{i.number}</td>
                      <td className="py-1 pr-3">{i.customer_name}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{i.lines}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{i.entries}</td>
                      <td className="py-1 pr-3 text-right tabular-nums">{i.fees}</td>
                      <td className="py-1 text-right tabular-nums">{money(i.total_cents, preview.currency)}</td>
                    </tr>
                  ))}
                  <tr>
                    <td colSpan={5} className="py-1 pr-3 text-right text-xs text-fg-muted">Invoice date {preview.invoice_date}</td>
                    <td className="py-1 text-right tabular-nums font-semibold">{money(total, preview.currency)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          )
        )}
        {pushed && (
          <ul className="text-sm space-y-1">
            {pushed.results.map((r, i) => (
              <li key={i} className={r.ok ? "" : "text-red-700 dark:text-red-400"}>
                {r.ok ? "✓" : "✗"} {r.customer_name}: {money(r.total_cents, preview?.currency || v.billing_currency)}
                {r.ok && (
                  <> as <a href={xeroInvoiceUrl(r.xero_invoice_id)} target="_blank" rel="noreferrer" className="text-brand hover:underline font-mono">{r.invoice_number || "invoice"}</a>
                    <span className="text-xs text-fg-muted"> ({r.entries} entries, {r.fees} fees)</span></>
                )}
                {!r.ok && <span className="block text-xs">{r.error}</span>}
              </li>
            ))}
            {pushed.failed > 0 && <li className="text-xs text-fg-muted">Fix what Xero reported, then preview and push again. Only the ones not created are sent.</li>}
          </ul>
        )}
        {preview?.unassigned_entries > 0 && (
          <p className="text-xs text-amber-700 dark:text-amber-300">
            {preview.unassigned_entries} billable item(s) aren't linked to a customer and were left out. Link the ticket's project
            to a customer, or set the ticket's customer, then preview again.
          </p>
        )}
      </div>

      {log.length > 0 && (
        <details className="border-t border-border pt-3">
          <summary className="text-xs text-fg-muted cursor-pointer">Recently created in Xero ({log.length})</summary>
          <table className="w-full text-sm mt-2">
            <tbody>
              {log.map((l) => (
                <tr key={l.id} className="border-b border-border/60">
                  <td className="py-1 pr-3 font-mono">
                    <a href={xeroInvoiceUrl(l.xero_invoice_id)} target="_blank" rel="noreferrer" className="text-brand hover:underline">{l.invoice_number || "invoice"}</a>
                  </td>
                  <td className="py-1 pr-3">{l.contact_name}</td>
                  <td className="py-1 pr-3 text-right tabular-nums">{money(l.total_cents, v.billing_currency)}</td>
                  <td className="py-1 pr-3 text-xs text-fg-muted">{l.status}</td>
                  <td className="py-1 text-xs text-fg-muted">{new Date(l.pushed_at).toLocaleString()}{l.pushed_by_name ? ` · ${l.pushed_by_name}` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}
