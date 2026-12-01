// Products resold on contracts (RMM, MDR, email security…): the catalog
// with cost and list price, per-customer price overrides, and product
// lines (product × quantity) on contracts. Charges come out through
// chargesBetween() for the time export, the Xero CSV and the Xero push.
// Pure scheduling lives in billingRules (productChargeDays/productPrice).

const { pool } = require('../db/pool');
const { decryptRows } = require('./fields');
const br = require('./billingRules');

const bad = br.bad;
const httpError = (status, message) => Object.assign(new Error(message), { httpStatus: status });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BILLING = ['monthly', 'one_time'];

// Today in the organisation's timezone (not the server's UTC date, which
// is already tomorrow on a US evening).
async function orgToday() {
  const b = await require('./branding').getBranding().catch(() => null);
  return br.toDay(require('./timeTrackingRules').localDay(new Date(), b?.timezone || 'UTC'));
}

// --- Catalog ---------------------------------------------------------------

async function listProducts() {
  return (await pool.query('SELECT * FROM products ORDER BY sort_order, lower(name)')).rows;
}

function cleanProduct(body, partial) {
  const out = {};
  if (body.name !== undefined || !partial) {
    const name = String(body.name || '').trim();
    if (!name) bad('Name is required');
    if (name.length > 120) bad('Name is too long');
    out.name = name;
  }
  for (const [k, max] of [['code', 100], ['description', 500]]) {
    if (body[k] !== undefined) {
      const v = body[k] == null ? '' : String(body[k]).trim();
      if (v.length > max) bad(`${k} is too long`);
      out[k] = v || null;
    }
  }
  if (body.unit_label !== undefined || !partial) {
    const v = String(body.unit_label || 'each').trim().toLowerCase();
    if (!v || v.length > 30) bad('Unit must be 1–30 characters, e.g. seat, device, user');
    out.unit_label = v;
  }
  if (body.billing !== undefined || !partial) {
    const v = body.billing || 'monthly';
    if (!BILLING.includes(v)) bad('Billing must be monthly or one_time');
    out.billing = v;
  }
  if (body.unit_cost !== undefined || !partial) out.unit_cost = br.money(body.unit_cost ?? 0, 'Cost');
  if (body.unit_price !== undefined || !partial) out.unit_price = br.money(body.unit_price ?? 0, 'Price');
  if (body.active !== undefined) {
    if (typeof body.active !== 'boolean') bad('active must be true or false');
    out.active = body.active;
  }
  if (body.sort_order !== undefined) {
    const n = Number(body.sort_order);
    if (!Number.isInteger(n)) bad('sort_order must be a whole number');
    out.sort_order = n;
  }
  return out;
}

async function writeProduct(id, body) {
  const v = cleanProduct(body || {}, id != null);
  const keys = Object.keys(v);
  if (!keys.length) bad('Nothing to update');
  if (id == null) {
    return (await pool.query(
      `INSERT INTO products (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      keys.map((k) => v[k])
    )).rows[0];
  }
  const row = (await pool.query(
    `UPDATE products SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${keys.length + 1} RETURNING *`,
    [...keys.map((k) => v[k]), id]
  )).rows[0];
  if (!row) throw httpError(404, 'Product not found');
  return row;
}

// Delete, or retire if a contract has ever used it (keeps history).
async function deleteProduct(id) {
  const used = await pool.query('SELECT 1 FROM contract_products WHERE product_id = $1 LIMIT 1', [id]);
  if (used.rows[0]) {
    await pool.query('UPDATE products SET active = FALSE WHERE id = $1', [id]);
    return { retired: true };
  }
  const r = await pool.query('DELETE FROM products WHERE id = $1', [id]);
  if (!r.rowCount) throw httpError(404, 'Product not found');
  return { deleted: true };
}

// --- Customer prices -----------------------------------------------------------

async function customerPrices(companyId) {
  return (await pool.query(
    `SELECT cp.*, p.name AS product_name, p.unit_label, p.unit_price AS list_price, p.unit_cost, p.billing
       FROM customer_product_prices cp JOIN products p ON p.id = cp.product_id
      WHERE cp.company_id = $1 ORDER BY lower(p.name)`,
    [companyId]
  )).rows;
}

async function setCustomerPrice(companyId, productId, body) {
  const co = (await pool.query("SELECT id FROM companies WHERE id = $1 AND kind = 'customer'", [companyId])).rows[0];
  if (!co) throw httpError(404, 'Customer not found');
  const p = (await pool.query('SELECT id FROM products WHERE id = $1', [productId])).rows[0];
  if (!p) bad('Product not found');
  const price = br.money(body.unit_price, 'Price');
  const note = body.note == null ? null : String(body.note).trim().slice(0, 200) || null;
  await pool.query(
    `INSERT INTO customer_product_prices (company_id, product_id, unit_price, note) VALUES ($1, $2, $3, $4)
     ON CONFLICT (company_id, product_id) DO UPDATE SET unit_price = EXCLUDED.unit_price, note = EXCLUDED.note, updated_at = NOW()`,
    [companyId, productId, price, note]
  );
  return customerPrices(companyId);
}

async function deleteCustomerPrice(companyId, productId) {
  await pool.query('DELETE FROM customer_product_prices WHERE company_id = $1 AND product_id = $2', [companyId, productId]);
  return customerPrices(companyId);
}

// { companyId: { productId: unit_price } }
async function overridesFor(companyIds) {
  if (!companyIds.length) return {};
  const r = await pool.query('SELECT * FROM customer_product_prices WHERE company_id = ANY($1::int[])', [companyIds]);
  const out = {};
  for (const row of r.rows) (out[row.company_id] = out[row.company_id] || {})[row.product_id] = row.unit_price;
  return out;
}

// --- Contract lines --------------------------------------------------------------

// Lines for contracts, with the effective (customer) price, cost and margin.
async function linesForContracts(contracts) {
  const ids = contracts.map((c) => c.id);
  if (!ids.length) return {};
  const r = await pool.query(
    `SELECT l.*, to_char(l.starts_on, 'YYYY-MM-DD') AS starts_on, to_char(l.ends_on, 'YYYY-MM-DD') AS ends_on,
            p.name AS product_name, p.code, p.unit_label, p.billing, p.unit_cost, p.unit_price AS list_price, p.active AS product_active
       FROM contract_products l JOIN products p ON p.id = l.product_id
      WHERE l.contract_id = ANY($1::int[])
      ORDER BY l.contract_id, p.sort_order, lower(p.name), l.id`,
    [ids]
  );
  const companyOf = Object.fromEntries(contracts.map((c) => [c.id, c.company_id]));
  const overrides = await overridesFor([...new Set(contracts.map((c) => c.company_id))]);
  const out = {};
  for (const l of r.rows) {
    const price = br.productPrice({ id: l.product_id, unit_price: l.list_price }, overrides[companyOf[l.contract_id]]);
    const qty = Number(l.quantity);
    const line = {
      ...l,
      unit_price_cents: price.cents,
      custom_price: price.custom,
      unit_cost_cents: br.toCents(l.unit_cost),
      total_cents: Math.round(qty * price.cents),
      cost_cents: Math.round(qty * br.toCents(l.unit_cost)),
    };
    line.margin_cents = line.total_cents - line.cost_cents;
    (out[l.contract_id] = out[l.contract_id] || []).push(line);
  }
  return out;
}

function cleanLine(body, partial) {
  const out = {};
  if (body.product_id !== undefined || !partial) {
    const n = Number(body.product_id);
    if (!Number.isInteger(n) || n <= 0) bad('Pick a product');
    out.product_id = n;
  }
  if (body.quantity !== undefined || !partial) {
    const q = Number(body.quantity ?? 1);
    if (!Number.isFinite(q) || q <= 0 || q > 1000000) bad('Quantity must be above 0');
    out.quantity = Math.round(q * 100) / 100;
  }
  for (const k of ['starts_on', 'ends_on']) {
    if (body[k] !== undefined) {
      if (body[k] == null || body[k] === '') {
        if (k === 'starts_on') bad('Start date is required');
        out[k] = null;
      } else {
        if (!DATE_RE.test(String(body[k]))) bad(`${k} must be YYYY-MM-DD`);
        out[k] = String(body[k]);
      }
    }
  }
  return out;
}

async function contractFor(companyId, contractId) {
  const c = (await pool.query(
    `SELECT id, company_id, to_char(starts_on, 'YYYY-MM-DD') AS starts_on FROM contracts WHERE id = $1 AND company_id = $2`,
    [contractId, companyId]
  )).rows[0];
  if (!c) throw httpError(404, 'Contract not found');
  return c;
}

async function addLine(companyId, contractId, body) {
  const c = await contractFor(companyId, contractId);
  const v = cleanLine(body || {}, false);
  const p = (await pool.query('SELECT active FROM products WHERE id = $1', [v.product_id])).rows[0];
  if (!p) bad('Product not found');
  if (!p.active) bad('That product is retired');
  // Default start: today, or the contract's start if that's later. A line
  // added in the contract's first month starts with the contract, so the
  // first month bills even if it's added after the monthly day.
  if (!v.starts_on) {
    const today = await orgToday();
    v.starts_on = c.starts_on >= today || c.starts_on.slice(0, 7) === today.slice(0, 7) ? c.starts_on : today;
  }
  if (v.ends_on && v.ends_on < v.starts_on) bad('End date is before the start date');
  const keys = ['contract_id', ...Object.keys(v)];
  await pool.query(
    `INSERT INTO contract_products (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
    [contractId, ...Object.values(v)]
  );
  return { ok: true };
}

async function updateLine(companyId, contractId, lineId, body) {
  await contractFor(companyId, contractId);
  const existing = (await pool.query(
    `SELECT to_char(starts_on, 'YYYY-MM-DD') AS starts_on, to_char(ends_on, 'YYYY-MM-DD') AS ends_on
       FROM contract_products WHERE id = $1 AND contract_id = $2`, [lineId, contractId]
  )).rows[0];
  if (!existing) throw httpError(404, 'Line not found');
  const v = cleanLine(body || {}, true);
  delete v.product_id; // change the product by removing and adding a line
  const keys = Object.keys(v);
  if (!keys.length) bad('Nothing to update');
  const start = v.starts_on ?? existing.starts_on;
  const end = v.ends_on !== undefined ? v.ends_on : existing.ends_on;
  if (end && end < start) bad('End date is before the start date');
  await pool.query(
    `UPDATE contract_products SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${keys.length + 1}`,
    [...keys.map((k) => v[k]), lineId]
  );
  return { ok: true };
}

// A line that has been invoiced is ended (today) rather than deleted, so
// its invoice record stays; otherwise it's removed.
async function removeLine(companyId, contractId, lineId) {
  await contractFor(companyId, contractId);
  const billed = await pool.query('SELECT 1 FROM contract_product_invoices WHERE contract_product_id = $1 LIMIT 1', [lineId]);
  if (billed.rows[0]) {
    const r = await pool.query(
      `UPDATE contract_products SET ends_on = GREATEST(starts_on, $3::date) WHERE id = $1 AND contract_id = $2`,
      [lineId, contractId, await orgToday()]
    );
    if (!r.rowCount) throw httpError(404, 'Line not found');
    return { ended: true };
  }
  const r = await pool.query('DELETE FROM contract_products WHERE id = $1 AND contract_id = $2', [lineId, contractId]);
  if (!r.rowCount) throw httpError(404, 'Line not found');
  return { deleted: true };
}

// --- Charges ---------------------------------------------------------------------

// Product charges due on days in [fromDay, untilDay) on active contracts,
// not yet invoiced (unless includeInvoiced). Each:
//   { day, period, line_id, contract, product, quantity, unit_price_cents,
//     amount_cents, unit_cost_cents, customer_name }
async function chargesBetween(fromDay, untilDay, { includeInvoiced = false } = {}) {
  const r = await pool.query(
    `SELECT l.id AS line_id, l.quantity, to_char(l.starts_on, 'YYYY-MM-DD') AS line_starts_on,
            to_char(l.ends_on, 'YYYY-MM-DD') AS line_ends_on,
            p.id AS product_id, p.name AS product_name, p.code AS product_code, p.unit_label, p.billing,
            p.unit_price AS list_price, p.unit_cost,
            c.id, c.company_id, c.name, c.active, c.external_ref,
            to_char(c.starts_on, 'YYYY-MM-DD') AS starts_on, to_char(c.ends_on, 'YYYY-MM-DD') AS ends_on,
            bt.name AS billing_type_name, bt.external_code,
            co.name AS company_name, co.name_enc AS company_name_enc
       FROM contract_products l
       JOIN products p ON p.id = l.product_id
       JOIN contracts c ON c.id = l.contract_id
       JOIN billing_types bt ON bt.id = c.billing_type_id
       JOIN companies co ON co.id = c.company_id
      WHERE c.active AND c.starts_on < $2::date AND (c.ends_on IS NULL OR c.ends_on >= $1::date)
        AND l.starts_on < $2::date AND (l.ends_on IS NULL OR l.ends_on >= $1::date)
      ORDER BY c.company_id, l.id`,
    [fromDay, untilDay]
  );
  if (!r.rows.length) return [];
  const names = r.rows.map((x) => ({ name: x.company_name, name_enc: x.company_name_enc }));
  await decryptRows('companies', names);
  const overrides = await overridesFor([...new Set(r.rows.map((x) => x.company_id))]);
  // Already invoiced: skipped for invoicing; for reports, shown at the
  // quantity and price actually billed.
  const done = new Map((await pool.query(
    'SELECT * FROM contract_product_invoices WHERE contract_product_id = ANY($1::int[])',
    [r.rows.map((x) => x.line_id)]
  )).rows.map((x) => [`${x.contract_product_id}|${x.period}`, x]));
  const out = [];
  r.rows.forEach((x, i) => {
    const contract = {
      id: x.id, company_id: x.company_id, name: x.name, active: x.active, external_ref: x.external_ref,
      starts_on: x.starts_on, ends_on: x.ends_on, billing_type_name: x.billing_type_name, external_code: x.external_code,
    };
    const line = { billing: x.billing, starts_on: x.line_starts_on, ends_on: x.line_ends_on };
    const price = br.productPrice({ id: x.product_id, unit_price: x.list_price }, overrides[x.company_id]);
    const qty = Number(x.quantity);
    for (const d of br.productChargeDays(contract, line, fromDay, untilDay)) {
      const billed = done.get(`${x.line_id}|${d.period}`);
      if (billed && !includeInvoiced) continue;
      const q = billed ? Number(billed.quantity) : qty;
      const unit = billed ? br.toCents(billed.unit_price) : price.cents;
      out.push({
        ...d,
        line_id: x.line_id,
        contract,
        product: { id: x.product_id, name: x.product_name, code: x.product_code, unit_label: x.unit_label, billing: x.billing },
        quantity: q,
        unit_price_cents: unit,
        custom_price: billed ? unit !== br.toCents(x.list_price) : price.custom,
        unit_cost_cents: br.toCents(x.unit_cost),
        amount_cents: Math.round(q * unit),
        invoice_ref: billed?.invoice_ref || null,
        customer_name: names[i].name,
      });
    }
  });
  return out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.line_id - b.line_id));
}

// "25 seats", "1 device", "2.5 hours".
function quantityLabel(qty, unit) {
  const n = Number(qty);
  const shown = Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, '');
  return `${shown} ${n === 1 || /s$/.test(unit) || unit === 'each' ? unit : `${unit}s`}`;
}

module.exports = {
  quantityLabel,
  listProducts,
  createProduct: (body) => writeProduct(null, body),
  updateProduct: (id, body) => writeProduct(id, body),
  deleteProduct,
  customerPrices,
  setCustomerPrice,
  deleteCustomerPrice,
  linesForContracts,
  addLine,
  updateLine,
  removeLine,
  chargesBetween,
};
