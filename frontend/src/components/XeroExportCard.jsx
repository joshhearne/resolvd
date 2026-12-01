import { useState } from "react";
import toast from "react-hot-toast";
import { api } from "../utils/api";
import NumberInput from "./NumberInput";

// Admin → Time tracking → Xero invoices (MSP mode). Builds Xero's
// sales-invoice import CSV from everything not yet invoiced in a range:
// one invoice per customer with a line per ticket (billed time), ticket
// minimums, and contract fees. After the import into Xero, "Mark as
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
  const [approvedOnly, setApprovedOnly] = useState(!!v.billing_require_approval);
  const [preview, setPreview] = useState(null);
  const [download, setDownload] = useState(null); // { token, params }
  const [marked, setMarked] = useState(null);
  const [busy, setBusy] = useState(false);

  function params() {
    const [fy, fm, fd] = from.split("-").map(Number);
    const [ty, tm, td] = to.split("-").map(Number);
    const start = new Date(fy, fm - 1, fd);
    const end = new Date(ty, tm - 1, td + 1); // whole "to" day, local time
    if (!(end > start)) throw new Error("End date must be on or after the start date");
    const p = { from: start.toISOString(), to: end.toISOString() };
    if (approvedOnly) p.approved_only = "1";
    if (invoiceDate) p.invoice_date = invoiceDate;
    return p;
  }

  function reset() { setPreview(null); setDownload(null); setMarked(null); }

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
    <div className="bg-surface border border-border rounded-lg p-4 space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-fg mb-1">Xero invoices</h3>
        <p className="text-xs text-fg-muted">
          A CSV for Xero's sales-invoice import (Business → Invoices → Import)
          of everything not yet invoiced in the range: one draft invoice per
          customer, with a line per ticket for billed time, ticket minimums,
          and contract fees (flat or monthly). Covered time and time inside a
          prepaid block bill $0 and are left off. After the import works,
          mark the export as invoiced so nothing bills twice.
        </p>
      </div>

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
        <Field label="Date format" help="Match your Xero organisation's region.">
          <select value={v.xero_date_format || "MM/DD/YYYY"} onChange={(e) => set({ xero_date_format: e.target.value })} className="input py-1 text-sm">
            <option value="MM/DD/YYYY">MM/DD/YYYY (US)</option>
            <option value="DD/MM/YYYY">DD/MM/YYYY</option>
          </select>
        </Field>
        <Field label="Due after (days)">
          <NumberInput min="0" max="365" value={v.xero_due_days} onChange={(n) => set({ xero_due_days: n })} className="input py-1 text-sm" />
        </Field>
        <Field label="Invoice numbers" help="Set the next number to follow on from Xero's.">
          <span className="flex gap-1">
            <input value={v.xero_invoice_prefix ?? ""} onChange={(e) => set({ xero_invoice_prefix: e.target.value })} className="input py-1 text-sm font-mono w-20" aria-label="Prefix" />
            <NumberInput min="1" value={v.xero_next_invoice_number} onChange={(n) => set({ xero_next_invoice_number: n })} className="input py-1 text-sm font-mono flex-1" aria-label="Next number" />
          </span>
        </Field>
      </div>

      <div className="border-t border-border pt-3 space-y-3">
        {dirty && <p className="text-xs text-amber-700 dark:text-amber-300">Save your changes first: exports use the saved settings.</p>}
        <div className="flex flex-wrap items-end gap-2 text-sm">
          <Field label="Time from">
            <input type="date" value={from} onChange={(e) => { setFrom(e.target.value); reset(); }} className="input py-1 w-40" />
          </Field>
          <Field label="to">
            <input type="date" value={to} onChange={(e) => { setTo(e.target.value); reset(); }} className="input py-1 w-40" />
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
          <button onClick={runDownload} disabled={busy || dirty} className="btn btn-sm btn-primary">Download Xero CSV</button>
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
        {preview?.unassigned_entries > 0 && (
          <p className="text-xs text-amber-700 dark:text-amber-300">
            {preview.unassigned_entries} billable item(s) aren't linked to a customer and were left out. Link the ticket's project
            to a customer, or set the ticket's customer, then preview again.
          </p>
        )}
      </div>
    </div>
  );
}
