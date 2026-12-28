// MSP billing — rate cards, bill types, contracts, ticket → customer
// resolution, pricing, approvals and the utilisation report. Postgres
// side of billingRules.js. Only surfaced when MSP mode (customer
// companies) is on; with it off nothing here is called by the UI.

const { pool } = require('../db/pool');
const { decryptRows } = require('./fields');
const { getBranding } = require('./branding');
const businessHours = require('./businessHours');
const tt = require('./timeTracking');
const br = require('./billingRules');

const bad = br.bad;
function httpError(status, message) {
  return Object.assign(new Error(message), { httpStatus: status });
}

async function isMspMode() {
  const b = await getBranding().catch(() => null);
  return b?.enable_customer_companies === true;
}

async function orgTz() {
  const b = await getBranding().catch(() => null);
  return b?.timezone || 'UTC';
}

// --- Rate cards ---------------------------------------------------------

async function listRateCards({ includeInactive = true } = {}) {
  const cards = (await pool.query(
    `SELECT * FROM rate_cards ${includeInactive ? '' : 'WHERE active'} ORDER BY is_default DESC, lower(name)`
  )).rows;
  const rates = (await pool.query(
    `SELECT r.*, wt.name AS work_type_name, u.display_name AS user_name, u.email AS user_email
       FROM rate_card_rates r
  LEFT JOIN time_work_types wt ON wt.id = r.work_type_id
  LEFT JOIN users u ON u.id = r.user_id
      ORDER BY r.rate_card_id, wt.name NULLS FIRST, u.display_name NULLS FIRST`
  )).rows;
  for (const c of cards) c.rates = rates.filter((r) => r.rate_card_id === c.id);
  return cards;
}

function cleanCard(body, partial) {
  const out = {};
  if (body.name !== undefined || !partial) {
    const name = String(body.name || '').trim();
    if (!name) bad('Name is required');
    if (name.length > 80) bad('Name is too long');
    out.name = name;
  }
  if (body.hourly_rate !== undefined || !partial) out.hourly_rate = br.money(body.hourly_rate ?? 0, 'Hourly rate');
  if (body.after_hours_multiplier !== undefined) out.after_hours_multiplier = br.multiplier(body.after_hours_multiplier, 'After-hours multiplier');
  if (body.weekend_multiplier !== undefined) out.weekend_multiplier = br.multiplier(body.weekend_multiplier, 'Weekend multiplier');
  for (const k of ['is_default', 'active']) {
    if (body[k] !== undefined) {
      if (typeof body[k] !== 'boolean') bad(`${k} must be true or false`);
      out[k] = body[k];
    }
  }
  return out;
}

async function writeCard(id, body) {
  const v = cleanCard(body || {}, id != null);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (v.is_default) await client.query('UPDATE rate_cards SET is_default = FALSE WHERE is_default');
    let row;
    if (id == null) {
      const cols = Object.keys(v);
      row = (await client.query(
        `INSERT INTO rate_cards (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
        cols.map((k) => v[k])
      )).rows[0];
      // First card becomes the default automatically.
      const n = (await client.query('SELECT COUNT(*)::int AS n FROM rate_cards WHERE is_default')).rows[0].n;
      if (!n) row = (await client.query('UPDATE rate_cards SET is_default = TRUE WHERE id = $1 RETURNING *', [row.id])).rows[0];
    } else {
      const keys = Object.keys(v);
      if (!keys.length) bad('Nothing to update');
      row = (await client.query(
        `UPDATE rate_cards SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${keys.length + 1} RETURNING *`,
        [...keys.map((k) => v[k]), id]
      )).rows[0];
      if (!row) throw httpError(404, 'Rate card not found');
    }
    await client.query('COMMIT');
    return row;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function deleteRateCard(id) {
  const used = await pool.query('SELECT 1 FROM contracts WHERE rate_card_id = $1 LIMIT 1', [id]);
  if (used.rows[0]) {
    await pool.query('UPDATE rate_cards SET active = FALSE, is_default = FALSE WHERE id = $1', [id]);
    return { retired: true };
  }
  const r = await pool.query('DELETE FROM rate_cards WHERE id = $1', [id]);
  if (!r.rowCount) throw httpError(404, 'Rate card not found');
  return { deleted: true };
}

async function setRate(cardId, body) {
  const wt = body.work_type_id == null || body.work_type_id === '' ? null : Number(body.work_type_id);
  const u = body.user_id == null || body.user_id === '' ? null : Number(body.user_id);
  if (wt == null && u == null) bad('Pick a work type, a tech, or both');
  const rate = br.money(body.hourly_rate, 'Hourly rate');
  const r = await pool.query(
    `INSERT INTO rate_card_rates (rate_card_id, work_type_id, user_id, hourly_rate)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (rate_card_id, work_type_id, user_id) DO UPDATE SET hourly_rate = EXCLUDED.hourly_rate
     RETURNING *`,
    [cardId, wt, u, rate]
  );
  return r.rows[0];
}

async function deleteRate(cardId, rateId) {
  const r = await pool.query('DELETE FROM rate_card_rates WHERE id = $1 AND rate_card_id = $2', [rateId, cardId]);
  if (!r.rowCount) throw httpError(404, 'Rate not found');
  return { deleted: true };
}

// --- Bill types -----------------------------------------------------------

async function listBillingTypes({ includeInactive = true } = {}) {
  return (await pool.query(
    `SELECT * FROM billing_types ${includeInactive ? '' : 'WHERE active'} ORDER BY sort_order, lower(name)`
  )).rows;
}

function cleanBillingType(body, partial) {
  const out = {};
  if (body.name !== undefined || !partial) {
    const name = String(body.name || '').trim();
    if (!name) bad('Name is required');
    if (name.length > 80) bad('Name is too long');
    out.name = name;
  }
  if (body.behavior !== undefined || !partial) {
    if (!br.BEHAVIORS.includes(body.behavior)) bad(`Behaviour must be one of ${br.BEHAVIORS.join(', ')}`);
    out.behavior = body.behavior;
  }
  for (const k of ['external_code', 'description']) {
    if (body[k] !== undefined) {
      const v = body[k] == null ? null : String(body[k]).trim();
      if (v && v.length > (k === 'external_code' ? 100 : 500)) bad(`${k} is too long`);
      out[k] = v || null;
    }
  }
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

async function writeBillingType(id, body) {
  const v = cleanBillingType(body || {}, id != null);
  const keys = Object.keys(v);
  if (!keys.length) bad('Nothing to update');
  if (id == null) {
    return (await pool.query(
      `INSERT INTO billing_types (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      keys.map((k) => v[k])
    )).rows[0];
  }
  const row = (await pool.query(
    `UPDATE billing_types SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${keys.length + 1} RETURNING *`,
    [...keys.map((k) => v[k]), id]
  )).rows[0];
  if (!row) throw httpError(404, 'Bill type not found');
  return row;
}

async function deleteBillingType(id) {
  const used = await pool.query('SELECT 1 FROM contracts WHERE billing_type_id = $1 LIMIT 1', [id]);
  if (used.rows[0]) {
    await pool.query('UPDATE billing_types SET active = FALSE WHERE id = $1', [id]);
    return { retired: true };
  }
  const r = await pool.query('DELETE FROM billing_types WHERE id = $1', [id]);
  if (!r.rowCount) throw httpError(404, 'Bill type not found');
  return { deleted: true };
}

// --- Contracts --------------------------------------------------------------

async function loadContracts(companyIds) {
  if (!companyIds.length) return [];
  return (await pool.query(
    `SELECT c.*,
            -- Plain YYYY-MM-DD: a DATE parsed into a JS Date can shift a
            -- day when the server isn't on UTC.
            to_char(c.starts_on, 'YYYY-MM-DD') AS starts_on,
            to_char(c.ends_on, 'YYYY-MM-DD') AS ends_on,
            bt.name AS billing_type_name, bt.behavior, bt.external_code,
            rc.name AS rate_card_name
       FROM contracts c
       JOIN billing_types bt ON bt.id = c.billing_type_id
  LEFT JOIN rate_cards rc ON rc.id = c.rate_card_id
      WHERE c.company_id = ANY($1::int[])
      ORDER BY c.starts_on DESC, c.id DESC`,
    [companyIds]
  )).rows;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function cleanContract(body, existing) {
  const out = {};
  const partial = !!existing;
  if (body.name !== undefined || !partial) {
    const name = String(body.name || '').trim();
    if (!name) bad('Name is required');
    if (name.length > 120) bad('Name is too long');
    out.name = name;
  }
  if (body.billing_type_id !== undefined || !partial) {
    const bt = (await pool.query('SELECT * FROM billing_types WHERE id = $1', [Number(body.billing_type_id)])).rows[0];
    if (!bt) bad('Pick a bill type');
    if (!bt.active && Number(body.billing_type_id) !== existing?.billing_type_id) bad('That bill type is retired');
    out.billing_type_id = bt.id;
  }
  if (body.rate_card_id !== undefined) {
    if (body.rate_card_id == null || body.rate_card_id === '') out.rate_card_id = null;
    else {
      const rc = (await pool.query('SELECT id FROM rate_cards WHERE id = $1', [Number(body.rate_card_id)])).rows[0];
      if (!rc) bad('Rate card not found');
      out.rate_card_id = rc.id;
    }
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
  const start = out.starts_on ?? (existing ? br.toDay(existing.starts_on) : null);
  const end = out.ends_on !== undefined ? out.ends_on : (existing ? br.toDay(existing.ends_on) || null : null);
  if (start && end && end < start) bad('End date is before the start date');
  if (body.block_hours !== undefined) {
    if (body.block_hours == null || body.block_hours === '') out.block_hours = null;
    else {
      const n = Number(body.block_hours);
      if (!Number.isFinite(n) || n <= 0 || n > 10000) bad('Block hours must be above 0');
      out.block_hours = Math.round(n * 100) / 100;
    }
  }
  if (body.block_period !== undefined) {
    if (!['term', 'monthly'].includes(body.block_period)) bad('Block period must be term or monthly');
    out.block_period = body.block_period;
  }
  for (const k of ['external_ref', 'notes']) {
    if (body[k] !== undefined) {
      const v = body[k] == null ? null : String(body[k]).trim();
      if (v && v.length > (k === 'notes' ? 2000 : 200)) bad(`${k} is too long`);
      out[k] = v || null;
    }
  }
  if (body.active !== undefined) {
    if (typeof body.active !== 'boolean') bad('active must be true or false');
    out.active = body.active;
  }
  if (body.fee_schedule !== undefined) {
    if (!br.FEE_SCHEDULES.includes(body.fee_schedule)) bad('Fee must be none, one-time or monthly');
    out.fee_schedule = body.fee_schedule;
  }
  if (body.fee_amount !== undefined) {
    out.fee_amount = body.fee_amount == null || body.fee_amount === '' ? null : br.money(body.fee_amount, 'Fee');
  }
  // A fee schedule needs its amount; no schedule clears it.
  const schedule = out.fee_schedule ?? existing?.fee_schedule ?? 'none';
  if (schedule === 'none') {
    if (out.fee_schedule !== undefined || out.fee_amount !== undefined) out.fee_amount = null;
  } else {
    const fee = out.fee_amount !== undefined ? out.fee_amount : existing?.fee_amount;
    if (!(Number(fee) > 0)) bad('Enter the fee amount');
  }
  if (body.ticket_time !== undefined) {
    if (!br.TICKET_TIME.includes(body.ticket_time)) bad('Ticket time must be default, pick or none');
    out.ticket_time = body.ticket_time;
  }
  // A prepaid block needs its hours, and is drawn down by ticket time.
  const btId = out.billing_type_id ?? existing?.billing_type_id;
  const bt = (await pool.query('SELECT behavior FROM billing_types WHERE id = $1', [btId])).rows[0];
  const hours = out.block_hours !== undefined ? out.block_hours : existing?.block_hours;
  if (bt?.behavior === 'prepaid_block' && !hours) bad('A prepaid block contract needs its block hours');
  const ticketTime = out.ticket_time ?? existing?.ticket_time ?? 'default';
  if (bt?.behavior === 'prepaid_block' && ticketTime === 'none') bad('A prepaid block is used up by ticket time, so it has to bill tickets');
  return out;
}

async function listContracts(companyId) {
  const rows = await loadContracts([companyId]);
  const tz = await orgTz();
  const lines = await require('./products').linesForContracts(rows);
  for (const c of rows) {
    if (c.behavior === 'prepaid_block') c.block_usage = await blockUsage(c, tz);
    c.products = lines[c.id] || [];
  }
  return rows;
}

async function createContract(companyId, body) {
  const co = (await pool.query('SELECT id, kind FROM companies WHERE id = $1', [companyId])).rows[0];
  if (!co) throw httpError(404, 'Company not found');
  if (co.kind !== 'customer') bad('Contracts belong to customer companies');
  const v = await cleanContract(body || {}, null);
  const keys = ['company_id', ...Object.keys(v)];
  const vals = [companyId, ...Object.values(v)];
  const row = (await pool.query(
    `INSERT INTO contracts (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    vals
  )).rows[0];
  return (await loadContracts([companyId])).find((c) => c.id === row.id);
}

async function updateContract(companyId, id, body) {
  const existing = (await pool.query('SELECT * FROM contracts WHERE id = $1 AND company_id = $2', [id, companyId])).rows[0];
  if (!existing) throw httpError(404, 'Contract not found');
  const v = await cleanContract(body || {}, existing);
  const keys = Object.keys(v);
  if (!keys.length) bad('Nothing to update');
  await pool.query(
    `UPDATE contracts SET ${keys.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = NOW() WHERE id = $${keys.length + 1}`,
    [...keys.map((k) => v[k]), id]
  );
  return (await loadContracts([companyId])).find((c) => c.id === id);
}

async function deleteContract(companyId, id) {
  const r = await pool.query('DELETE FROM contracts WHERE id = $1 AND company_id = $2', [id, companyId]);
  if (!r.rowCount) throw httpError(404, 'Contract not found');
  return { deleted: true };
}

// Contract fees (flat or monthly) falling on days in [from, to), as
// export rows. Only active contracts with a fee.
async function contractFeesBetween(from, to, tz, { days = false } = {}) {
  const zone = tz || await orgTz();
  const rules = require('./timeTrackingRules');
  const fromDay = days ? from : rules.localDay(new Date(from), zone);
  const untilDay = days ? to : rules.localDay(new Date(to), zone);
  const r = await pool.query(
    `SELECT c.*, to_char(c.starts_on, 'YYYY-MM-DD') AS starts_on, to_char(c.ends_on, 'YYYY-MM-DD') AS ends_on,
            bt.name AS billing_type_name, bt.behavior, bt.external_code,
            co.name AS company_name, co.name_enc AS company_name_enc
       FROM contracts c
       JOIN billing_types bt ON bt.id = c.billing_type_id
       JOIN companies co ON co.id = c.company_id
      WHERE c.active AND c.fee_schedule <> 'none' AND c.fee_amount > 0
        AND c.starts_on < $2::date AND (c.ends_on IS NULL OR c.ends_on >= $1::date)
      ORDER BY c.company_id, c.starts_on`,
    [fromDay, untilDay]
  );
  const names = r.rows.map((c) => ({ id: c.company_id, name: c.company_name, name_enc: c.company_name_enc }));
  await decryptRows('companies', names);
  const out = [];
  r.rows.forEach((c, i) => {
    for (const f of br.contractFees(c, fromDay, untilDay)) {
      out.push({ ...f, contract: c, customer_name: names[i].name });
    }
  });
  return out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

// --- Xero invoice export ------------------------------------------------------

const crypto = require('crypto');
const xero = require('./xeroExport');

// Everything not yet invoiced in [from, to) as Xero invoices: billable
// time that ended in the range (approved only, if asked) priced through
// contracts, ticket-minimum top-ups, and contract fees due in the range.
// Returns the CSV, a per-invoice summary, what each invoice covers (for
// markXeroInvoiced) and a token identifying exactly this set.
// The window for recurring charges (contract fees, products): everything
// due through the end of `recurringMonth` ('YYYY-MM'; default this month)
// that isn't invoiced yet, looking back up to 12 months so a missed run
// catches up. Recurring charges bill in advance, time in arrears, so a
// run on the 1st takes last month's time and this month's charges.
function recurringWindow(recurringMonth, tz) {
  const rules = require('./timeTrackingRules');
  const month = recurringMonth || rules.localDay(new Date(), tz).slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) bad('Recurring month must be YYYY-MM');
  const [y, m] = month.split('-').map(Number);
  const pad = (n) => String(n).padStart(2, '0');
  const untilDay = m === 12 ? `${y + 1}-01-01` : `${y}-${pad(m + 1)}-01`;
  const fromDay = `${y - 1}-${pad(m)}-01`;
  return { month, fromDay, untilDay };
}

async function xeroInvoices({ from, to, approvedOnly = false, invoiceDate, recurringMonth }) {
  const start = new Date(from);
  const end = new Date(to);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) bad('Give a valid from / to range');
  if (end - start > 366 * 86400000) bad('Range is limited to one year');
  if (invoiceDate && !DATE_RE.test(String(invoiceDate))) bad('Invoice date must be YYYY-MM-DD');
  const tz = await orgTz();
  const settings = await tt.getSettings();
  const rules = require('./timeTrackingRules');

  const r = await pool.query(
    `SELECT e.id, e.ticket_id, t.internal_ref, t.title, t.title_enc
       FROM time_entries e
       JOIN tickets t ON t.id = e.ticket_id
      WHERE e.billable AND e.invoiced_at IS NULL
        AND e.ended_at >= $1 AND e.ended_at < $2
        ${approvedOnly ? 'AND e.approved_at IS NOT NULL' : ''}
      ORDER BY e.started_at, e.id`,
    [start, end]
  );
  await decryptRows('tickets', r.rows);
  const tickets = new Map(r.rows.map((e) => [e.ticket_id, e]));
  const entryIds = new Set(r.rows.map((e) => e.id));
  const priced = tickets.size ? await priceTickets([...tickets.keys()], { tz }) : { byEntry: {}, topUps: {}, customers: {} };

  const custIds = new Set();
  const items = [];
  let unassigned = 0;
  const ticketLabel = (t, id) => (t?.internal_ref ? `${t.internal_ref}: ` : `Ticket ${id}: `);
  // Time: one line per ticket, contract and rate (after-hours time at a
  // multiplied rate gets its own line).
  const grouped = new Map();
  for (const e of r.rows) {
    const line = priced.byEntry[e.id];
    if (!line || !(line.amount_cents > 0)) continue;
    const customerId = priced.customers[e.ticket_id];
    if (!customerId) { unassigned += 1; continue; }
    custIds.add(customerId);
    const key = `${e.ticket_id}|${line.contract_id || 0}|${line.rate_cents}`;
    if (!grouped.has(key)) {
      const t = tickets.get(e.ticket_id);
      const when = line.hours_class === 'after_hours' ? ' (after hours)' : line.hours_class === 'weekend' ? ' (weekend)' : '';
      const over = line.coverage === 'overage' || line.coverage === 'block_overage' ? ' - beyond prepaid block' : '';
      grouped.set(key, {
        customer_id: customerId, kind: 'time', minutes: 0, amount_cents: 0, rate_cents: line.rate_cents,
        code: line.billing_type_code, entry_ids: [], sort_key: t.internal_ref || String(e.ticket_id),
        description: `${ticketLabel(t, e.ticket_id)}${t.title || 'support'}${when}${over}`,
      });
    }
    const g = grouped.get(key);
    g.minutes += line.billable_minutes - line.covered_minutes;
    g.amount_cents += line.amount_cents;
    g.entry_ids.push(e.id);
  }
  items.push(...grouped.values());
  // Ticket minimums anchored to an entry in this set.
  for (const [ticketId, list] of Object.entries(priced.topUps || {})) {
    const t = tickets.get(Number(ticketId));
    for (const u of list) {
      if (!entryIds.has(u.anchor_entry_id) || !(u.amount_cents > 0)) continue;
      const customerId = priced.customers[ticketId];
      if (!customerId) { unassigned += 1; continue; }
      custIds.add(customerId);
      items.push({
        customer_id: customerId, kind: 'topup', minutes: u.billable_minutes - u.covered_minutes,
        amount_cents: u.amount_cents, rate_cents: u.rate_cents, code: u.billing_type_code,
        entry_ids: [u.anchor_entry_id], sort_key: t?.internal_ref || ticketId,
        description: `${ticketLabel(t, ticketId)}ticket minimum (${settings.billing_ticket_minimum} min)`,
      });
    }
  }
  // Contract fees due in the range and not invoiced before.
  const recurring = recurringWindow(recurringMonth, tz);
  const fees = await contractFeesBetween(recurring.fromDay, recurring.untilDay, tz, { days: true });
  const done = fees.length
    ? new Set((await pool.query(
      'SELECT contract_id, period FROM contract_fee_invoices WHERE contract_id = ANY($1::int[])',
      [[...new Set(fees.map((f) => f.contract.id))]]
    )).rows.map((x) => `${x.contract_id}|${x.period}`))
    : new Set();
  for (const f of fees) {
    if (done.has(`${f.contract.id}|${f.period}`)) continue;
    custIds.add(f.contract.company_id);
    items.push({
      customer_id: f.contract.company_id, kind: 'fee', amount_cents: f.amount_cents,
      code: f.contract.external_code, sort_key: f.day,
      fee: { contract_id: f.contract.id, period: f.period },
      description: `${f.contract.name}: ${f.period === 'once' ? 'flat fee' : `monthly fee, ${f.period}`}`,
    });
  }
  // Products on contracts due in the range and not invoiced before.
  const charges = await require('./products').chargesBetween(recurring.fromDay, recurring.untilDay);
  for (const p of charges) {
    if (!(p.amount_cents > 0)) continue;
    custIds.add(p.contract.company_id);
    items.push({
      customer_id: p.contract.company_id, kind: 'product', amount_cents: p.amount_cents,
      quantity: p.quantity, unit_cents: p.unit_price_cents,
      code: p.product.code || null, sort_key: `${p.product.name}|${p.day}`,
      product: { line_id: p.line_id, period: p.period, quantity: p.quantity, unit_price: p.unit_price_cents / 100 },
      description: `${p.product.name}: ${require('./products').quantityLabel(p.quantity, p.product.unit_label)}${p.period === 'once' ? '' : `, ${p.period}`}`,
    });
  }

  let names = {};
  if (custIds.size) {
    const cr = await pool.query('SELECT id, name, name_enc FROM companies WHERE id = ANY($1::int[])', [[...custIds]]);
    await decryptRows('companies', cr.rows);
    names = Object.fromEntries(cr.rows.map((c) => [c.id, c.name]));
  }
  for (const it of items) it.customer_name = names[it.customer_id];

  const day = invoiceDate || rules.localDay(new Date(end.getTime() - 1), tz);
  const opts = {
    invoiceDate: day,
    dueDays: settings.xero_due_days,
    dateFormat: settings.xero_date_format,
    prefix: settings.xero_invoice_prefix,
    nextNumber: settings.xero_next_invoice_number,
    accountCode: settings.xero_account_code,
    taxType: settings.xero_tax_type,
    codeAs: settings.xero_code_as,
    currency: settings.billing_currency,
  };
  const built = xero.buildXeroInvoices(items, opts);
  const cover = built.invoices.map((inv) => ({
    number: inv.number,
    entry_ids: [...new Set(inv.items.flatMap((it) => it.entry_ids || []))],
    fees: inv.items.filter((it) => it.fee).map((it) => it.fee),
    products: inv.items.filter((it) => it.product).map((it) => it.product),
  }));
  const token = crypto.createHash('sha256').update(built.csv).digest('hex').slice(0, 32);
  return {
    csv: built.csv,
    token,
    invoice_date: day,
    recurring_month: recurring.month,
    next_number: built.nextNumber,
    currency: settings.billing_currency,
    unassigned_entries: unassigned,
    invoices: built.invoices.map((inv, i) => ({
      number: inv.number, customer_id: inv.customer_id, customer_name: inv.customer_name,
      lines: inv.lines, total_cents: inv.total_cents, entries: cover[i].entry_ids.length, fees: cover[i].fees.length + cover[i].products.length,
    })),
    cover,
    built,
    opts,
  };
}

// Lock one invoice's time as invoiced under `number` and record its
// fees. Runs inside the caller's transaction.
async function recordInvoiced(client, cover, number) {
  let entries = 0;
  let fees = 0;
  if (cover.entry_ids.length) {
    const u = await client.query(
      `UPDATE time_entries SET invoiced_at = NOW(), invoice_ref = $2
        WHERE id = ANY($1::int[]) AND invoiced_at IS NULL`,
      [cover.entry_ids, number]
    );
    entries = u.rowCount;
  }
  for (const f of cover.fees) {
    const ins = await client.query(
      `INSERT INTO contract_fee_invoices (contract_id, period, invoice_ref) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [f.contract_id, f.period, number]
    );
    fees += ins.rowCount;
  }
  // Product charges count with fees in the summary.
  for (const p of cover.products || []) {
    const ins = await client.query(
      `INSERT INTO contract_product_invoices (contract_product_id, period, quantity, unit_price, invoice_ref)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [p.line_id, p.period, p.quantity, p.unit_price, number]
    );
    fees += ins.rowCount;
  }
  return { entries, fees };
}

// After the CSV is imported into Xero: lock its time as invoiced (with
// the invoice number), record its fees, and advance the next invoice
// number. `token` must match the export the admin downloaded, so
// nothing that changed in between gets marked.
async function markXeroInvoiced(params, token) {
  const x = await xeroInvoices(params);
  if (!x.invoices.length) bad('Nothing to mark: no uninvoiced time or fees in that range');
  if (!token || token !== x.token) {
    throw httpError(409, 'Time or fees changed since you downloaded. Download the invoices again, re-import them, then mark.');
  }
  const client = await pool.connect();
  let entries = 0;
  let fees = 0;
  try {
    await client.query('BEGIN');
    for (const inv of x.cover) {
      const n = await recordInvoiced(client, inv, inv.number);
      entries += n.entries;
      fees += n.fees;
    }
    await client.query(
      'UPDATE time_tracking_settings SET xero_next_invoice_number = GREATEST(xero_next_invoice_number, $1) WHERE id = 1',
      [x.next_number]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { invoices: x.invoices.map((i) => i.number), entries, fees, next_number: x.next_number };
}

// Undo a mark (e.g. the Xero import failed): clear the invoiced flag on
// time and forget fees carrying these invoice numbers. The next invoice
// number is left alone.
async function unmarkXeroInvoiced(numbers) {
  const refs = [...new Set((numbers || []).map((n) => String(n).trim()).filter(Boolean))];
  if (!refs.length) bad('Give the invoice numbers to undo');
  const e = await pool.query(
    'UPDATE time_entries SET invoiced_at = NULL, invoice_ref = NULL WHERE invoice_ref = ANY($1::text[]) RETURNING id',
    [refs]
  );
  const f = await pool.query('DELETE FROM contract_fee_invoices WHERE invoice_ref = ANY($1::text[])', [refs]);
  const p = await pool.query('DELETE FROM contract_product_invoices WHERE invoice_ref = ANY($1::text[])', [refs]);
  return { entries: e.rowCount, fees: f.rowCount + p.rowCount };
}

// --- Ticket → customer -----------------------------------------------------

// A ticket bills to tickets.billing_company_id when set, else to the one
// customer company its project is linked to. A project linked to several
// customers needs the ticket-level pick.
const CUSTOMER_SQL = `
  SELECT t.id AS ticket_id, t.project_id, t.billing_company_id,
         t.billing_contract_id, t.billing_no_contract,
         COALESCE(t.billing_company_id, sp.company_id) AS customer_id
    FROM tickets t
LEFT JOIN (
      SELECT cp.project_id, MIN(cp.company_id) AS company_id
        FROM company_projects cp
        JOIN companies c ON c.id = cp.company_id AND c.kind = 'customer'
       GROUP BY cp.project_id
      HAVING COUNT(*) = 1
    ) sp ON sp.project_id = t.project_id`;

async function ticketCustomers(ticketIds) {
  if (!ticketIds.length) return new Map();
  const r = await pool.query(`${CUSTOMER_SQL} WHERE t.id = ANY($1::int[])`, [ticketIds]);
  return new Map(r.rows.map((row) => [row.ticket_id, row]));
}

async function customerCandidates(ticketId) {
  const r = await pool.query(
    `SELECT c.id, c.name, c.name_enc
       FROM tickets t
       JOIN company_projects cp ON cp.project_id = t.project_id
       JOIN companies c ON c.id = cp.company_id AND c.kind = 'customer'
      WHERE t.id = $1
      ORDER BY c.id`,
    [ticketId]
  );
  await decryptRows('companies', r.rows);
  return r.rows.map((c) => ({ id: c.id, name: c.name }));
}

async function setTicketCustomer(ticketId, companyId) {
  if (companyId != null) {
    const co = (await pool.query("SELECT id FROM companies WHERE id = $1 AND kind = 'customer'", [companyId])).rows[0];
    if (!co) bad('Customer not found');
  }
  await pool.query(
    `UPDATE tickets SET billing_company_id = $1,
            billing_contract_id = CASE WHEN billing_contract_id IN (SELECT id FROM contracts WHERE company_id = $1)
                                       THEN billing_contract_id END
      WHERE id = $2`,
    [companyId, ticketId]
  );
}

// Which contract prices a ticket's time: a contract id of the ticket's
// customer, 'none' (hourly at the default rate card, no contract) or
// null (the customer's default contract).
async function setTicketContract(ticketId, choice) {
  const cust = (await ticketCustomers([ticketId])).get(ticketId);
  if (!cust) throw httpError(404, 'Ticket not found');
  if (choice === 'none') {
    await pool.query('UPDATE tickets SET billing_contract_id = NULL, billing_no_contract = TRUE WHERE id = $1', [ticketId]);
    return;
  }
  if (choice == null || choice === '') {
    await pool.query('UPDATE tickets SET billing_contract_id = NULL, billing_no_contract = FALSE WHERE id = $1', [ticketId]);
    return;
  }
  if (!cust.customer_id) bad('Pick the customer this ticket bills to first');
  const c = (await pool.query('SELECT id, company_id, ticket_time FROM contracts WHERE id = $1', [Number(choice)])).rows[0];
  if (!c || c.company_id !== cust.customer_id) bad("That contract isn't one of this customer's");
  if (c.ticket_time === 'none') bad("That contract doesn't bill ticket time (products and fees only)");
  await pool.query('UPDATE tickets SET billing_contract_id = $1, billing_no_contract = FALSE WHERE id = $2', [c.id, ticketId]);
}

function choiceOf(cust) {
  return { contract_id: cust?.billing_contract_id || null, none: !!cust?.billing_no_contract };
}

// --- Pricing ------------------------------------------------------------------

async function loadEntries(ticketIds) {
  const r = await pool.query(
    `SELECT e.id, e.ticket_id, e.user_id, e.work_type_id, e.billable, e.started_at, e.ended_at,
            e.created_at, e.duration_minutes, e.billing_rules
       FROM time_entries e
      WHERE e.ticket_id = ANY($1::int[])
      ORDER BY e.created_at`,
    [ticketIds]
  );
  return r.rows;
}

// Block minutes a contract has used, per period, from its customer's
// time. Prices the customer's tickets since the contract started.
async function blockUsage(contract, tz) {
  const { blockUsed } = await priceCustomerSince(contract.company_id, br.toDay(contract.starts_on), tz);
  const used = blockUsed[contract.id] || {};
  const total = Math.round((Number(contract.block_hours) || 0) * 60);
  const currentKey = contract.block_period === 'monthly'
    ? require('./timeTrackingRules').localDay(new Date(), tz).slice(0, 7)
    : 'term';
  const settings = await tt.getSettings();
  const usedNow = used[currentKey] || 0;
  return {
    block_minutes: total,
    used_minutes: usedNow,
    period: currentKey,
    by_period: used,
    alert_percent: settings.billing_block_alert_percent,
    level: br.blockAlertLevel(usedNow, total, settings.billing_block_alert_percent),
  };
}

// Notify Admins/Managers when a prepaid block in force today crosses the
// alert threshold or is used up — once per contract, block period and
// level. `companyIds` narrows the sweep (e.g. to the customer whose time
// was just logged); omit to check every customer. MSP mode only.
async function checkBlockAlerts({ companyIds } = {}) {
  if (!await isMspMode()) return { sent: 0 };
  const tz = await orgTz();
  const params = [];
  let where = `bt.behavior = 'prepaid_block' AND c.active`;
  if (companyIds) {
    if (!companyIds.length) return { sent: 0 };
    params.push(companyIds);
    where += ' AND c.company_id = ANY($1::int[])';
  }
  const r = await pool.query(
    `SELECT DISTINCT c.company_id FROM contracts c JOIN billing_types bt ON bt.id = c.billing_type_id WHERE ${where}`,
    params
  );
  const { notifyManagersAndAdmins } = require('./notifications');
  let sent = 0;
  for (const { company_id: companyId } of r.rows) {
    // Every block in force today: a customer can hold several (a
    // website block beside a support block), each drawn down separately.
    const today = require('./timeTrackingRules').localDay(new Date(), tz);
    const blocks = (await loadContracts([companyId])).filter((c) => c.behavior === 'prepaid_block'
      && c.active && br.toDay(c.starts_on) <= today && (!c.ends_on || br.toDay(c.ends_on) >= today));
    for (const contract of blocks) {
      const usage = await blockUsage(contract, tz);
      if (!usage.level) continue;
      const levels = usage.level === 'exhausted' ? ['threshold', 'exhausted'] : ['threshold'];
      const co = await pool.query('SELECT name, name_enc FROM companies WHERE id = $1', [companyId]);
      await decryptRows('companies', co.rows);
      const name = co.rows[0]?.name || 'Customer';
      for (const level of levels) {
        const ins = await pool.query(
          `INSERT INTO contract_block_alerts (contract_id, period, level, used_minutes)
           VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING contract_id`,
          [contract.id, usage.period, level, usage.used_minutes]
        );
        if (!ins.rowCount) continue;
        // Crossing both at once (one big entry): send only the stronger one.
        if (level === 'threshold' && levels.length === 2) continue;
        const hours = (m) => `${Math.round((m / 60) * 100) / 100} h`;
        const when = usage.period === 'term' ? 'for the contract term' : `for ${usage.period}`;
        await notifyManagersAndAdmins(pool, {
          type: 'contract_block_alert',
          title: level === 'exhausted'
            ? `${name}: prepaid block used up ${when}`
            : `${name}: prepaid block ${Math.round((usage.used_minutes / usage.block_minutes) * 100)}% used ${when}`,
          body: `${hours(usage.used_minutes)} of ${hours(usage.block_minutes)} used on "${contract.name}".${level === 'exhausted' ? ' Further time bills as overage.' : ''}`,
          data: { company_id: companyId, contract_id: contract.id },
        });
        sent += 1;
      }
    }
  }
  return { sent };
}

const ALERT_TICK_MS = 30 * 60 * 1000;
let _alertInterval = null;
function startScheduler() {
  if (_alertInterval) return;
  const run = () => checkBlockAlerts().catch((e) => console.error('block alerts:', e.message));
  _alertInterval = setInterval(run, ALERT_TICK_MS);
  setTimeout(run, 60 * 1000);
}

// After time is logged on a ticket, check its customer's block now rather
// than waiting for the next sweep. Fire-and-forget.
function checkBlockAlertsForTicket(ticketId) {
  ticketCustomers([ticketId])
    .then((m) => {
      const id = m.get(ticketId)?.customer_id;
      return id ? checkBlockAlerts({ companyIds: [id] }) : null;
    })
    .catch((e) => console.error('block alerts (ticket):', e.message));
}

async function customerTicketIdsSince(companyId, sinceDay) {
  const r = await pool.query(
    `SELECT DISTINCT x.ticket_id FROM (${CUSTOMER_SQL}) x
       JOIN time_entries e ON e.ticket_id = x.ticket_id
      WHERE x.customer_id = $1 AND e.ended_at >= $2::date - interval '1 day'`,
    [companyId, sinceDay || '1970-01-01']
  );
  return r.rows.map((row) => row.ticket_id);
}

async function priceCustomerSince(companyId, sinceDay, tz) {
  const ids = await customerTicketIdsSince(companyId, sinceDay);
  return priceTickets(ids, { tz });
}

// Price a set of tickets together (so block draw-down is chronological
// across them). Returns per-entry lines, top-ups, per-ticket totals.
//
// A prepaid block is shared by all of a customer's tickets, so any
// customer with a block contract has its other tickets (since the
// earliest block start) priced alongside — that way the ticket view, the
// export and the report all draw the block down in the same order.
async function priceTickets(requestedIds, { tz } = {}) {
  const zone = tz || await orgTz();
  const out = { byEntry: {}, topUps: {}, byTicket: {}, blockUsed: {}, customers: {} };
  if (!requestedIds.length) return out;
  const settings = await tt.getSettings();
  let ticketIds = [...new Set(requestedIds)];
  let customers = await ticketCustomers(ticketIds);
  const companyIds = [...new Set([...customers.values()].map((c) => c.customer_id).filter(Boolean))];
  const contracts = await loadContracts(companyIds);
  const blockSince = {};
  for (const c of contracts) {
    if (c.behavior !== 'prepaid_block' || !c.active) continue;
    const d = br.toDay(c.starts_on);
    if (!blockSince[c.company_id] || d < blockSince[c.company_id]) blockSince[c.company_id] = d;
  }
  if (Object.keys(blockSince).length) {
    for (const [companyId, since] of Object.entries(blockSince)) {
      ticketIds.push(...await customerTicketIdsSince(Number(companyId), since));
    }
    ticketIds = [...new Set(ticketIds)];
    customers = await ticketCustomers(ticketIds);
  }
  const cards = await listRateCards();
  const cardById = new Map(cards.map((c) => [c.id, c]));
  const defaultCard = cards.find((c) => c.is_default && c.active) || null;
  const projects = new Map();
  for (const c of customers.values()) {
    if (!projects.has(c.project_id)) projects.set(c.project_id, await businessHours.policyFor(null, c.project_id));
  }

  const entries = await loadEntries(ticketIds);
  const units = [];
  for (const id of ticketIds) {
    const cust = customers.get(id);
    const mine = entries.filter((e) => e.ticket_id === id);
    const { units: tu } = br.billableUnits(mine, settings, { tz: zone });
    for (const u of tu) {
      const custContracts = contracts.filter((c) => c.company_id === cust?.customer_id);
      const contract = br.ticketContract(custContracts, u.at, zone, choiceOf(cust));
      const card = (contract?.rate_card_id && cardById.get(contract.rate_card_id)) || defaultCard;
      u.ticket_id = id;
      u.ctx = {
        contract,
        behavior: contract?.behavior || 'hourly',
        card,
        rates: card?.rates || [],
        bh: projects.get(cust?.project_id) || null,
      };
      units.push(u);
    }
    out.customers[id] = cust?.customer_id || null;
  }
  const priced = br.priceUnits(units, { tz: zone });
  out.blockUsed = priced.blockUsed;
  for (const u of priced.units) {
    const line = {
      ticket_id: u.ticket_id,
      minutes: u.minutes,
      billable_minutes: u.billable_minutes,
      covered_minutes: u.covered_minutes,
      rate_cents: u.rate_cents,
      base_rate_cents: u.base_rate_cents,
      rate_source: u.rate_source,
      multiplier: u.multiplier,
      hours_class: u.hours_class,
      coverage: u.coverage,
      amount_cents: u.amount_cents,
      block_period: u.block_period || null,
      contract_id: u.ctx.contract?.id || null,
      contract_name: u.ctx.contract?.name || null,
      billing_type: u.ctx.contract?.billing_type_name || null,
      billing_type_code: u.ctx.contract?.external_code || null,
      contract_ref: u.ctx.contract?.external_ref || null,
      rate_card: u.ctx.card?.name || null,
    };
    if (u.kind === 'session') out.byEntry[u.entry.id] = line;
    else (out.topUps[u.ticket_id] = out.topUps[u.ticket_id] || []).push({ ...line, anchor_entry_id: u.entry.id, key: u.key });
  }
  for (const id of ticketIds) {
    const mine = priced.units.filter((u) => u.ticket_id === id);
    out.byTicket[id] = br.totals(mine);
  }
  return out;
}

// Pricing for one ticket's time log: customer, contract in force, and a
// line per entry (priceTickets handles prepaid-block sharing).
async function ticketBilling(ticketId) {
  const tz = await orgTz();
  const settings = await tt.getSettings();
  const cust = (await ticketCustomers([ticketId])).get(ticketId);
  const companyId = cust?.customer_id || null;
  let customer = null;
  if (companyId) {
    const r = await pool.query('SELECT id, name, name_enc FROM companies WHERE id = $1', [companyId]);
    await decryptRows('companies', r.rows);
    customer = r.rows[0] ? { id: r.rows[0].id, name: r.rows[0].name, source: cust.billing_company_id ? 'ticket' : 'project' } : null;
  }
  const contracts = companyId ? await loadContracts([companyId]) : [];
  const now = new Date();
  const choice = choiceOf(cust);
  const current = br.ticketContract(contracts, now, tz, choice);
  const fallback = br.ticketContract(contracts, now, tz, {});
  const today = require('./timeTrackingRules').localDay(now, tz);
  // Contracts this ticket can bill to: in force today and taking time.
  const options = contracts
    .filter((c) => c.ticket_time !== 'none' && c.active && br.toDay(c.starts_on) <= today && (!c.ends_on || br.toDay(c.ends_on) >= today))
    .map((c) => ({
      id: c.id, name: c.name, billing_type: c.billing_type_name, behavior: c.behavior,
      rate_card: c.rate_card_name, ticket_time: c.ticket_time,
    }));
  const picked = choice.contract_id ? contracts.find((c) => c.id === choice.contract_id) : null;
  const priced = await priceTickets([ticketId], { tz });
  return {
    currency: settings.billing_currency,
    require_approval: settings.billing_require_approval,
    customer,
    candidates: await customerCandidates(ticketId),
    contract: current ? {
      id: current.id, name: current.name, billing_type: current.billing_type_name,
      behavior: current.behavior, rate_card: current.rate_card_name,
      block_usage: current.behavior === 'prepaid_block' ? await blockUsage(current, tz) : null,
    } : null,
    // 'default' | 'contract' | 'none', plus what 'default' resolves to.
    contract_choice: choice.none ? 'none' : choice.contract_id ? 'contract' : 'default',
    contract_choice_id: choice.contract_id,
    // A picked contract that has ended or been switched off: time after
    // that bills under the default instead.
    contract_choice_lapsed: !!(picked && current?.id !== picked.id) || (!!choice.contract_id && !picked),
    picked_contract_name: picked?.name || null,
    default_contract: fallback ? { id: fallback.id, name: fallback.name } : null,
    contract_options: options,
    lines: Object.fromEntries(Object.entries(priced.byEntry).filter(([, l]) => l.ticket_id === ticketId)),
    topups: priced.topUps[ticketId] || [],
    totals: priced.byTicket[ticketId] || br.totals([]),
  };
}

// --- Approval ---------------------------------------------------------------------

async function setApproval({ user, ticketId, entryIds, approve }) {
  const ids = (entryIds || []).map(Number).filter(Number.isInteger);
  const params = [ticketId];
  let where = 'ticket_id = $1';
  if (ids.length) { params.push(ids); where += ' AND id = ANY($2::int[])'; }
  const r = approve
    ? await pool.query(
      `UPDATE time_entries SET approved_at = NOW(), approved_by = $${params.length + 1}
        WHERE ${where} AND approved_at IS NULL AND invoiced_at IS NULL RETURNING id`,
      [...params, user.id]
    )
    : await pool.query(
      `UPDATE time_entries SET approved_at = NULL, approved_by = NULL
        WHERE ${where} AND invoiced_at IS NULL RETURNING id`,
      params
    );
  return { updated: r.rowCount };
}

// --- Approval queue ---------------------------------------------------------

// Billable entries awaiting approval (status 'pending') or already
// approved but not invoiced ('approved'), across all tickets, ending in
// [from, to); optional tech / customer filters. Each row carries its
// priced line so the approver sees what they're signing off.
// Ticket "done" = a terminal status or Resolved (pending close). COALESCE
// so an untagged (or unknown) status reads FALSE, not NULL, under NOT.
const DONE_SQL = `COALESCE(s.is_terminal OR s.semantic_tag = 'resolved_pending_close', FALSE)`;

// Billable, uninvoiced time waiting for (or holding) approval.
//   group = 'entry'  — entries ending in [from, to).
//   group = 'ticket' — tickets with such an entry in [from, to), with ALL
//                      their matching entries (whatever the date) so a
//                      ticket is reviewed and approved as a whole.
//   ticketState = 'done' (terminal / resolved) | 'open' | anything else = all.
async function approvalQueue({ from, to, status = 'pending', userId, companyId, ticketState, group = 'entry' }) {
  const start = new Date(from);
  const end = new Date(to);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) bad('Give a valid from / to range');
  if (end - start > 366 * 86400000) bad('Range is limited to one year');
  const params = [];
  const where = ['e.billable', 'e.invoiced_at IS NULL'];
  where.push(status === 'approved' ? 'e.approved_at IS NOT NULL' : 'e.approved_at IS NULL');
  if (userId) { params.push(Number(userId)); where.push(`e.user_id = $${params.length}`); }
  if (companyId) { params.push(Number(companyId)); where.push(`x.customer_id = $${params.length}`); }
  if (ticketState === 'done') where.push(DONE_SQL);
  else if (ticketState === 'open') where.push(`NOT ${DONE_SQL}`);
  params.push(start, end);
  const inRange = `e.ended_at >= $${params.length - 1} AND e.ended_at < $${params.length}`;
  const scope = group === 'ticket'
    ? `e.ticket_id IN (
         SELECT e.ticket_id FROM time_entries e
           JOIN tickets t ON t.id = e.ticket_id
           JOIN (${CUSTOMER_SQL}) x ON x.ticket_id = e.ticket_id
      LEFT JOIN statuses s ON s.kind = 'internal' AND s.name = t.internal_status
          WHERE ${where.join(' AND ')} AND ${inRange})`
    : inRange;
  const r = await pool.query(
    `SELECT e.id, e.ticket_id, e.user_id, e.started_at, e.ended_at, e.duration_minutes, e.note, e.note_enc,
            e.approved_at, wt.name AS work_type_name, u.display_name AS user_name, u.email AS user_email,
            t.internal_ref, t.title, t.title_enc, t.internal_status, ${DONE_SQL} AS ticket_done,
            x.customer_id
       FROM time_entries e
       JOIN tickets t ON t.id = e.ticket_id
       JOIN (${CUSTOMER_SQL}) x ON x.ticket_id = e.ticket_id
  LEFT JOIN statuses s ON s.kind = 'internal' AND s.name = t.internal_status
  LEFT JOIN users u ON u.id = e.user_id
  LEFT JOIN time_work_types wt ON wt.id = e.work_type_id
      WHERE ${where.join(' AND ')} AND ${scope}
      ORDER BY ${group === 'ticket' ? 'e.ticket_id, ' : ''}e.started_at
      LIMIT 500`,
    params
  );
  await decryptRows('time_entries', r.rows);
  await decryptRows('tickets', r.rows);
  const priced = r.rows.length ? await priceTickets([...new Set(r.rows.map((e) => e.ticket_id))]) : { byEntry: {}, topUps: {} };
  const custIds = [...new Set(r.rows.map((e) => e.customer_id).filter(Boolean))];
  let names = {};
  if (custIds.length) {
    const cr = await pool.query('SELECT id, name, name_enc FROM companies WHERE id = ANY($1::int[])', [custIds]);
    await decryptRows('companies', cr.rows);
    names = Object.fromEntries(cr.rows.map((c) => [c.id, c.name]));
  }
  const settings = await tt.getSettings();
  const entries = r.rows.map((e) => {
    delete e.note_enc;
    delete e.title_enc;
    return { ...e, customer_name: names[e.customer_id] || null, line: priced.byEntry[e.id] || null };
  });
  const out = { currency: settings.billing_currency, truncated: r.rows.length === 500, entries };
  if (group === 'ticket') {
    const tickets = new Map();
    for (const e of entries) {
      if (!tickets.has(e.ticket_id)) {
        tickets.set(e.ticket_id, {
          ticket_id: e.ticket_id, internal_ref: e.internal_ref, title: e.title,
          internal_status: e.internal_status, ticket_done: e.ticket_done,
          customer_id: e.customer_id, customer_name: e.customer_name,
          entries: 0, minutes: 0, billable_minutes: 0, amount_cents: 0, techs: [],
          topup_minutes: 0, topup_cents: 0,
        });
      }
      const t = tickets.get(e.ticket_id);
      t.entries += 1;
      t.minutes += e.duration_minutes;
      t.billable_minutes += e.line?.billable_minutes ?? e.duration_minutes;
      t.amount_cents += e.line?.amount_cents || 0;
      const who = e.user_name || e.user_email || 'Unknown';
      if (!t.techs.includes(who)) t.techs.push(who);
    }
    // Ticket-minimum top-ups ride with the ticket (anchored to an entry in
    // this set).
    const ids = new Set(entries.map((e) => e.id));
    for (const t of tickets.values()) {
      for (const u of priced.topUps[t.ticket_id] || []) {
        if (!ids.has(u.anchor_entry_id)) continue;
        t.topup_minutes += u.billable_minutes;
        t.topup_cents += u.amount_cents;
      }
      t.billable_minutes += t.topup_minutes;
      t.amount_cents += t.topup_cents;
    }
    out.tickets = [...tickets.values()];
  }
  return out;
}

// Approve / un-approve any set of entries (across tickets).
async function bulkApproval({ user, entryIds, approve }) {
  const ids = (entryIds || []).map(Number).filter(Number.isInteger);
  if (!ids.length) bad('Pick at least one entry');
  if (ids.length > 500) bad('At most 500 entries at a time');
  const r = approve
    ? await pool.query(
      `UPDATE time_entries SET approved_at = NOW(), approved_by = $2
        WHERE id = ANY($1::int[]) AND billable AND approved_at IS NULL AND invoiced_at IS NULL RETURNING id`,
      [ids, user.id]
    )
    : await pool.query(
      `UPDATE time_entries SET approved_at = NULL, approved_by = NULL
        WHERE id = ANY($1::int[]) AND approved_at IS NOT NULL AND invoiced_at IS NULL RETURNING id`,
      [ids]
    );
  return { updated: r.rowCount };
}

// --- Utilisation report -------------------------------------------------------------

// Per tech over [from, to): logged, billable-flagged, non-billable,
// utilisation (billable ÷ logged), and — in MSP mode — billed amount.
async function utilisation({ from, to }) {
  const start = new Date(from);
  const end = new Date(to);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) bad('Give a valid from / to range');
  if (end - start > 366 * 86400000) bad('Range is limited to one year');
  const r = await pool.query(
    `SELECT e.id, e.ticket_id, e.user_id, e.billable, e.duration_minutes,
            u.display_name AS user_name, u.email AS user_email
       FROM time_entries e
  LEFT JOIN users u ON u.id = e.user_id
      WHERE e.ended_at >= $1 AND e.ended_at < $2`,
    [start, end]
  );
  const msp = await isMspMode();
  let byEntry = {};
  if (msp && r.rows.length) {
    const priced = await priceTickets([...new Set(r.rows.map((e) => e.ticket_id))]);
    byEntry = priced.byEntry;
  }
  const techs = new Map();
  for (const e of r.rows) {
    const key = e.user_id || 0;
    if (!techs.has(key)) {
      techs.set(key, {
        user_id: e.user_id, name: e.user_name || e.user_email || 'Unknown',
        entries: 0, logged_minutes: 0, billable_minutes: 0, non_billable_minutes: 0, amount_cents: 0,
      });
    }
    const t = techs.get(key);
    t.entries += 1;
    t.logged_minutes += e.duration_minutes;
    if (e.billable) t.billable_minutes += e.duration_minutes;
    else t.non_billable_minutes += e.duration_minutes;
    t.amount_cents += byEntry[e.id]?.amount_cents || 0;
  }
  const rows = [...techs.values()]
    .map((t) => ({ ...t, utilisation: t.logged_minutes ? Math.round((t.billable_minutes / t.logged_minutes) * 1000) / 10 : 0 }))
    .sort((a, b) => b.logged_minutes - a.logged_minutes);
  const settings = await tt.getSettings();
  return { msp, currency: settings.billing_currency, rows };
}

module.exports = {
  isMspMode,
  listRateCards,
  createRateCard: (body) => writeCard(null, body),
  updateRateCard: (id, body) => writeCard(id, body),
  deleteRateCard,
  setRate,
  deleteRate,
  listBillingTypes,
  createBillingType: (body) => writeBillingType(null, body),
  updateBillingType: (id, body) => writeBillingType(id, body),
  deleteBillingType,
  listContracts,
  contractFeesBetween,
  setTicketContract,
  xeroInvoices,
  markXeroInvoiced,
  unmarkXeroInvoiced,
  recordInvoiced,
  createContract,
  updateContract,
  deleteContract,
  ticketBilling,
  setTicketCustomer,
  priceTickets,
  setApproval,
  approvalQueue,
  bulkApproval,
  utilisation,
  checkBlockAlerts,
  checkBlockAlertsForTicket,
  startScheduler,
};
