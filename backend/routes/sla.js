// SLA admin + dashboard endpoints.
//
// Admin: CRUD for sla_policies. One default row per priority (project_id
// IS NULL) is seeded by the schema migration; admins can edit those, add
// per-project overrides, or delete overrides to fall back to default.
//
// Dashboard: counts + breach lists for at-a-glance SLA health.

const express = require('express');
const { pool } = require('../db/pool');
const { boardProjectIds } = require('../services/ticketVisibility');
const { requireAuth, requireRole } = require('../middleware/auth');
const { decryptRows } = require('../services/fields');
const holidays = require('../services/holidays');

const router = express.Router();

// ─── Org-wide SLA rules ──────────────────────────────────────────────────
// GET   /api/sla/settings  (Admin / Manager)
// PATCH /api/sla/settings  (Admin) { drop_resolve_when_due_date,
//        drop_response_self_assigned, self_assigned_sources: [source…] }
// Rules apply to tickets created (or due dates changed) after saving;
// existing SLA clocks aren't recalculated.
const { getSlaSettings } = require('../services/sla');
const { isSource } = require('../services/ticketSources');

router.get('/settings', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    res.json(await getSlaSettings());
  } catch (err) {
    console.error('sla settings get:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.patch('/settings', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const b = req.body || {};
    const sets = [];
    const vals = [];
    for (const k of ['drop_resolve_when_due_date', 'drop_response_self_assigned']) {
      if (b[k] !== undefined) { vals.push(!!b[k]); sets.push(`${k} = $${vals.length}`); }
    }
    if (b.self_assigned_sources !== undefined) {
      if (!Array.isArray(b.self_assigned_sources) || !b.self_assigned_sources.every(isSource)) {
        return res.status(400).json({ error: 'self_assigned_sources must be a list of ticket sources' });
      }
      vals.push([...new Set(b.self_assigned_sources)]);
      sets.push(`self_assigned_sources = $${vals.length}::text[]`);
    }
    if (!sets.length) return res.status(400).json({ error: 'nothing to update' });
    sets.push('updated_at = NOW()');
    await pool.query(`UPDATE sla_settings SET ${sets.join(', ')} WHERE id = 1`, vals);
    res.json(await getSlaSettings());
  } catch (err) {
    console.error('sla settings patch:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ─── Policies ────────────────────────────────────────────────────────────

// GET /api/sla/policies — list all policies (defaults + overrides).
// Admin/Manager can read; only Admin can mutate.
router.get('/policies', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT s.id, s.priority, s.project_id, p.name AS project_name, p.prefix AS project_prefix,
             s.response_target_minutes, s.resolve_target_minutes,
             s.warning_threshold_percent, s.business_hours_id,
             bh.name AS business_hours_name, bh.tz AS business_hours_tz, bh.enabled AS business_hours_enabled,
             s.created_at, s.updated_at
        FROM sla_policies s
        LEFT JOIN projects p ON p.id = s.project_id
        LEFT JOIN business_hours_policies bh ON bh.id = s.business_hours_id
       ORDER BY s.project_id NULLS FIRST, s.priority
    `);
    res.json(r.rows);
  } catch (err) {
    console.error('sla policies list:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ─── Business hours ──────────────────────────────────────────────────────

// GET /api/sla/business-hours — list. Admin/Manager read.
router.get('/business-hours', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT b.*, p.name AS project_name, p.prefix AS project_prefix,
             l.name AS location_name,
             COALESCE((
               SELECT json_agg(json_build_object(
                        'id', h.id, 'kind', h.kind, 'date', to_char(h.holiday_date, 'YYYY-MM-DD'),
                        'name', h.name, 'recurring', h.recurring, 'month', h.month,
                        'weekday', h.weekday, 'nth', h.nth, 'observed', h.observed,
                        'span_days', h.span_days, 'closes_at', to_char(h.closes_at, 'HH24:MI'))
                      ORDER BY COALESCE(EXTRACT(MONTH FROM h.holiday_date)::int, h.month), h.id)
                 FROM business_hours_holidays h WHERE h.business_hours_id = b.id
             ), '[]'::json) AS holidays
        FROM business_hours_policies b
        LEFT JOIN projects p ON p.id = b.project_id
        LEFT JOIN locations l ON l.id = b.location_id
       ORDER BY (b.project_id IS NULL AND b.location_id IS NULL) DESC,
                b.project_id NULLS LAST, b.location_id NULLS LAST, b.name
    `);
    // Readable rule + the next date it's taken, judged in the policy's tz.
    for (const b of r.rows) {
      const today = localToday(b.tz);
      b.holidays = b.holidays.map((h) => ({
        ...h,
        rule: holidays.describeRule(h),
        next: holidays.nextOccurrence(h, today),
      }));
    }
    res.json(r.rows);
  } catch (err) {
    console.error('business-hours list:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

function validateBh(body) {
  const { name, project_id, location_id, tz, days, start_time, end_time, enabled } = body || {};
  if (!name || typeof name !== 'string') return 'name required';
  if (project_id != null && (!Number.isInteger(project_id) || project_id <= 0)) return 'project_id must be positive integer or null';
  if (location_id != null && (!Number.isInteger(location_id) || location_id <= 0)) return 'location_id must be positive integer or null';
  if (project_id != null && location_id != null) return 'scope to a project or a location, not both';
  if (!tz || typeof tz !== 'string') return 'tz required (IANA name)';
  if (!Array.isArray(days) || !days.length) return 'days must be a non-empty array (0=Sun..6=Sat)';
  if (days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) return 'days entries must be 0–6';
  if (!/^\d{1,2}:\d{2}$/.test(String(start_time || ''))) return 'start_time must be HH:MM';
  if (!/^\d{1,2}:\d{2}$/.test(String(end_time || ''))) return 'end_time must be HH:MM';
  if (enabled != null && typeof enabled !== 'boolean') return 'enabled must be boolean';
  return null;
}

router.post('/business-hours', requireAuth, requireRole('Admin'), async (req, res) => {
  const err = validateBh(req.body);
  if (err) return res.status(400).json({ error: err });
  try {
    const { name, project_id, location_id, tz, days, start_time, end_time, enabled } = req.body;
    const r = await pool.query(
      `INSERT INTO business_hours_policies (name, project_id, location_id, tz, days, start_time, end_time, enabled)
       VALUES ($1, $2, $3, $4, $5::int[], $6, $7, COALESCE($8, TRUE))
       RETURNING *`,
      [name.trim(), project_id || null, location_id || null, tz, days, start_time, end_time, enabled]
    );
    res.status(201).json(r.rows[0]);
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'business hours already exist for this scope' });
    console.error('business-hours create:', e);
    res.status(500).json({ error: 'Database error' });
  }
});

router.patch('/business-hours/:id', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    const sets = [];
    const values = [];
    let p = 1;
    for (const k of ['name', 'tz', 'start_time', 'end_time', 'enabled']) {
      if (Object.prototype.hasOwnProperty.call(body, k)) {
        sets.push(`${k} = $${p++}`);
        values.push(body[k]);
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, 'days')) {
      if (!Array.isArray(body.days) || body.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
        return res.status(400).json({ error: 'days must be array of 0–6 ints' });
      }
      sets.push(`days = $${p++}::int[]`);
      values.push(body.days);
    }
    if (!sets.length) return res.status(400).json({ error: 'no updatable fields supplied' });
    sets.push('updated_at = NOW()');
    values.push(id);
    const r = await pool.query(
      `UPDATE business_hours_policies SET ${sets.join(', ')} WHERE id = $${p} RETURNING *`,
      values
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'not found' });
    res.json(r.rows[0]);
  } catch (e) {
    console.error('business-hours patch:', e);
    res.status(500).json({ error: 'Database error' });
  }
});

router.delete('/business-hours/:id', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const r = await pool.query(`SELECT project_id, location_id FROM business_hours_policies WHERE id = $1`, [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'not found' });
    if (r.rows[0].project_id == null && r.rows[0].location_id == null) {
      return res.status(400).json({ error: 'cannot delete org default; disable it instead' });
    }
    await pool.query(`DELETE FROM business_hours_policies WHERE id = $1`, [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error('business-hours delete:', e);
    res.status(500).json({ error: 'Database error' });
  }
});

// ─── Holidays (closed days on a business-hours policy) ───────────────────

function localToday(tz) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

// POST /api/sla/business-hours/:id/holidays
//   { kind: 'date', date: 'YYYY-MM-DD', recurring?, name?, observed?, span_days?, closes_at? }
//   { kind: 'nth_weekday', month: 1-12, weekday: 0-6, nth: 1-5 | -1, name?, observed?, span_days?, closes_at? }
// span_days 1-14 (default 1) closes consecutive days; closes_at 'HH:MM'
// makes a single day an early close instead of a full day off.
router.post('/business-hours/:id/holidays', requireAuth, requireRole('Admin'), async (req, res) => {
  const b = req.body || {};
  const kind = b.kind || 'date';
  if (!['date', 'nth_weekday'].includes(kind)) return res.status(400).json({ error: "kind must be 'date' or 'nth_weekday'" });
  if (kind === 'date' && (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date || '')) || Number.isNaN(Date.parse(`${b.date}T00:00:00Z`)))) {
    return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  }
  const spanDays = b.span_days == null || b.span_days === '' ? 1 : Number(b.span_days);
  if (!Number.isInteger(spanDays) || spanDays < 1 || spanDays > holidays.MAX_SPAN) {
    return res.status(400).json({ error: `span_days must be 1–${holidays.MAX_SPAN}` });
  }
  const closesAt = b.closes_at ? String(b.closes_at).slice(0, 5) : null;
  if (closesAt && !/^([01]\d|2[0-3]):[0-5]\d$/.test(closesAt)) {
    return res.status(400).json({ error: 'closes_at must be HH:MM' });
  }
  if (closesAt && spanDays !== 1) {
    return res.status(400).json({ error: 'an early close is a single day — use span_days 1' });
  }
  const rule = kind === 'date'
    ? { kind, date: b.date, recurring: !!b.recurring, span_days: spanDays, closes_at: closesAt }
    : { kind, month: b.month, weekday: b.weekday, nth: b.nth, span_days: spanDays, closes_at: closesAt };
  if (!holidays.validRule(rule)) {
    return res.status(400).json({ error: 'nth_weekday needs month 1–12, weekday 0–6 (Sun–Sat) and nth 1–5 or -1 (last)' });
  }
  for (const k of ['recurring', 'observed']) {
    if (b[k] != null && typeof b[k] !== 'boolean') return res.status(400).json({ error: `${k} must be boolean` });
  }
  try {
    const r = await pool.query(
      `INSERT INTO business_hours_holidays
         (business_hours_id, kind, holiday_date, recurring, month, weekday, nth, observed, name,
          span_days, closes_at)
       VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10, $11::time)
       RETURNING id, kind, to_char(holiday_date, 'YYYY-MM-DD') AS date, recurring,
                 month, weekday, nth, observed, name, span_days,
                 to_char(closes_at, 'HH24:MI') AS closes_at`,
      [
        Number(req.params.id), kind,
        kind === 'date' ? b.date : null,
        kind === 'date' ? !!b.recurring : false,
        kind === 'nth_weekday' ? b.month : null,
        kind === 'nth_weekday' ? b.weekday : null,
        kind === 'nth_weekday' ? b.nth : null,
        !!b.observed,
        b.name ? String(b.name).trim().slice(0, 120) : null,
        spanDays, closesAt,
      ]
    );
    res.status(201).json(r.rows[0]);
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'that holiday is already on this schedule' });
    if (e.code === '23503') return res.status(404).json({ error: 'business hours not found' });
    console.error('holiday create:', e);
    res.status(500).json({ error: 'Database error' });
  }
});

router.delete('/business-hours/:id/holidays/:holidayId', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const r = await pool.query(
      `DELETE FROM business_hours_holidays WHERE id = $1 AND business_hours_id = $2`,
      [Number(req.params.holidayId), Number(req.params.id)]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true });
  } catch (e) {
    console.error('holiday delete:', e);
    res.status(500).json({ error: 'Database error' });
  }
});

// ─── Outbound webhooks (Slack / Teams / PagerDuty / generic) ─────────────

const slaWebhooks = require('../services/slaWebhooks');

const WEBHOOK_COLUMNS = `w.id, w.name, w.kind, w.target_hint, (w.secret_enc IS NOT NULL) AS has_secret,
  w.project_id, p.name AS project_name, p.prefix AS project_prefix,
  w.events, w.max_priority, w.enabled, w.last_sent_at, w.last_ok, w.last_error,
  w.created_at, w.updated_at`;

function validateWebhook(b, { create }) {
  if (create || b.name !== undefined) {
    if (!b.name || typeof b.name !== 'string' || !b.name.trim()) return 'name required';
  }
  if (create && !slaWebhooks.KINDS.includes(b.kind)) return `kind must be one of ${slaWebhooks.KINDS.join(', ')}`;
  if (b.project_id != null && (!Number.isInteger(b.project_id) || b.project_id <= 0)) return 'project_id must be positive integer or null';
  if (b.events !== undefined) {
    if (!Array.isArray(b.events) || !b.events.length || b.events.some((e) => !slaWebhooks.EVENTS.includes(e))) {
      return `events must be a non-empty subset of ${slaWebhooks.EVENTS.join(', ')}`;
    }
  }
  if (b.max_priority !== undefined && (!Number.isInteger(b.max_priority) || b.max_priority < 1 || b.max_priority > 5)) {
    return 'max_priority must be 1–5';
  }
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return 'enabled must be boolean';
  return null;
}

async function webhookRow(id) {
  const r = await pool.query(
    `SELECT ${WEBHOOK_COLUMNS} FROM sla_webhooks w LEFT JOIN projects p ON p.id = w.project_id WHERE w.id = $1`,
    [id]
  );
  return r.rows[0] || null;
}

router.get('/webhooks', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT ${WEBHOOK_COLUMNS} FROM sla_webhooks w LEFT JOIN projects p ON p.id = w.project_id
        ORDER BY w.project_id NULLS FIRST, w.name, w.id`
    );
    res.json(r.rows);
  } catch (e) {
    console.error('sla webhooks list:', e);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST — { name, kind, target, secret?, project_id?, events?, max_priority?, enabled? }
router.post('/webhooks', requireAuth, requireRole('Admin'), async (req, res) => {
  const b = req.body || {};
  const err = validateWebhook(b, { create: true }) || slaWebhooks.validateTarget(b.kind, b.target);
  if (err) return res.status(400).json({ error: err });
  try {
    const targetEnc = await slaWebhooks.sealTarget(b.target);
    const secretEnc = b.kind === 'generic' && b.secret ? await slaWebhooks.sealSecret(b.secret) : null;
    const r = await pool.query(
      `INSERT INTO sla_webhooks (name, kind, target_enc, target_hint, secret_enc, project_id, events, max_priority, enabled)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::text[], ARRAY['breach_response','breach_resolve']::text[]),
               COALESCE($8, 5), COALESCE($9, TRUE))
       RETURNING id`,
      [b.name.trim(), b.kind, targetEnc, slaWebhooks.maskTarget(b.kind, b.target.trim()), secretEnc,
       b.project_id || null, b.events || null, b.max_priority ?? null, b.enabled ?? null]
    );
    res.status(201).json(await webhookRow(r.rows[0].id));
  } catch (e) {
    if (e.httpStatus) return res.status(e.httpStatus).json({ error: e.message });
    console.error('sla webhook create:', e);
    res.status(500).json({ error: 'Database error' });
  }
});

// PATCH — any of the POST fields except kind. target / secret replace the
// stored value when present; secret: '' clears it.
router.patch('/webhooks/:id', requireAuth, requireRole('Admin'), async (req, res) => {
  const b = req.body || {};
  const err = validateWebhook(b, { create: false });
  if (err) return res.status(400).json({ error: err });
  try {
    const cur = await pool.query(`SELECT kind FROM sla_webhooks WHERE id = $1`, [Number(req.params.id)]);
    if (!cur.rows[0]) return res.status(404).json({ error: 'not found' });
    const kind = cur.rows[0].kind;
    const sets = [];
    const values = [];
    const add = (sql, val) => { values.push(val); sets.push(sql.replace('?', `$${values.length}`)); };
    if (b.name !== undefined) add('name = ?', b.name.trim());
    if (b.project_id !== undefined) add('project_id = ?', b.project_id || null);
    if (b.events !== undefined) add('events = ?::text[]', b.events);
    if (b.max_priority !== undefined) add('max_priority = ?', b.max_priority);
    if (b.enabled !== undefined) add('enabled = ?', b.enabled);
    if (b.target !== undefined && String(b.target).trim()) {
      const tErr = slaWebhooks.validateTarget(kind, b.target);
      if (tErr) return res.status(400).json({ error: tErr });
      add('target_enc = ?', await slaWebhooks.sealTarget(b.target));
      add('target_hint = ?', slaWebhooks.maskTarget(kind, String(b.target).trim()));
    }
    if (b.secret !== undefined && kind === 'generic') {
      add('secret_enc = ?', b.secret ? await slaWebhooks.sealSecret(b.secret) : null);
    }
    if (!sets.length) return res.status(400).json({ error: 'no updatable fields supplied' });
    values.push(Number(req.params.id));
    await pool.query(
      `UPDATE sla_webhooks SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${values.length}`,
      values
    );
    res.json(await webhookRow(Number(req.params.id)));
  } catch (e) {
    if (e.httpStatus) return res.status(e.httpStatus).json({ error: e.message });
    console.error('sla webhook patch:', e);
    res.status(500).json({ error: 'Database error' });
  }
});

router.delete('/webhooks/:id', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const r = await pool.query(`DELETE FROM sla_webhooks WHERE id = $1`, [Number(req.params.id)]);
    if (!r.rowCount) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true });
  } catch (e) {
    console.error('sla webhook delete:', e);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/sla/webhooks/:id/test — send a sample notification now.
router.post('/webhooks/:id/test', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const result = await slaWebhooks.sendTest(Number(req.params.id));
    if (!result) return res.status(404).json({ error: 'not found' });
    res.json(result);
  } catch (e) {
    console.error('sla webhook test:', e);
    res.status(500).json({ error: e.message || 'Test failed' });
  }
});

// GET /api/sla/webhooks/:id/deliveries — last 25 attempts.
router.get('/webhooks/:id/deliveries', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT d.id, d.event, d.ok, d.http_status, d.error, d.created_at, d.resolved_at,
              d.ticket_id, t.internal_ref AS ticket_ref
         FROM sla_webhook_deliveries d
         LEFT JOIN tickets t ON t.id = d.ticket_id
        WHERE d.webhook_id = $1
        ORDER BY d.created_at DESC LIMIT 25`,
      [Number(req.params.id)]
    );
    res.json(r.rows);
  } catch (e) {
    console.error('sla webhook deliveries:', e);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/sla/policies — create a project override (cannot create org
// default rows here; the migration seeded those).
router.post('/policies', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const { priority, project_id, response_target_minutes, resolve_target_minutes } = req.body || {};
    if (!Number.isInteger(priority) || priority < 1 || priority > 5) {
      return res.status(400).json({ error: 'priority must be 1-5' });
    }
    if (!Number.isInteger(project_id) || project_id <= 0) {
      return res.status(400).json({ error: 'project_id required for override (use PATCH on org defaults)' });
    }
    if (!Number.isInteger(response_target_minutes) || response_target_minutes <= 0) {
      return res.status(400).json({ error: 'response_target_minutes must be positive integer' });
    }
    if (!Number.isInteger(resolve_target_minutes) || resolve_target_minutes <= 0) {
      return res.status(400).json({ error: 'resolve_target_minutes must be positive integer' });
    }
    const r = await pool.query(`
      INSERT INTO sla_policies (priority, project_id, response_target_minutes, resolve_target_minutes)
      VALUES ($1, $2, $3, $4)
      RETURNING *
    `, [priority, project_id, response_target_minutes, resolve_target_minutes]);
    res.status(201).json(r.rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'override already exists for this priority + project' });
    console.error('sla policy create:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// PATCH /api/sla/policies/:id — edit response/resolve targets on any row
// (org default or project override).
router.patch('/policies/:id', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const {
      response_target_minutes,
      resolve_target_minutes,
      warning_threshold_percent,
      business_hours_id,
    } = req.body || {};
    const updates = [];
    const values = [];
    if (response_target_minutes !== undefined) {
      if (!Number.isInteger(response_target_minutes) || response_target_minutes <= 0) {
        return res.status(400).json({ error: 'response_target_minutes must be positive integer' });
      }
      values.push(response_target_minutes);
      updates.push(`response_target_minutes = $${values.length}`);
    }
    if (resolve_target_minutes !== undefined) {
      if (!Number.isInteger(resolve_target_minutes) || resolve_target_minutes <= 0) {
        return res.status(400).json({ error: 'resolve_target_minutes must be positive integer' });
      }
      values.push(resolve_target_minutes);
      updates.push(`resolve_target_minutes = $${values.length}`);
    }
    if (warning_threshold_percent !== undefined) {
      if (!Number.isInteger(warning_threshold_percent) || warning_threshold_percent < 0 || warning_threshold_percent > 99) {
        return res.status(400).json({ error: 'warning_threshold_percent must be 0–99' });
      }
      values.push(warning_threshold_percent);
      updates.push(`warning_threshold_percent = $${values.length}`);
    }
    if (business_hours_id !== undefined) {
      if (business_hours_id !== null && (!Number.isInteger(business_hours_id) || business_hours_id <= 0)) {
        return res.status(400).json({ error: 'business_hours_id must be positive integer or null' });
      }
      values.push(business_hours_id);
      updates.push(`business_hours_id = $${values.length}`);
    }
    if (!updates.length) return res.status(400).json({ error: 'no updatable fields supplied' });
    updates.push('updated_at = NOW()');
    values.push(id);
    const r = await pool.query(`
      UPDATE sla_policies SET ${updates.join(', ')}
        WHERE id = $${values.length}
        RETURNING *
    `, values);
    if (!r.rows[0]) return res.status(404).json({ error: 'policy not found' });
    res.json(r.rows[0]);
  } catch (err) {
    console.error('sla policy patch:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// DELETE /api/sla/policies/:id — only project-override rows can be
// deleted. Org defaults are protected (delete one and tickets in that
// priority lose SLA tracking entirely).
router.delete('/policies/:id', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const r = await pool.query(`SELECT project_id FROM sla_policies WHERE id = $1`, [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'policy not found' });
    if (r.rows[0].project_id == null) {
      return res.status(400).json({ error: 'cannot delete org-default policy; PATCH it instead' });
    }
    await pool.query(`DELETE FROM sla_policies WHERE id = $1`, [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('sla policy delete:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ─── Dashboard ───────────────────────────────────────────────────────────

// Returns array of project IDs the user can access, or null if
// Admin/Manager (which means "all projects"). Mirrors the helper in
// routes/tickets.js — kept inline so this module stays self-contained.
// Private-ticket projects where the user only sees their own
// assignments are left out, so breach lists can't show other agents'
// tickets.
async function getAccessibleProjectIds(user) {
  return boardProjectIds(user);
}

// GET /api/sla/dashboard — counts + breach lists for the dashboard
// SLA card. Open to any authenticated user; project visibility is
// scoped by membership (Admin/Manager see all, Submitter/Viewer see
// only project_members rows). MTD breach counts are grouped per
// project so the user can see where their pain is.
router.get('/dashboard', requireAuth, async (req, res) => {
  try {
    // Team-wide SLA analytics are hidden from Submitters (#102); their
    // curated dashboard is /api/dashboard/mine.
    if (req.session.user.role === 'Submitter') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const accessible = await getAccessibleProjectIds(req.session.user);
    // Caller-requested project narrow (comma-separated). Intersects
    // with `accessible` so a member can never widen past their scope.
    const requested = String(req.query.project_id || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    let effective = null;
    if (accessible !== null && requested.length) {
      effective = requested.filter((id) => accessible.includes(id));
    } else if (accessible !== null) {
      effective = accessible;
    } else if (requested.length) {
      effective = requested;
    }

    // Empty array case: scoped user with zero project memberships OR
    // requested filter that intersects to zero → no SLA data to show.
    // Return zeroed shape so the frontend can render an empty state
    // without special-casing.
    if (effective !== null && effective.length === 0) {
      return res.json({
        scope: 'project_member',
        live: { breached_response: 0, breached_resolve: 0, open_response: 0, open_resolve: 0 },
        mtd_total: { response: 0, resolve: 0 },
        mtd_by_project: [],
        at_risk: [],
        breached: [],
        paused_now: [],
        mtd_late: [],
      });
    }

    // Build a "project_id IN ($scope)" SQL fragment + params. Reuses
    // the same scope across the four queries below.
    const scopeParams = [];
    let scopeWhere = '';
    if (effective !== null) {
      scopeParams.push(effective);
      scopeWhere = `AND project_id = ANY($1)`;
    }

    // Live state across in-scope tickets. Pause-time breakdown joins
    // the live in-progress pause (NOW - sla_paused_at) onto the
    // accumulated totals so an active pause is reflected immediately
    // without waiting for the next status change.
    // `live` = the ticket still has a running/owed SLA obligation: it is NOT
    // terminal (Closed) and NOT in the resolved_pending_close grace window.
    // Without this guard the breach/open counts swept in legacy Closed tickets
    // that never got sla_first_response_at stamped — inflating "Open w/ SLA
    // clock" with hundreds of done tickets. Pause time is in-flight only:
    // the current pause on live tickets that are paused right now. The
    // historical sla_*_seconds accumulators summed thousands of days of
    // long-finished waits, which wasn't actionable.
    const live = `(s.is_terminal IS NOT TRUE AND COALESCE(s.semantic_tag,'') <> 'resolved_pending_close')`;
    const counts = await pool.query(`
      SELECT
        SUM(CASE WHEN ${live} AND sla_response_breached = TRUE AND sla_first_response_at IS NULL THEN 1 ELSE 0 END)::int AS breached_response,
        SUM(CASE WHEN ${live} AND sla_resolve_breached = TRUE AND resolved_at IS NULL THEN 1 ELSE 0 END)::int AS breached_resolve,
        SUM(CASE WHEN ${live} AND sla_response_due_at IS NOT NULL AND sla_first_response_at IS NULL AND sla_response_breached = FALSE THEN 1 ELSE 0 END)::int AS open_response,
        SUM(CASE WHEN ${live} AND sla_resolve_due_at  IS NOT NULL AND resolved_at IS NULL              AND sla_resolve_breached  = FALSE THEN 1 ELSE 0 END)::int AS open_resolve,
        -- Distinct tickets with EITHER clock live, so a ticket owing both
        -- response and resolve isn't counted twice (matches ?sla=open list).
        SUM(CASE WHEN ${live} AND (
              (sla_response_due_at IS NOT NULL AND sla_first_response_at IS NULL AND sla_response_breached = FALSE)
           OR (sla_resolve_due_at  IS NOT NULL AND resolved_at IS NULL              AND sla_resolve_breached  = FALSE)
        ) THEN 1 ELSE 0 END)::int AS open_clock,
        -- Distinct currently-breached tickets (a ticket breaching BOTH response
        -- and resolve counts once), so the card matches the ?sla=breached list.
        SUM(CASE WHEN ${live} AND (
              (sla_response_breached = TRUE AND sla_first_response_at IS NULL)
           OR (sla_resolve_breached  = TRUE AND resolved_at IS NULL)
        ) THEN 1 ELSE 0 END)::int AS breached_clock,
        COALESCE(SUM(CASE WHEN ${live} AND sla_pause_kind = 'vendor' AND sla_paused_at IS NOT NULL
                 THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - sla_paused_at))::bigint)
                 ELSE 0 END), 0)::bigint AS vendor_wait_seconds,
        COALESCE(SUM(CASE WHEN ${live} AND sla_pause_kind = 'internal' AND sla_paused_at IS NOT NULL
                 THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - sla_paused_at))::bigint)
                 ELSE 0 END), 0)::bigint AS internal_hold_seconds,
        SUM(CASE WHEN ${live} AND sla_pause_kind = 'vendor'   AND sla_paused_at IS NOT NULL THEN 1 ELSE 0 END)::int AS vendor_paused_count,
        SUM(CASE WHEN ${live} AND sla_pause_kind = 'internal' AND sla_paused_at IS NOT NULL THEN 1 ELSE 0 END)::int AS internal_paused_count
      FROM tickets t
      LEFT JOIN statuses s ON s.kind = 'internal' AND s.name = t.internal_status
      WHERE 1=1 ${scopeWhere}
    `, scopeParams);

    // Month-to-date breach totals across all in-scope projects.
    const mtdTotal = await pool.query(`
      SELECT
        SUM(CASE WHEN sla_response_breached_at IS NOT NULL AND sla_response_breached_at >= date_trunc('month', NOW()) THEN 1 ELSE 0 END)::int AS response,
        SUM(CASE WHEN sla_resolve_breached_at  IS NOT NULL AND sla_resolve_breached_at  >= date_trunc('month', NOW()) THEN 1 ELSE 0 END)::int AS resolve
      FROM tickets
      WHERE 1=1 ${scopeWhere}
    `, scopeParams);

    // Per-project MTD breakdown — joined with projects so we have a
    // friendly name + prefix for the UI.
    const mtdByProject = await pool.query(`
      SELECT
        t.project_id,
        p.name    AS project_name,
        p.prefix  AS project_prefix,
        SUM(CASE WHEN t.sla_response_breached_at IS NOT NULL AND t.sla_response_breached_at >= date_trunc('month', NOW()) THEN 1 ELSE 0 END)::int AS breached_response,
        SUM(CASE WHEN t.sla_resolve_breached_at  IS NOT NULL AND t.sla_resolve_breached_at  >= date_trunc('month', NOW()) THEN 1 ELSE 0 END)::int AS breached_resolve
      FROM tickets t
      LEFT JOIN projects p ON p.id = t.project_id
      WHERE 1=1 ${scopeWhere ? 'AND t.project_id = ANY($1)' : ''}
      GROUP BY t.project_id, p.name, p.prefix
      HAVING SUM(CASE WHEN t.sla_response_breached_at >= date_trunc('month', NOW()) THEN 1 ELSE 0 END) > 0
          OR SUM(CASE WHEN t.sla_resolve_breached_at  >= date_trunc('month', NOW()) THEN 1 ELSE 0 END) > 0
      ORDER BY (
        SUM(CASE WHEN t.sla_response_breached_at >= date_trunc('month', NOW()) THEN 1 ELSE 0 END) +
        SUM(CASE WHEN t.sla_resolve_breached_at  >= date_trunc('month', NOW()) THEN 1 ELSE 0 END)
      ) DESC
    `, scopeParams);

    // Actionable ticket lists. Each row carries owner + project + status
    // so the card can say *what* is stuck and *who* has it. All scoped to
    // live tickets (not Closed / not in the resolved grace window).
    const tScope = scopeWhere ? 'AND t.project_id = ANY($1)' : '';
    const ticketCols = `t.id, t.internal_ref, t.title, t.title_enc, t.effective_priority,
             t.internal_status, t.project_id, p.prefix AS project_prefix,
             asgn.display_name AS assigned_to_name`;
    const ticketJoins = `LEFT JOIN statuses s ON s.kind = 'internal' AND s.name = t.internal_status
        LEFT JOIN projects p ON p.id = t.project_id
        LEFT JOIN users asgn ON asgn.id = t.assigned_to`;

    // Due soon: response within 1h, resolve within 4h, clock running.
    const atRisk = await pool.query(`
      SELECT ${ticketCols},
             CASE WHEN t.sla_response_due_at IS NOT NULL AND t.sla_first_response_at IS NULL
                       AND t.sla_response_breached = FALSE
                       AND t.sla_response_due_at < NOW() + INTERVAL '1 hour'
                  THEN 'response' ELSE 'resolve' END AS clock,
             LEAST(
               CASE WHEN t.sla_first_response_at IS NULL AND t.sla_response_breached = FALSE THEN t.sla_response_due_at END,
               CASE WHEN t.resolved_at IS NULL AND t.sla_resolve_breached = FALSE THEN t.sla_resolve_due_at END
             ) AS due_at
        FROM tickets t
        ${ticketJoins}
       WHERE ${live}
         AND t.sla_paused_at IS NULL
         AND (
           (t.sla_response_due_at IS NOT NULL AND t.sla_first_response_at IS NULL AND t.sla_response_breached = FALSE
              AND t.sla_response_due_at < NOW() + INTERVAL '1 hour')
           OR
           (t.sla_resolve_due_at IS NOT NULL AND t.resolved_at IS NULL AND t.sla_resolve_breached = FALSE
              AND t.sla_resolve_due_at < NOW() + INTERVAL '4 hours')
         )
         ${tScope}
       ORDER BY due_at ASC NULLS LAST
       LIMIT 15
    `, scopeParams);
    await decryptRows('tickets', atRisk.rows);

    // Breached and still owed — the "we're late right now" list, most
    // overdue first.
    const breached = await pool.query(`
      SELECT ${ticketCols},
             (t.sla_response_breached = TRUE AND t.sla_first_response_at IS NULL) AS response_breached,
             (t.sla_resolve_breached  = TRUE AND t.resolved_at IS NULL)           AS resolve_breached,
             t.sla_paused_at IS NOT NULL AS paused,
             GREATEST(
               CASE WHEN t.sla_response_breached = TRUE AND t.sla_first_response_at IS NULL
                    THEN EXTRACT(EPOCH FROM (NOW() - t.sla_response_due_at)) END,
               CASE WHEN t.sla_resolve_breached = TRUE AND t.resolved_at IS NULL
                    THEN EXTRACT(EPOCH FROM (NOW() - t.sla_resolve_due_at)) END
             )::bigint AS overdue_seconds
        FROM tickets t
        ${ticketJoins}
       WHERE ${live}
         AND ((t.sla_response_breached = TRUE AND t.sla_first_response_at IS NULL)
           OR (t.sla_resolve_breached  = TRUE AND t.resolved_at IS NULL))
         ${tScope}
       ORDER BY overdue_seconds DESC NULLS LAST
       LIMIT 15
    `, scopeParams);
    await decryptRows('tickets', breached.rows);

    // Paused right now — what we're stuck on (vendor or in-house) and for
    // how long, longest first. Vendor = first vendor contact's company.
    const pausedNow = await pool.query(`
      SELECT ${ticketCols},
             t.sla_pause_kind AS pause_kind,
             t.sla_paused_at  AS paused_at,
             GREATEST(0, EXTRACT(EPOCH FROM (NOW() - t.sla_paused_at)))::bigint AS paused_seconds,
             co.name AS vendor_name, co.name_enc AS vendor_name_enc
        FROM tickets t
        ${ticketJoins}
        LEFT JOIN LATERAL (
          SELECT c.company_id
            FROM ticket_contacts tc
            JOIN contacts c ON c.id = tc.contact_id
            JOIN companies vco ON vco.id = c.company_id AND vco.kind = 'vendor'
           WHERE tc.ticket_id = t.id
           ORDER BY tc.added_at ASC NULLS LAST, c.id ASC
           LIMIT 1
        ) tv ON t.sla_pause_kind = 'vendor'
        LEFT JOIN companies co ON co.id = tv.company_id
       WHERE ${live}
         AND t.sla_paused_at IS NOT NULL
         ${tScope}
       ORDER BY t.sla_paused_at ASC
       LIMIT 15
    `, scopeParams);
    await decryptRows('tickets', pausedNow.rows);

    // Late this month — every SLA clock that breached since the 1st, one
    // row per clock, with how late it was (or still is). Answers "what
    // were we late delivering?".
    const mtdLate = await pool.query(`
      WITH late AS (
        SELECT t.id AS ticket_id, 'response' AS clock,
               t.sla_response_due_at AS due_at,
               t.sla_first_response_at AS met_at,
               EXTRACT(EPOCH FROM (COALESCE(t.sla_first_response_at, NOW()) - t.sla_response_due_at))::bigint AS late_seconds
          FROM tickets t
         WHERE t.sla_response_breached_at >= date_trunc('month', NOW()) ${tScope}
        UNION ALL
        SELECT t.id, 'resolve',
               t.sla_resolve_due_at,
               t.resolved_at,
               EXTRACT(EPOCH FROM (COALESCE(t.resolved_at, NOW()) - t.sla_resolve_due_at))::bigint
          FROM tickets t
         WHERE t.sla_resolve_breached_at >= date_trunc('month', NOW()) ${tScope}
      )
      SELECT ${ticketCols}, l.clock, l.due_at, l.met_at, l.late_seconds
        FROM late l
        JOIN tickets t ON t.id = l.ticket_id
        ${ticketJoins}
       ORDER BY (l.met_at IS NULL) DESC, l.late_seconds DESC NULLS LAST
       LIMIT 20
    `, scopeParams);
    await decryptRows('tickets', mtdLate.rows);

    // Per-vendor breakdown of in-flight vendor wait: live tickets paused
    // on a vendor right now, attributed to the FIRST vendor contact's
    // company (earliest added_at, tiebreaker by contact id). No vendor
    // contact → (unattributed), so the per-vendor sum reconciles with
    // the card total.
    const vendorWaitByVendor = await pool.query(`
      WITH ticket_vendor AS (
        SELECT t.id AS ticket_id,
               (SELECT c.company_id
                  FROM ticket_contacts tc
                  JOIN contacts c ON c.id = tc.contact_id
                  JOIN companies co ON co.id = c.company_id AND co.kind = 'vendor'
                 WHERE tc.ticket_id = t.id
                 ORDER BY tc.added_at ASC NULLS LAST, c.id ASC
                 LIMIT 1) AS vendor_company_id
          FROM tickets t
         WHERE 1=1 ${scopeWhere ? 'AND t.project_id = ANY($1)' : ''}
      )
      SELECT tv.vendor_company_id,
             co.name AS vendor_name,
             co.name_enc AS vendor_name_enc,
             SUM(GREATEST(0, EXTRACT(EPOCH FROM (NOW() - t.sla_paused_at)))::bigint)::bigint AS vendor_wait_seconds,
             COUNT(*)::int AS active_paused_tickets
        FROM tickets t
        JOIN ticket_vendor tv ON tv.ticket_id = t.id
        LEFT JOIN companies co ON co.id = tv.vendor_company_id
        LEFT JOIN statuses s ON s.kind = 'internal' AND s.name = t.internal_status
       WHERE 1=1 ${scopeWhere ? 'AND t.project_id = ANY($1)' : ''}
         AND ${live}
         AND t.sla_pause_kind = 'vendor' AND t.sla_paused_at IS NOT NULL
       GROUP BY tv.vendor_company_id, co.name, co.name_enc
       ORDER BY vendor_wait_seconds DESC
    `, scopeParams);
    // Decrypt company name column for standard-mode tenants. Vendor
    // names live on companies.name / name_enc; the row-level helper
    // expects the table key, so we pass the rows through with aliased
    // columns rewritten in place.
    for (const row of vendorWaitByVendor.rows) {
      if (row.vendor_name_enc && !row.vendor_name) {
        try {
          const { decrypt } = require('../services/crypto');
          row.vendor_name = await decrypt(row.vendor_name_enc, 'companies.name');
        } catch { /* leave null */ }
      }
      delete row.vendor_name_enc;
    }

    for (const row of pausedNow.rows) {
      if (row.vendor_name_enc && !row.vendor_name) {
        try {
          const { decrypt } = require('../services/crypto');
          row.vendor_name = await decrypt(row.vendor_name_enc, 'companies.name');
        } catch { /* leave null */ }
      }
      delete row.vendor_name_enc;
    }

    res.json({
      scope: accessible === null ? 'all' : 'project_member',
      live: counts.rows[0],
      paused_now: pausedNow.rows,
      mtd_late: mtdLate.rows,
      mtd_total: mtdTotal.rows[0],
      mtd_by_project: mtdByProject.rows,
      vendor_wait_by_vendor: vendorWaitByVendor.rows,
      at_risk: atRisk.rows,
      breached: breached.rows,
    });
  } catch (err) {
    console.error('sla dashboard:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/sla/time-in-status — aggregated time tickets have spent in
// each status, derived from audit_log status_change rows. Spans are
// (entered_at, next status_change OR NOW()). Initial status (before
// any change) isn't counted — keeps the SQL simple and the signal is
// still meaningful for chokepoint detection.
//
// Resolved-pending-close statuses (semantic_tag='resolved_pending_close')
// are excluded: tickets are *supposed* to sit there for the auto-close
// grace window, so counting that time as time-in-status would tag a
// healthy queue as a chokepoint. (Previously we tried to cap spans by
// joining t.resolved_at, but that column gets rewritten on reopens, so
// prior Resolved spans went uncapped and the bucket dominated the
// chart.)
//
// Query params:
//   project_id — restrict to one project (optional). Otherwise scoped
//                by member visibility same as /dashboard.
//   since      — ISO8601 lower bound for entered_at (optional).
//   until      — ISO8601 upper bound for entered_at (optional).
router.get('/time-in-status', requireAuth, async (req, res) => {
  try {
    if (req.session.user.role === 'Submitter') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const accessible = await getAccessibleProjectIds(req.session.user);
    if (accessible !== null && accessible.length === 0) {
      return res.json({ scope: 'project_member', rows: [] });
    }

    const params = [];
    const where = [
      `al.action = 'status_change'`,
      // Exclude resolved-pending-close statuses (Resolved sits 3 days
      // by design) and terminal statuses (Closed sits forever). Both
      // would dominate the chart for non-chokepoint reasons.
      `al.new_value NOT IN (
         SELECT name FROM statuses
         WHERE kind = 'internal'
           AND (semantic_tag = 'resolved_pending_close' OR is_terminal = TRUE)
       )`,
    ];
    // project_id may be a single value or comma-separated list. When
    // both the caller's accessible scope and a requested list are
    // present, intersect — caller can only narrow within what they're
    // allowed to see.
    const requested = String(req.query.project_id || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    let effective = null;
    if (accessible !== null && requested.length) {
      effective = requested.filter((id) => accessible.includes(id));
      if (effective.length === 0) return res.json({ scope: 'project_member', rows: [] });
    } else if (accessible !== null) {
      effective = accessible;
    } else if (requested.length) {
      effective = requested;
    }
    if (effective) {
      params.push(effective);
      where.push(`t.project_id = ANY($${params.length}::int[])`);
    }
    if (req.query.since) {
      params.push(req.query.since);
      where.push(`al.created_at >= $${params.length}`);
    }
    if (req.query.until) {
      params.push(req.query.until);
      where.push(`al.created_at < $${params.length}`);
    }

    const r = await pool.query(
      `WITH status_history AS (
         SELECT
           al.ticket_id,
           al.new_value AS status,
           al.created_at AS entered_at,
           LEAST(
             LEAD(al.created_at) OVER (PARTITION BY al.ticket_id ORDER BY al.created_at),
             NOW()
           ) AS left_at
         FROM audit_log al
         JOIN tickets t ON t.id = al.ticket_id
         WHERE ${where.join(' AND ')}
       )
       SELECT
         status,
         SUM(EXTRACT(EPOCH FROM (left_at - entered_at)))::bigint AS total_seconds,
         AVG(EXTRACT(EPOCH FROM (left_at - entered_at)))::bigint AS avg_seconds,
         COUNT(*)::int AS entries
       FROM status_history
       WHERE left_at IS NOT NULL AND left_at > entered_at
       GROUP BY status
       ORDER BY total_seconds DESC`,
      params
    );
    res.json({
      scope: accessible === null ? 'all' : 'project_member',
      rows: r.rows,
    });
  } catch (err) {
    console.error('sla time-in-status:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

module.exports = router;
