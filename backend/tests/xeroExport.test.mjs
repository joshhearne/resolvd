import { describe, it, expect } from 'vitest';
import xe from '../services/xeroExport.js';
import { parse as parseCsv } from 'csv-parse/sync';

const { buildXeroInvoices, XERO_HEADERS, qtyAndUnit, formatDate } = xe;

const opts = {
  invoiceDate: '2027-01-31', dueDays: 30, dateFormat: 'MM/DD/YYYY', prefix: 'INV-', nextNumber: 1001,
  accountCode: '200', taxType: 'Tax Exempt', codeAs: 'item', currency: 'USD',
};

function parse(csv) {
  return parseCsv(csv, { columns: true, skip_empty_lines: true });
}

describe('buildXeroInvoices', () => {
  const items = [
    { customer_id: 2, customer_name: 'Zeta Co', kind: 'time', description: 'T-9: Printer', minutes: 90, rate_cents: 7500, amount_cents: 11250, code: 'HOURLY' },
    { customer_id: 1, customer_name: 'Acme Bakery', kind: 'time', description: 'T-1: Email', minutes: 30, rate_cents: 7500, amount_cents: 3750, code: 'MANAGED' },
    { customer_id: 1, customer_name: 'Acme Bakery', kind: 'fee', description: 'Website care: monthly fee, 2027-01', amount_cents: 15000, code: 'MANAGED' },
    { customer_id: 1, customer_name: 'Acme Bakery', kind: 'time', description: 'T-2: covered', minutes: 60, rate_cents: 7500, amount_cents: 0 },
    { customer_id: null, customer_name: null, kind: 'time', description: 'orphan', minutes: 60, rate_cents: 7500, amount_cents: 7500 },
  ];

  it('makes one numbered invoice per customer, by name, and skips $0 and unassigned lines', () => {
    const out = buildXeroInvoices(items, opts);
    expect(out.invoices.map((i) => [i.number, i.customer_name, i.lines, i.total_cents])).toEqual([
      ['INV-1001', 'Acme Bakery', 2, 18750],
      ['INV-1002', 'Zeta Co', 1, 11250],
    ]);
    expect(out.nextNumber).toBe(1003);
  });

  it('writes Xero template columns with fees first, dates in the org format', () => {
    const out = buildXeroInvoices(items, opts);
    expect(out.csv.split('\r\n')[0].split(',').length).toBe(XERO_HEADERS.length);
    const rows = parse(out.csv);
    expect(rows[0]).toMatchObject({
      '*ContactName': 'Acme Bakery', '*InvoiceNumber': 'INV-1001', '*InvoiceDate': '01/31/2027', '*DueDate': '03/02/2027',
      InventoryItemCode: 'MANAGED', '*Description': 'Website care: monthly fee, 2027-01', '*Quantity': '1', '*UnitAmount': '150.00',
      '*AccountCode': '200', '*TaxType': 'Tax Exempt', Currency: 'USD',
    });
    expect(rows[1]).toMatchObject({ '*Description': 'T-1: Email', '*Quantity': '0.5', '*UnitAmount': '75.00' });
    expect(rows[2]).toMatchObject({ '*InvoiceNumber': 'INV-1002', '*Quantity': '1.5' });
  });

  it('can put the bill type code in AccountCode instead', () => {
    const rows = parse(buildXeroInvoices(items, { ...opts, codeAs: 'account' }).csv);
    expect(rows[0]).toMatchObject({ InventoryItemCode: '', '*AccountCode': 'MANAGED' });
  });
});

describe('qtyAndUnit', () => {
  it('bills hours × rate when exact, else 1 × amount', () => {
    expect(qtyAndUnit({ kind: 'time', minutes: 45, rate_cents: 7500, amount_cents: 5625 })).toMatchObject({ quantity: 0.75, unit_cents: 7500 });
    // 7 min at $75 = 8.75; 0.1167 h × 75 = 8.7525 → 8.75 still exact
    expect(qtyAndUnit({ kind: 'time', minutes: 7, rate_cents: 7500, amount_cents: 875 }).exact).toBe(true);
    // 1 min at $99.99 = 1.67 (rounded); 0.0167 × 99.99 = 1.6698 → 1.67 ok; force a miss:
    expect(qtyAndUnit({ kind: 'time', minutes: 1, rate_cents: 10001, amount_cents: 166 })).toMatchObject({ quantity: 1, unit_cents: 166, exact: false });
  });
});

describe('formatDate', () => {
  it('formats US and day-first', () => {
    expect(formatDate('2027-01-05', 'MM/DD/YYYY')).toBe('01/05/2027');
    expect(formatDate('2027-01-05', 'DD/MM/YYYY')).toBe('05/01/2027');
  });
});

describe('toApiInvoices', () => {
  const items = [
    { customer_id: 1, customer_name: 'Acme Bakery', kind: 'fee', description: 'Website design: flat fee', amount_cents: 75000, code: 'WEB-DESIGN' },
    { customer_id: 1, customer_name: 'Acme Bakery', kind: 'time', description: 'ACM-2: Menu', minutes: 30, rate_cents: 7500, amount_cents: 3750, code: 'MANAGED' },
    { customer_id: 2, customer_name: 'Zeta Co', kind: 'time', description: 'ZET-1: Printer', minutes: 1, rate_cents: 10001, amount_cents: 166 },
  ];
  const built = buildXeroInvoices(items, opts);

  it('maps to ACCREC drafts with ISO dates, contact by name or id, and the tax code', () => {
    const [a, z] = xe.toApiInvoices(built, opts, { contactIds: { 2: 'c-zeta' }, taxType: 'NONE' });
    expect(a).toMatchObject({
      Type: 'ACCREC', Contact: { Name: 'Acme Bakery' }, Date: '2027-01-31', DueDate: '2027-03-02',
      LineAmountTypes: 'Exclusive', Status: 'DRAFT', CurrencyCode: 'USD',
    });
    expect(a.InvoiceNumber).toBeUndefined(); // Xero numbers them
    expect(a.LineItems).toEqual([
      { Description: 'Website design: flat fee', Quantity: 1, UnitAmount: 750, AccountCode: '200', ItemCode: 'WEB-DESIGN', TaxType: 'NONE' },
      { Description: 'ACM-2: Menu', Quantity: 0.5, UnitAmount: 75, AccountCode: '200', ItemCode: 'MANAGED', TaxType: 'NONE' },
    ]);
    expect(z.Contact).toEqual({ ContactID: 'c-zeta' });
    // Inexact hours × rate falls back to 1 × amount, hours in the text.
    expect(z.LineItems[0]).toMatchObject({ Description: 'ZET-1: Printer (0.02 h)', Quantity: 1, UnitAmount: 1.66 });
  });

  it('can keep Resolvd numbers, set the status, and omit tax for the account default', () => {
    const [a] = xe.toApiInvoices(built, { ...opts, status: 'AUTHORISED' }, { keepNumbers: true });
    expect(a).toMatchObject({ InvoiceNumber: 'INV-1001', Status: 'AUTHORISED' });
    expect(a.LineItems[0].TaxType).toBeUndefined();
  });
});

describe('product lines', () => {
  it('bill quantity × customer unit price, after fees and before time', () => {
    const items = [
      { customer_id: 1, customer_name: 'Acme', kind: 'time', description: 'T-1', minutes: 60, rate_cents: 7500, amount_cents: 7500 },
      { customer_id: 1, customer_name: 'Acme', kind: 'product', description: 'MDR: 25 seats, 2027-02', quantity: 25, unit_cents: 800, amount_cents: 20000, code: 'MDR' },
      { customer_id: 1, customer_name: 'Acme', kind: 'fee', description: 'Care: monthly fee', amount_cents: 15000 },
    ];
    const out = buildXeroInvoices(items, opts);
    const rows = parse(out.csv);
    expect(rows.map((r) => r['*Description'])).toEqual(['Care: monthly fee', 'MDR: 25 seats, 2027-02', 'T-1']);
    expect(rows[1]).toMatchObject({ '*Quantity': '25', '*UnitAmount': '8.00', InventoryItemCode: 'MDR' });
    expect(out.invoices[0].total_cents).toBe(42500);
    const [api] = xe.toApiInvoices(out, opts);
    expect(api.LineItems[1]).toMatchObject({ Quantity: 25, UnitAmount: 8, ItemCode: 'MDR' });
  });
});
