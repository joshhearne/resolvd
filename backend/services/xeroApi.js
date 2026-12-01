// Direct Xero connection: OAuth 2.0 (authorization code), token refresh,
// and pushing invoices through the Accounting API. One Xero organisation
// per install, stored in the xero_connection singleton row. The app's
// client secret and the tokens are encrypted via services/fields.
//
// Endpoints (overridable for tests with XERO_LOGIN_URL / XERO_IDENTITY_URL
// / XERO_API_URL):
//   authorize  https://login.xero.com/identity/connect/authorize
//   token      https://identity.xero.com/connect/token
//   tenants    https://api.xero.com/connections
//   accounting https://api.xero.com/api.xro/2.0/…
//
// Access tokens last 30 minutes; refresh tokens rotate on every use, so
// refreshes are serialised with an advisory lock.

const crypto = require('crypto');
const { pool } = require('../db/pool');
const { buildWritePatch, decryptRow } = require('./fields');
const billing = require('./billing');
const xero = require('./xeroExport');

const LOGIN = () => (process.env.XERO_LOGIN_URL || 'https://login.xero.com').replace(/\/$/, '');
const IDENTITY = () => (process.env.XERO_IDENTITY_URL || 'https://identity.xero.com').replace(/\/$/, '');
const API = () => (process.env.XERO_API_URL || 'https://api.xero.com').replace(/\/$/, '');

// Xero's granular scopes (required for apps created from March 2026) and
// the older broad ones for apps that still use them.
const SCOPES = {
  granular: ['openid', 'profile', 'email', 'offline_access', 'accounting.invoices', 'accounting.contacts', 'accounting.settings.read'],
  broad: ['openid', 'profile', 'email', 'offline_access', 'accounting.transactions', 'accounting.contacts', 'accounting.settings.read'],
};
const REFRESH_SKEW_MS = 60_000;
const BATCH = 50; // invoices per API call
const LOCK_REFRESH = 7_420_001;
const LOCK_PUSH = 7_420_002;

function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { httpStatus: status, ...extra });
}

// fetch, with network failures reported as something an admin can act on.
async function xfetch(url, init) {
  try {
    return await fetch(url, init);
  } catch (e) {
    throw httpError(502, `Couldn't reach Xero (${e.cause?.code || e.message}). Check this server's internet access.`);
  }
}

function redirectUri(req) {
  const base = process.env.FRONTEND_URL || `${req.protocol}://${req.get('host')}`;
  return `${base.replace(/\/$/, '')}/api/integrations/xero/callback`;
}

async function loadRow(db = pool) {
  const r = await db.query('SELECT * FROM xero_connection WHERE id = 1');
  const row = r.rows[0] || {};
  await decryptRow('xero_connection', row);
  return row;
}

async function saveRow(db, plain) {
  const { cols, values } = await buildWritePatch(db, 'xero_connection', { ...plain, updated_at: new Date() });
  await db.query(
    `UPDATE xero_connection SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')} WHERE id = 1`,
    values
  );
}

function credentials(row) {
  const id = row.client_id || process.env.XERO_CLIENT_ID || '';
  const secret = row.client_secret || process.env.XERO_CLIENT_SECRET || '';
  return { id, secret };
}

// What the admin page shows. Never returns secrets or tokens.
async function status(req) {
  const row = await loadRow();
  const { id, secret } = credentials(row);
  return {
    configured: !!(id && secret),
    client_id: id || null,
    client_secret_set: !!secret,
    from_env: !row.client_id && !!process.env.XERO_CLIENT_ID,
    scope_mode: row.scope_mode || 'granular',
    push_status: row.push_status || 'DRAFT',
    connected: !!(row.refresh_token && row.tenant_id),
    tenant_id: row.tenant_id || null,
    tenant_name: row.tenant_name || null,
    connected_at: row.connected_at || null,
    redirect_uri: req ? redirectUri(req) : null,
  };
}

async function saveApp(body) {
  const patch = {};
  const bad = (m) => { throw httpError(400, m); };
  if (body.client_id !== undefined) {
    const v = String(body.client_id || '').trim();
    if (v.length > 100) bad('Client ID is too long');
    patch.client_id = v || null;
  }
  if (body.client_secret !== undefined && body.client_secret !== '') {
    const v = String(body.client_secret).trim();
    if (v.length > 200) bad('Client secret is too long');
    patch.client_secret = v || null;
  }
  if (body.scope_mode !== undefined) {
    if (!SCOPES[body.scope_mode]) bad('Scope set must be granular or broad');
    patch.scope_mode = body.scope_mode;
  }
  if (body.push_status !== undefined) {
    if (!['DRAFT', 'AUTHORISED'].includes(body.push_status)) bad('Invoice status must be DRAFT or AUTHORISED');
    patch.push_status = body.push_status;
  }
  if (Object.keys(patch).length) await saveRow(pool, patch);
}

function authorizeUrl(req, state) {
  return loadRow().then((row) => {
    const { id, secret } = credentials(row);
    if (!id || !secret) throw httpError(400, 'Enter your Xero app\'s client ID and secret first');
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: id,
      redirect_uri: redirectUri(req),
      scope: SCOPES[row.scope_mode || 'granular'].join(' '),
      state,
    });
    return `${LOGIN()}/identity/connect/authorize?${params}`;
  });
}

async function tokenRequest(row, form) {
  const { id, secret } = credentials(row);
  const res = await xfetch(`${IDENTITY()}/connect/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams(form).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw httpError(502, `Xero sign-in failed: ${data.error_description || data.error || `HTTP ${res.status}`}`);
  }
  return data;
}

function tokenPatch(t, prev = {}) {
  return {
    access_token: t.access_token,
    refresh_token: t.refresh_token || prev.refresh_token || null,
    expires_at: new Date(Date.now() + (Number(t.expires_in) || 1800) * 1000),
    scope: t.scope || prev.scope || null,
  };
}

async function listTenants(accessToken) {
  const res = await xfetch(`${API()}/connections`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  });
  if (!res.ok) throw httpError(502, `Xero connections failed: HTTP ${res.status}`);
  const list = await res.json();
  return (Array.isArray(list) ? list : []).filter((c) => !c.tenantType || c.tenantType === 'ORGANISATION');
}

// OAuth callback: swap the code for tokens and pick the organisation
// (the first one, or the one already chosen if it's still connected).
async function completeConnect(req, code, userId) {
  const row = await loadRow();
  const t = await tokenRequest(row, { grant_type: 'authorization_code', code, redirect_uri: redirectUri(req) });
  const tenants = await listTenants(t.access_token);
  if (!tenants.length) throw httpError(400, 'No Xero organisation was connected. Try again and pick an organisation.');
  const pick = tenants.find((x) => x.tenantId === row.tenant_id) || tenants[0];
  await saveRow(pool, {
    ...tokenPatch(t),
    tenant_id: pick.tenantId,
    tenant_name: pick.tenantName || null,
    connection_id: pick.id || null,
    connected_at: new Date(),
    connected_by: userId || null,
  });
  return { tenant_name: pick.tenantName, tenants: tenants.length };
}

// A live access token, refreshing (once, under a lock) when it's about
// to expire. Refresh tokens rotate, so two concurrent refreshes would
// otherwise strand one of them.
async function accessToken() {
  let row = await loadRow();
  if (!row.refresh_token || !row.tenant_id) throw httpError(400, 'Xero isn\'t connected. Connect it on Admin → Time tracking.');
  if (row.access_token && row.expires_at && new Date(row.expires_at).getTime() - Date.now() > REFRESH_SKEW_MS) return row;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_REFRESH]);
    row = await loadRow(client);
    if (!(row.access_token && row.expires_at && new Date(row.expires_at).getTime() - Date.now() > REFRESH_SKEW_MS)) {
      let t;
      try {
        t = await tokenRequest(row, { grant_type: 'refresh_token', refresh_token: row.refresh_token });
      } catch (e) {
        if (!/^Xero sign-in failed/.test(e.message)) throw e;
        throw httpError(401, `Xero needs reconnecting (${e.message.replace(/^Xero sign-in failed: /, '')}). Connect it again on Admin → Time tracking.`);
      }
      const patch = tokenPatch(t, row);
      await saveRow(client, patch);
      row = { ...row, ...patch };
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

// One Accounting API call, with one wait-and-retry on rate limiting.
async function api(method, path, { body, idempotencyKey } = {}) {
  const row = await accessToken();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const headers = {
      Authorization: `Bearer ${row.access_token}`,
      'xero-tenant-id': row.tenant_id,
      Accept: 'application/json',
    };
    if (body) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const res = await xfetch(`${API()}/api.xro/2.0${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 429 && attempt === 0) {
      const wait = Math.min(60, Number(res.headers.get('retry-after')) || 5);
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    const data = await res.json().catch(() => ({}));
    // With summarizeErrors=false a batch with some invalid invoices still
    // returns per-invoice results (HTTP 200); a 400 here is a whole-call
    // failure.
    if (!res.ok) {
      const msg = data?.Elements?.[0]?.ValidationErrors?.map((v) => v.Message).join('; ')
        || data?.Detail || data?.Message || data?.Title || `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 403) {
        throw httpError(res.status === 403 ? 403 : 401, `Xero refused the request (${msg}). Check the app's scopes, or reconnect.`);
      }
      throw httpError(502, `Xero: ${msg}`, { xeroStatus: res.status, xeroBody: data });
    }
    return data;
  }
  throw httpError(429, 'Xero rate limit: try again in a minute');
}

async function listOrganisationTenants() {
  const row = await accessToken();
  return (await listTenants(row.access_token)).map((t) => ({
    tenant_id: t.tenantId, name: t.tenantName, connection_id: t.id, current: t.tenantId === row.tenant_id,
  }));
}

async function chooseTenant(tenantId) {
  const list = await listOrganisationTenants();
  const t = list.find((x) => x.tenant_id === tenantId);
  if (!t) throw httpError(400, 'That organisation isn\'t connected to this app');
  await saveRow(pool, { tenant_id: t.tenant_id, tenant_name: t.name, connection_id: t.connection_id });
  return { tenant_name: t.name };
}

async function disconnect() {
  const row = await loadRow();
  if (row.connection_id && row.refresh_token) {
    try {
      const live = await accessToken();
      await xfetch(`${API()}/connections/${encodeURIComponent(row.connection_id)}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${live.access_token}` },
      });
    } catch { /* already gone or token dead; forget it locally anyway */ }
  }
  await saveRow(pool, {
    access_token: null, refresh_token: null, expires_at: null, scope: null,
    tenant_id: null, tenant_name: null, connection_id: null, connected_at: null, connected_by: null,
  });
  return { disconnected: true };
}

// Resolve the configured tax rate (its display name, e.g. "Tax Exempt",
// or a TaxType code) to the code the API wants. Blank → account default.
async function resolveTaxType(name) {
  const want = String(name || '').trim();
  if (!want) return { taxType: '', rates: null };
  const data = await api('GET', '/TaxRates');
  const rates = (data.TaxRates || []).filter((t) => !t.Status || t.Status === 'ACTIVE');
  const hit = rates.find((t) => t.TaxType === want)
    || rates.find((t) => String(t.Name || '').toLowerCase() === want.toLowerCase());
  if (!hit) {
    throw httpError(400, `Tax rate "${want}" isn't in Xero. Use one of: ${rates.map((t) => t.Name).join(', ') || 'none found'}.`);
  }
  return { taxType: hit.TaxType, rates };
}

// Connection check for the admin page: organisation, currency, tax rate.
async function check() {
  const settings = await require('./timeTracking').getSettings();
  const org = (await api('GET', '/Organisation')).Organisations?.[0] || {};
  const warnings = [];
  if (org.BaseCurrency && org.BaseCurrency !== settings.billing_currency) {
    warnings.push(`Xero's base currency is ${org.BaseCurrency} but Resolvd bills in ${settings.billing_currency}.`);
  }
  let tax = null;
  try { tax = (await resolveTaxType(settings.xero_tax_type)).taxType || null; } catch (e) { warnings.push(e.message); }
  return {
    organisation: org.Name || null,
    base_currency: org.BaseCurrency || null,
    country: org.CountryCode || null,
    tax_type: tax,
    warnings,
  };
}

// Create the invoices for a range in Xero. `token` must match the preview
// the admin approved. Each invoice Xero accepts has its time locked and
// fees recorded under the number Xero gave it; ones it rejects are left
// untouched and reported, so pushing again retries just those.
async function pushInvoices(params, token, userId) {
  const client = await pool.connect();
  try {
    const got = (await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_PUSH])).rows[0].ok;
    if (!got) throw httpError(409, 'A push to Xero is already running');
    try {
      return await pushLocked(params, token, userId);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_PUSH]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

async function pushLocked(params, token, userId) {
  await accessToken(); // connected? (fails fast before any work)
  const x = await billing.xeroInvoices(params);
  if (!x.invoices.length) throw httpError(400, 'Nothing to invoice in that range');
  if (!token || token !== x.token) throw httpError(409, 'Time or fees changed since your preview. Preview again, then push.');
  const row = await loadRow();
  const { taxType } = await resolveTaxType(x.opts.taxType);
  const ids = x.invoices.map((i) => i.customer_id);
  const contacts = Object.fromEntries((await pool.query(
    'SELECT id, xero_contact_id FROM companies WHERE id = ANY($1::int[]) AND xero_contact_id IS NOT NULL', [ids]
  )).rows.map((c) => [c.id, c.xero_contact_id]));
  const payloads = xero.toApiInvoices(x.built, { ...x.opts, status: row.push_status || 'DRAFT' }, { contactIds: contacts, taxType });

  const results = [];
  for (let i = 0; i < payloads.length; i += BATCH) {
    const chunk = payloads.slice(i, i + BATCH);
    const key = crypto.createHash('sha256').update(`${x.token}:${i}`).digest('hex').slice(0, 64);
    let data;
    try {
      data = await api('PUT', '/Invoices?summarizeErrors=false', { body: { Invoices: chunk }, idempotencyKey: key });
    } catch (e) {
      // Whole call failed: nothing in this chunk (or after it) was created.
      for (let j = i; j < payloads.length; j += 1) {
        const inv = x.invoices[j];
        results.push({ customer_name: inv.customer_name, total_cents: inv.total_cents, ok: false, error: e.message });
      }
      break;
    }
    const back = data.Invoices || [];
    for (let j = 0; j < chunk.length; j += 1) {
      const inv = x.invoices[i + j];
      const cover = x.cover[i + j];
      const r = back[j] || {};
      const errors = (r.ValidationErrors || []).map((v) => v.Message);
      if (!r.InvoiceID || r.HasErrors || errors.length || r.StatusAttributeString === 'ERROR') {
        results.push({ customer_name: inv.customer_name, total_cents: inv.total_cents, ok: false, error: errors.join('; ') || 'Xero rejected the invoice' });
        continue;
      }
      const number = r.InvoiceNumber || r.InvoiceID;
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        const n = await billing.recordInvoiced(db, cover, number);
        if (r.Contact?.ContactID) {
          await db.query('UPDATE companies SET xero_contact_id = $1 WHERE id = $2 AND xero_contact_id IS DISTINCT FROM $1', [r.Contact.ContactID, inv.customer_id]);
        }
        await db.query(
          `INSERT INTO xero_invoice_log (xero_invoice_id, invoice_number, company_id, contact_name, total_cents, status, entries, fees, pushed_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [r.InvoiceID, r.InvoiceNumber || null, inv.customer_id, r.Contact?.Name || inv.customer_name, inv.total_cents, r.Status || null, n.entries, n.fees, userId || null]
        );
        await db.query('COMMIT');
        results.push({
          customer_name: inv.customer_name, total_cents: inv.total_cents, ok: true,
          invoice_number: r.InvoiceNumber || null, xero_invoice_id: r.InvoiceID, status: r.Status || null,
          entries: n.entries, fees: n.fees,
        });
      } catch (e) {
        await db.query('ROLLBACK').catch(() => {});
        // Created in Xero but not recorded here: say so loudly so it can
        // be marked by hand rather than pushed twice.
        results.push({
          customer_name: inv.customer_name, total_cents: inv.total_cents, ok: false, created_in_xero: true,
          invoice_number: r.InvoiceNumber || null, xero_invoice_id: r.InvoiceID,
          error: `Created in Xero as ${number}, but Resolvd couldn't record it (${e.message}). Void or delete it in Xero before pushing again, or it will be billed twice.`,
        });
      } finally {
        db.release();
      }
    }
  }
  return {
    created: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  };
}

async function recentPushes(limit = 20) {
  const r = await pool.query(
    `SELECT l.*, u.display_name AS pushed_by_name
       FROM xero_invoice_log l LEFT JOIN users u ON u.id = l.pushed_by
      ORDER BY l.pushed_at DESC, l.id DESC LIMIT $1`,
    [limit]
  );
  return r.rows;
}

module.exports = {
  SCOPES,
  redirectUri,
  status,
  saveApp,
  authorizeUrl,
  completeConnect,
  listOrganisationTenants,
  chooseTenant,
  disconnect,
  check,
  pushInvoices,
  recentPushes,
  resolveTaxType,
};
