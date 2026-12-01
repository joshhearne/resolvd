// Pure builder for the Xero sales-invoice import CSV. No DB access;
// services/billing.js gathers the priced time and contract fees.
//
// One invoice per customer per export, numbered prefix + next number in
// customer-name order. Lines that bill $0 (covered time, time fully
// inside a prepaid block) are left off. Each line becomes one CSV row;
// rows sharing an InvoiceNumber form one invoice in Xero.

const { csvCell } = require('./timeTrackingRules');

// Column order of Xero's sales invoice import template.
const XERO_HEADERS = [
  '*ContactName', 'EmailAddress', 'POAddressLine1', 'POAddressLine2', 'POAddressLine3', 'POAddressLine4',
  'POCity', 'PORegion', 'POPostalCode', 'POCountry', '*InvoiceNumber', 'Reference', '*InvoiceDate', '*DueDate',
  'InventoryItemCode', '*Description', '*Quantity', '*UnitAmount', 'Discount', '*AccountCode', '*TaxType',
  'TrackingName1', 'TrackingOption1', 'TrackingName2', 'TrackingOption2', 'Currency', 'BrandingTheme',
];

function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function formatDate(day, fmt) {
  const [y, m, d] = day.split('-');
  return fmt === 'DD/MM/YYYY' ? `${d}/${m}/${y}` : `${m}/${d}/${y}`;
}

function fmtHours(minutes) {
  return `${Math.round((minutes / 60) * 100) / 100} h`;
}

// Quantity + unit price for a line. Time bills as hours × rate when that
// reproduces the priced amount to the cent; otherwise (odd minutes,
// multipliers) as 1 × amount so the invoice total always matches Resolvd.
function qtyAndUnit(item) {
  if (item.kind === 'product' && item.quantity > 0) {
    const qty = Math.round(item.quantity * 10000) / 10000;
    if (Math.round(qty * item.unit_cents) === item.amount_cents) return { quantity: qty, unit_cents: item.unit_cents, exact: true };
  }
  if (item.kind !== 'fee' && item.kind !== 'product' && item.minutes > 0 && item.rate_cents > 0) {
    const qty = Math.round((item.minutes / 60) * 10000) / 10000;
    if (Math.round(qty * item.rate_cents) === item.amount_cents) {
      return { quantity: qty, unit_cents: item.rate_cents, exact: true };
    }
  }
  return { quantity: 1, unit_cents: item.amount_cents, exact: false };
}

// items: [{ customer_id, customer_name, kind: 'time'|'topup'|'fee'|'product',
//           description, minutes?, rate_cents?, quantity?, unit_cents?
//           (products), amount_cents, code?,
//           sort_key? }]
// opts:  { invoiceDate (YYYY-MM-DD), dueDays, dateFormat, prefix,
//          nextNumber, accountCode, taxType, codeAs, currency, reference }
function buildXeroInvoices(items, opts) {
  const byCustomer = new Map();
  for (const it of items) {
    if (!it.customer_id || !(it.amount_cents > 0)) continue;
    if (!byCustomer.has(it.customer_id)) byCustomer.set(it.customer_id, { name: it.customer_name || `Customer ${it.customer_id}`, items: [] });
    byCustomer.get(it.customer_id).items.push(it);
  }
  const customers = [...byCustomer.entries()]
    .sort(([ai, a], [bi, b]) => a.name.localeCompare(b.name) || ai - bi);

  const invoiceDate = formatDate(opts.invoiceDate, opts.dateFormat);
  const dueDate = formatDate(addDays(opts.invoiceDate, Number(opts.dueDays) || 0), opts.dateFormat);
  const kindOrder = { fee: 0, product: 1, time: 2, topup: 3 };
  let n = Number(opts.nextNumber) || 1;
  const invoices = [];
  const rows = [XERO_HEADERS.map(csvCell).join(',')];

  for (const [customerId, cust] of customers) {
    const number = `${opts.prefix || ''}${n}`;
    n += 1;
    const lines = [...cust.items].sort((a, b) =>
      kindOrder[a.kind] - kindOrder[b.kind] || String(a.sort_key || '').localeCompare(String(b.sort_key || '')));
    let total = 0;
    for (const it of lines) {
      const { quantity, unit_cents: unit, exact } = qtyAndUnit(it);
      total += it.amount_cents;
      const desc = !exact && it.minutes > 0 ? `${it.description} (${fmtHours(it.minutes)})` : it.description;
      const code = it.code || '';
      const cells = {
        '*ContactName': cust.name,
        '*InvoiceNumber': number,
        Reference: opts.reference || '',
        '*InvoiceDate': invoiceDate,
        '*DueDate': dueDate,
        InventoryItemCode: opts.codeAs === 'item' ? code : '',
        '*Description': desc,
        '*AccountCode': (opts.codeAs === 'account' && code) || opts.accountCode || '',
        '*TaxType': opts.taxType || '',
        Currency: opts.currency || '',
      };
      rows.push(XERO_HEADERS.map((h) => {
        if (h === '*Quantity') return String(quantity);
        if (h === '*UnitAmount') return (unit / 100).toFixed(2);
        return cells[h] ? csvCell(cells[h]) : '';
      }).join(','));
    }
    invoices.push({ number, customer_id: customerId, customer_name: cust.name, lines: lines.length, total_cents: total, items: lines });
  }
  return { csv: `${rows.join('\r\n')}\r\n`, invoices, nextNumber: n };
}

// The same invoices as Xero API payloads (POST /api.xro/2.0/Invoices).
// `built` is buildXeroInvoices' result. Xero numbers the invoices itself
// unless `keepNumbers`. `contactIds` maps customer id → Xero ContactID
// (else Xero matches the contact by name, creating it if new);
// `taxType` is the Xero TaxType code (not its display name).
function toApiInvoices(built, opts, { contactIds = {}, taxType = '', keepNumbers = false } = {}) {
  const due = addDays(opts.invoiceDate, Number(opts.dueDays) || 0);
  return built.invoices.map((inv) => {
    const contact = contactIds[inv.customer_id] ? { ContactID: contactIds[inv.customer_id] } : { Name: inv.customer_name };
    const payload = {
      Type: 'ACCREC',
      Contact: contact,
      Date: opts.invoiceDate,
      DueDate: due,
      LineAmountTypes: 'Exclusive',
      Status: opts.status || 'DRAFT',
      LineItems: inv.items.map((it) => {
        const { quantity, unit_cents: unit, exact } = qtyAndUnit(it);
        const line = {
          Description: !exact && it.minutes > 0 ? `${it.description} (${fmtHours(it.minutes)})` : it.description,
          Quantity: quantity,
          UnitAmount: unit / 100,
          AccountCode: (opts.codeAs === 'account' && it.code) || opts.accountCode || undefined,
        };
        if (opts.codeAs === 'item' && it.code) line.ItemCode = it.code;
        if (taxType) line.TaxType = taxType;
        return line;
      }),
    };
    if (opts.currency) payload.CurrencyCode = opts.currency;
    if (opts.reference) payload.Reference = opts.reference;
    if (keepNumbers) payload.InvoiceNumber = inv.number;
    return payload;
  });
}

module.exports = { XERO_HEADERS, buildXeroInvoices, toApiInvoices, formatDate, addDays, qtyAndUnit };
