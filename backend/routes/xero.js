// Direct Xero connection (MSP mode). Mounted at /api/integrations/xero.
//
//   GET    /status                  — Admin/Manager: app configured? connected org? (no secrets)
//   PUT    /app                     — Admin { client_id?, client_secret?, scope_mode?, push_status? }
//   POST   /connect                 — Admin → { authorize_url } (CSRF state kept in the session)
//   GET    /callback?code=&state=   — Xero redirects here; back to /admin/time-tracking
//   GET    /tenants                 — Admin: organisations this connection can reach
//   PUT    /tenant                  — Admin { tenant_id }
//   POST   /disconnect              — Admin
//   GET    /check                   — Admin: organisation, currency, tax rate check
//   POST   /push                    — Admin { from, to, approved_only?, invoice_date?, token }
//   GET    /log                     — Admin/Manager: recent invoices created in Xero

const express = require('express');
const crypto = require('crypto');
const { requireAuth, requireRole } = require('../middleware/auth');
const xeroApi = require('../services/xeroApi');
const billing = require('../services/billing');

const router = express.Router();

function fail(res, err, label) {
  const status = err.httpStatus || 500;
  if (status >= 500) console.error(`xero ${label}:`, err.message);
  res.status(status).json({ error: status >= 500 && !err.httpStatus ? 'Server error' : err.message });
}

async function requireMsp(req, res, next) {
  if (await billing.isMspMode()) return next();
  res.status(400).json({ error: 'Turn on MSP mode (customer companies) to use Xero' });
}

const admin = [requireAuth, requireRole('Admin'), requireMsp];
const priv = [requireAuth, requireRole('Admin', 'Manager'), requireMsp];

router.get('/status', ...priv, async (req, res) => {
  try { res.json(await xeroApi.status(req)); } catch (e) { fail(res, e, 'status'); }
});

router.put('/app', ...admin, async (req, res) => {
  try { await xeroApi.saveApp(req.body || {}); res.json(await xeroApi.status(req)); } catch (e) { fail(res, e, 'app'); }
});

router.post('/connect', ...admin, async (req, res) => {
  try {
    const state = crypto.randomBytes(24).toString('hex');
    req.session.xero_oauth = { state, userId: req.session.user.id };
    res.json({ authorize_url: await xeroApi.authorizeUrl(req, state) });
  } catch (e) { fail(res, e, 'connect'); }
});

router.get('/callback', async (req, res) => {
  const { code, state, error, error_description: desc } = req.query;
  const stash = req.session?.xero_oauth;
  const back = (qs) => {
    const base = process.env.FRONTEND_URL || `${req.protocol}://${req.get('host')}`;
    res.redirect(`${base.replace(/\/$/, '')}/admin/time-tracking?${qs}#xero`);
  };
  if (error) return back(`xero_error=${encodeURIComponent(desc || error)}`);
  if (!stash || !state || stash.state !== state) return back(`xero_error=${encodeURIComponent('Sign-in check failed. Please try connecting again.')}`);
  if (!code) return back(`xero_error=${encodeURIComponent('Xero returned no authorization code')}`);
  delete req.session.xero_oauth;
  try {
    const r = await xeroApi.completeConnect(req, String(code), stash.userId);
    back(`xero_connected=${encodeURIComponent(r.tenant_name || 'Xero')}`);
  } catch (e) {
    console.error('xero callback:', e.message);
    back(`xero_error=${encodeURIComponent(e.message)}`);
  }
});

router.get('/tenants', ...admin, async (req, res) => {
  try { res.json(await xeroApi.listOrganisationTenants()); } catch (e) { fail(res, e, 'tenants'); }
});

router.put('/tenant', ...admin, async (req, res) => {
  try { res.json(await xeroApi.chooseTenant(String(req.body?.tenant_id || ''))); } catch (e) { fail(res, e, 'tenant'); }
});

router.post('/disconnect', ...admin, async (req, res) => {
  try { res.json(await xeroApi.disconnect()); } catch (e) { fail(res, e, 'disconnect'); }
});

router.get('/check', ...admin, async (req, res) => {
  try { res.json(await xeroApi.check()); } catch (e) { fail(res, e, 'check'); }
});

router.post('/push', ...admin, async (req, res) => {
  try {
    const b = req.body || {};
    res.json(await xeroApi.pushInvoices({
      from: b.from, to: b.to,
      approvedOnly: b.approved_only === '1' || b.approved_only === true,
      invoiceDate: b.invoice_date || null,
      recurringMonth: b.recurring_month || null,
    }, b.token, req.session.user.id));
  } catch (e) { fail(res, e, 'push'); }
});

router.get('/log', ...priv, async (req, res) => {
  try { res.json(await xeroApi.recentPushes()); } catch (e) { fail(res, e, 'log'); }
});

module.exports = router;
