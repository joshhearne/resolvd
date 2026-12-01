import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { api } from "../utils/api";
import { formatMoney } from "./BillingAdmin";

// Products you resell on contracts (RMM, MDR, email security…):
// Admin → Time tracking → Products for the catalog, and the customer's
// Billing tab for their own prices and contract lines. Cost never leaves
// Resolvd; invoices carry the sale price only.

export function marginLabel(priceCents, costCents) {
  const p = Number(priceCents) || 0;
  const c = Number(costCents) || 0;
  if (p <= 0) return "—";
  return `${Math.round(((p - c) / p) * 1000) / 10}%`;
}

const cents = (v) => Math.round((Number(v) || 0) * 100);
const EMPTY = { name: "", code: "", unit_label: "seat", billing: "monthly", unit_cost: "", unit_price: "" };

export function ProductsCard() {
  const [list, setList] = useState(null);
  const [f, setF] = useState(EMPTY);

  const load = () => api.get("/api/billing/products").then(setList).catch((e) => toast.error(e.message));
  useEffect(() => { load(); }, []);

  async function add(e) {
    e.preventDefault();
    try {
      await api.post("/api/billing/products", { ...f, sort_order: (list?.length || 0) * 10 });
      setF(EMPTY);
      load();
    } catch (err) { toast.error(err.message); }
  }
  async function patch(p, body) {
    try { await api.patch(`/api/billing/products/${p.id}`, body); load(); }
    catch (err) { toast.error(err.message); }
  }
  async function remove(p) {
    if (!window.confirm(`Remove product "${p.name}"?`)) return;
    try {
      const r = await api.delete(`/api/billing/products/${p.id}`);
      if (r.retired) toast("A contract has used it, so it was retired instead of deleted.");
      load();
    } catch (err) { toast.error(err.message); }
  }
  const blurPatch = (p, key, numeric) => (e) => {
    const raw = e.target.value.trim();
    const cur = p[key] ?? "";
    if (numeric ? Number(raw) === Number(cur) : raw === String(cur)) return;
    if (key === "name" && !raw) return;
    patch(p, { [key]: raw });
  };

  return (
    <div className="bg-surface border border-border rounded-lg p-4">
      <h3 className="text-sm font-semibold text-fg mb-1">Products</h3>
      <p className="text-xs text-fg-muted mb-3">
        What you resell on contracts: RMM, MDR, email security, backup… with
        your cost and your list price per unit. Monthly products bill every
        month on the contract's monthly day; one-time products bill once.
        Give a customer their own price on their Billing tab. The code is
        the item code in Xero.
      </p>
      {list === null ? (
        <p className="text-sm text-fg-muted">Loading…</p>
      ) : (
        <div className="overflow-x-auto mb-3">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-fg-muted border-b border-border">
                <th className="py-1 pr-2 font-medium">Product</th>
                <th className="py-1 pr-2 font-medium">Code</th>
                <th className="py-1 pr-2 font-medium">Per</th>
                <th className="py-1 pr-2 font-medium">Billing</th>
                <th className="py-1 pr-2 font-medium text-right">Cost</th>
                <th className="py-1 pr-2 font-medium text-right">Price</th>
                <th className="py-1 pr-2 font-medium text-right">Margin</th>
                <th className="py-1" />
              </tr>
            </thead>
            <tbody>
              {list.length === 0 && <tr><td colSpan={8} className="py-2 text-fg-dim">No products yet.</td></tr>}
              {list.map((p) => (
                <tr key={`${p.id}-${p.unit_price}-${p.unit_cost}`} className={`border-b border-border/60 ${p.active ? "" : "opacity-60"}`}>
                  <td className="py-1 pr-2"><input defaultValue={p.name} onBlur={blurPatch(p, "name")} className="input py-1 w-40" aria-label="Name" /></td>
                  <td className="py-1 pr-2"><input defaultValue={p.code || ""} onBlur={blurPatch(p, "code")} className="input py-1 w-24 font-mono" aria-label="Code" /></td>
                  <td className="py-1 pr-2"><input defaultValue={p.unit_label} onBlur={blurPatch(p, "unit_label")} className="input py-1 w-20" aria-label="Unit" /></td>
                  <td className="py-1 pr-2">
                    <select value={p.billing} onChange={(e) => patch(p, { billing: e.target.value })} className="input py-1 w-auto" aria-label="Billing">
                      <option value="monthly">Monthly</option>
                      <option value="one_time">One-time</option>
                    </select>
                  </td>
                  <td className="py-1 pr-2 text-right"><input type="number" min="0" step="0.01" defaultValue={p.unit_cost} onBlur={blurPatch(p, "unit_cost", true)} className="input py-1 w-24 text-right" aria-label="Cost" /></td>
                  <td className="py-1 pr-2 text-right"><input type="number" min="0" step="0.01" defaultValue={p.unit_price} onBlur={blurPatch(p, "unit_price", true)} className="input py-1 w-24 text-right" aria-label="Price" /></td>
                  <td className="py-1 pr-2 text-right tabular-nums text-xs text-fg-muted">{marginLabel(cents(p.unit_price), cents(p.unit_cost))}</td>
                  <td className="py-1 text-right whitespace-nowrap">
                    <label className="inline-flex items-center gap-1 text-xs mr-2">
                      <input type="checkbox" checked={p.active} onChange={() => patch(p, { active: !p.active })} />
                      active
                    </label>
                    <button onClick={() => remove(p)} className="text-xs text-fg-muted hover:text-red-600">remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <form onSubmit={add} className="flex flex-wrap items-end gap-2 text-sm">
        <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="New product, e.g. MDR" className="input py-1 w-44" />
        <input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} placeholder="Code" className="input py-1 w-24 font-mono" />
        <input value={f.unit_label} onChange={(e) => setF({ ...f, unit_label: e.target.value })} placeholder="per seat" className="input py-1 w-20" aria-label="Unit" />
        <select value={f.billing} onChange={(e) => setF({ ...f, billing: e.target.value })} className="input py-1 w-auto">
          <option value="monthly">Monthly</option>
          <option value="one_time">One-time</option>
        </select>
        <input type="number" min="0" step="0.01" value={f.unit_cost} onChange={(e) => setF({ ...f, unit_cost: e.target.value })} placeholder="Cost" className="input py-1 w-24" />
        <input type="number" min="0" step="0.01" value={f.unit_price} onChange={(e) => setF({ ...f, unit_price: e.target.value })} placeholder="Price" className="input py-1 w-24" />
        <button type="submit" className="btn btn-sm btn-secondary" disabled={!f.name.trim() || f.unit_price === ""}>Add product</button>
      </form>
    </div>
  );
}

// Customer → Billing tab: this customer's own prices.
export function CustomerPrices({ company, products, currency, onChanged }) {
  const [rows, setRows] = useState(null);
  const [pid, setPid] = useState("");
  const [price, setPrice] = useState("");
  const [note, setNote] = useState("");
  const money = (c) => formatMoney(c, currency);

  const load = () => api.get(`/api/billing/companies/${company.id}/prices`).then(setRows).catch((e) => toast.error(e.message));
  useEffect(() => { load(); }, [company.id]);

  async function save(productId, unitPrice, n) {
    try {
      setRows(await api.put(`/api/billing/companies/${company.id}/prices/${productId}`, { unit_price: unitPrice, note: n }));
      onChanged?.();
      return true;
    } catch (e) { toast.error(e.message); return false; }
  }
  async function add(e) {
    e.preventDefault();
    if (await save(Number(pid), price, note)) { setPid(""); setPrice(""); setNote(""); }
  }
  async function remove(r) {
    try {
      setRows(await api.delete(`/api/billing/companies/${company.id}/prices/${r.product_id}`));
      onChanged?.();
    } catch (e) { toast.error(e.message); }
  }

  const priced = new Set((rows || []).map((r) => r.product_id));
  const choices = products.filter((p) => p.active && !priced.has(p.id));
  const picked = products.find((p) => String(p.id) === String(pid));

  return (
    <div className="border border-border rounded p-3 space-y-2">
      <div>
        <h4 className="text-sm font-semibold text-fg">Customer prices</h4>
        <p className="text-xs text-fg-muted">
          Prices this customer pays instead of the list price, on every contract of theirs, e.g. a legacy rate they kept.
        </p>
      </div>
      {rows === null ? <p className="text-sm text-fg-muted">Loading…</p> : rows.length === 0 ? (
        <p className="text-sm text-fg-dim">None. This customer pays list prices.</p>
      ) : (
        <ul className="text-sm divide-y divide-border">
          {rows.map((r) => (
            <li key={r.product_id} className="py-1 flex flex-wrap items-center gap-x-3 gap-y-1">
              <b className="text-fg">{r.product_name}</b>
              <span className="tabular-nums">{money(cents(r.unit_price))} / {r.unit_label}</span>
              <span className="text-xs text-fg-muted">
                list {money(cents(r.list_price))} · margin {marginLabel(cents(r.unit_price), cents(r.unit_cost))}
                {r.note && <> · {r.note}</>}
              </span>
              <button onClick={() => remove(r)} className="ml-auto text-xs text-fg-muted hover:text-red-600">back to list price</button>
            </li>
          ))}
        </ul>
      )}
      {choices.length > 0 && (
        <form onSubmit={add} className="flex flex-wrap items-center gap-2 text-sm">
          <select value={pid} onChange={(e) => setPid(e.target.value)} className="input py-1 w-auto">
            <option value="">Product…</option>
            {choices.map((p) => <option key={p.id} value={p.id}>{p.name} (list {money(cents(p.unit_price))})</option>)}
          </select>
          <input type="number" min="0" step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="Their price" className="input py-1 w-28" />
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional), e.g. kept EDR pricing" className="input py-1 w-60" maxLength={200} />
          {picked && price !== "" && (
            <span className="text-xs text-fg-muted">margin {marginLabel(cents(price), cents(picked.unit_cost))}</span>
          )}
          <button type="submit" className="btn btn-sm btn-secondary" disabled={!pid || price === ""}>Set price</button>
        </form>
      )}
    </div>
  );
}

// Product lines on one contract (shown on the contract in the customer's
// Billing tab).
export function ContractProducts({ company, contract, products, currency, onChanged }) {
  const [pid, setPid] = useState("");
  const [qty, setQty] = useState("1");
  const money = (c) => formatMoney(c, currency);
  const base = `/api/billing/companies/${company.id}/contracts/${contract.id}/products`;
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const lines = contract.products || [];
  const live = lines.filter((l) => !l.ends_on || l.ends_on >= today);
  const monthly = live.filter((l) => l.billing === "monthly");
  const mRev = monthly.reduce((n, l) => n + l.total_cents, 0);
  const mCost = monthly.reduce((n, l) => n + l.cost_cents, 0);

  async function add(e) {
    e.preventDefault();
    try { await api.post(base, { product_id: Number(pid), quantity: qty }); setPid(""); setQty("1"); onChanged(); }
    catch (err) { toast.error(err.message); }
  }
  async function setQuantity(l, v) {
    if (Number(v) === Number(l.quantity)) return;
    try { await api.patch(`${base}/${l.id}`, { quantity: v }); onChanged(); }
    catch (err) { toast.error(err.message); }
  }
  async function remove(l) {
    if (!window.confirm(`Remove ${l.product_name} from this contract?`)) return;
    try {
      const r = await api.delete(`${base}/${l.id}`);
      if (r.ended) toast("Already invoiced, so it was ended today instead of deleted.");
      onChanged();
    } catch (err) { toast.error(err.message); }
  }

  return (
    <div className="mt-2 border-t border-border pt-2 space-y-1">
      {lines.length > 0 && (
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-fg-muted">
              <th className="py-0.5 pr-2 font-medium">Product</th>
              <th className="py-0.5 pr-2 font-medium text-right">Qty</th>
              <th className="py-0.5 pr-2 font-medium text-right">Price</th>
              <th className="py-0.5 pr-2 font-medium text-right">Total</th>
              <th className="py-0.5 pr-2 font-medium text-right">Cost</th>
              <th className="py-0.5 pr-2 font-medium text-right">Margin</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => {
              const ended = l.ends_on && l.ends_on < today;
              return (
                <tr key={`${l.id}-${l.quantity}`} className={ended ? "opacity-50" : ""}>
                  <td className="py-0.5 pr-2 text-fg">
                    {l.product_name}
                    <span className="text-fg-muted"> · {l.billing === "monthly" ? "monthly" : `one-time ${l.starts_on}`}</span>
                    {l.ends_on && <span className="text-fg-muted"> · ends {l.ends_on}</span>}
                  </td>
                  <td className="py-0.5 pr-2 text-right">
                    <input
                      type="number" min="0" step="any" defaultValue={Number(l.quantity)} disabled={ended}
                      onBlur={(e) => setQuantity(l, e.target.value)}
                      className="input py-0 px-1 w-16 text-right text-xs" aria-label={`${l.product_name} quantity`}
                    />
                  </td>
                  <td className="py-0.5 pr-2 text-right tabular-nums whitespace-nowrap">
                    {money(l.unit_price_cents)}/{l.unit_label}
                    {l.custom_price && <span className="ml-1 px-1 rounded bg-brand/15 text-brand" title={`List price ${money(Math.round(Number(l.list_price) * 100))}`}>customer</span>}
                  </td>
                  <td className="py-0.5 pr-2 text-right tabular-nums">{money(l.total_cents)}</td>
                  <td className="py-0.5 pr-2 text-right tabular-nums text-fg-muted">{money(l.cost_cents)}</td>
                  <td className="py-0.5 pr-2 text-right tabular-nums text-fg-muted">{marginLabel(l.total_cents, l.cost_cents)}</td>
                  <td className="py-0.5 text-right">{!ended && <button onClick={() => remove(l)} className="text-fg-muted hover:text-red-600">remove</button>}</td>
                </tr>
              );
            })}
            {monthly.length > 0 && (
              <tr className="border-t border-border">
                <td colSpan={3} className="py-0.5 pr-2 text-right text-fg-muted">Monthly products</td>
                <td className="py-0.5 pr-2 text-right tabular-nums font-semibold">{money(mRev)}</td>
                <td className="py-0.5 pr-2 text-right tabular-nums text-fg-muted">{money(mCost)}</td>
                <td className="py-0.5 pr-2 text-right tabular-nums text-fg-muted">{marginLabel(mRev, mCost)}</td>
                <td />
              </tr>
            )}
          </tbody>
        </table>
      )}
      <form onSubmit={add} className="flex flex-wrap items-center gap-2 text-xs">
        <select value={pid} onChange={(e) => setPid(e.target.value)} className="input py-0.5 text-xs w-auto">
          <option value="">Add product…</option>
          {products.filter((p) => p.active).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <input type="number" min="0" step="any" value={qty} onChange={(e) => setQty(e.target.value)} className="input py-0.5 text-xs w-16" aria-label="Quantity" />
        <button type="submit" className="btn btn-sm btn-secondary" disabled={!pid}>Add</button>
      </form>
    </div>
  );
}
