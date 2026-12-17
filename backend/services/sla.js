// SLA tracker — per-priority response + resolve targets, with project
// overrides, pause-on-blocker semantics, optional business-hours clock,
// and pre-breach warnings (A2/A3 additions).
//
// Conceptual model:
//   - sla_policies row picks the (response, resolve) target minutes for
//     a (priority, project) pair. Project-specific row beats org default.
//     Policy may also pin business_hours_id (24/7 when NULL) and a
//     warning_threshold_percent (0 disables warnings).
//   - Ticket gets sla_response_due_at / sla_resolve_due_at AND
//     sla_response_warn_at / sla_resolve_warn_at stamped on create.
//     Warn = due_at - (response_minutes * (100 - threshold) / 100).
//     When business hours apply, both due_at and warn_at are computed by
//     addBusinessMinutes so the clock skips nights / weekends.
//     The window is the ticket location's business hours when that
//     location has its own, else the policy's pinned one (policyForSla);
//     holidays on the window are skipped like weekends.
//   - sla_paused_at flips on for paused statuses; resume shifts all four
//     timestamps (due, warn × response, resolve) forward by elapsed pause
//     wall-clock duration. Pauses always count as wall-clock — once
//     paused, the clock is off regardless of business hours.
//   - tickWarnings() fires before tickBreaches() in the scheduler so a
//     ticket can warn → then breach on subsequent tick if still unfixed.

const { pool } = require('../db/pool');
const businessHours = require('./businessHours');

// Map semantic_tag → pause kind. awaiting_input is treated as vendor
// (the dominant case — waiting on external party). on_hold is internal
// (our team blocked itself: gathering info, scheduling, etc.). Admins
// who want different behavior can rename statuses; the tag set is
// fixed.
const PAUSE_KIND_BY_TAG = {
  awaiting_input: 'vendor',
  on_hold: 'internal',
};
const PAUSE_TAGS = new Set(Object.keys(PAUSE_KIND_BY_TAG));

// Look up the effective policy for a (priority, project_id) pair.
// Project-specific row beats org default. Returns the full row (incl.
// warning_threshold_percent + business_hours_id) or null when no policy
// is configured at all.
async function policyForTicket(client, priority, projectId) {
  const db = client || pool;
  if (projectId) {
    const r = await db.query(
      `SELECT * FROM sla_policies WHERE priority = $1 AND project_id = $2`,
      [priority, projectId]
    );
    if (r.rows[0]) return r.rows[0];
  }
  const def = await db.query(
    `SELECT * FROM sla_policies WHERE priority = $1 AND project_id IS NULL`,
    [priority]
  );
  return def.rows[0] || null;
}

// Compute warn_at given due_at, response/resolve minutes, threshold %.
// warn_at = due_at - ((100 - threshold) / 100) * targetMinutes (wall-clock).
// When business hours are set, this is close enough — exact "warn at
// X% of business minutes" would require running addBusinessMinutes
// backwards which isn't worth the complexity for an early-warning signal.
function warnAtFromDue(dueAt, targetMinutes, thresholdPercent) {
  if (!dueAt || !thresholdPercent || thresholdPercent <= 0 || thresholdPercent >= 100) return null;
  const remainingMinutes = targetMinutes * (100 - thresholdPercent) / 100;
  return new Date(dueAt.getTime() - remainingMinutes * 60_000);
}

// Fill tickets.location_id from the submitter's company membership when
// the create path didn't set one. Every create path (web, inbound, alert,
// schedule) funnels through applyPolicyOnCreate, so it lives here —
// per-location business hours need the site before the clock is set.
// A submitter in several companies takes their earliest membership.
async function stampLocation(client, ticketId) {
  const r = await client.query(
    `UPDATE tickets t
        SET location_id = (
              SELECT cm.location_id FROM company_members cm
               WHERE cm.user_id = t.submitted_by AND cm.location_id IS NOT NULL
               ORDER BY cm.added_at, cm.company_id LIMIT 1)
      WHERE t.id = $1 AND t.location_id IS NULL
      RETURNING location_id`,
    [ticketId]
  );
  if (r.rows[0]) return r.rows[0].location_id;
  const cur = await client.query(`SELECT location_id FROM tickets WHERE id = $1`, [ticketId]);
  return cur.rows[0]?.location_id || null;
}

// ─── Org-wide SLA rules (sla_settings) ──────────────────────────────────

const AGENT_ROLES = new Set(['Admin', 'Manager', 'Tech']);
const SETTINGS_DEFAULTS = {
  drop_resolve_when_due_date: false,
  drop_response_self_assigned: false,
  self_assigned_sources: [],
};

async function getSlaSettings(client) {
  const r = await (client || pool).query(
    `SELECT drop_resolve_when_due_date, drop_response_self_assigned, self_assigned_sources
       FROM sla_settings WHERE id = 1`
  ).catch(() => ({ rows: [] }));
  return { ...SETTINGS_DEFAULTS, ...(r.rows[0] || {}) };
}

// Which SLA clocks a ticket skips under the org rules. Pure, for tests.
//  - Resolve: dropped while the ticket has a due date (the due date is the
//    target instead), when drop_resolve_when_due_date is on.
//  - Response: dropped when an agent created the ticket and assigned it
//    to themselves (they've already responded, e.g. on the phone), when
//    drop_response_self_assigned is on, limited to self_assigned_sources
//    if any are listed.
function slaDrops(settings, ticket, creatorRole) {
  const s = { ...SETTINGS_DEFAULTS, ...(settings || {}) };
  const sources = s.self_assigned_sources || [];
  const dropResponse = !!(
    s.drop_response_self_assigned
    && ticket.created_by
    && ticket.assigned_to
    && Number(ticket.created_by) === Number(ticket.assigned_to)
    && AGENT_ROLES.has(creatorRole)
    && (!sources.length || sources.includes(ticket.source))
  );
  const dropResolve = !!(s.drop_resolve_when_due_date && ticket.due_at);
  return { dropResponse, dropResolve };
}

async function ticketForRules(client, ticketId) {
  const r = await client.query(
    `SELECT t.created_by, t.assigned_to, t.source, t.due_at, u.role AS creator_role
       FROM tickets t LEFT JOIN users u ON u.id = t.created_by
      WHERE t.id = $1`,
    [ticketId]
  );
  return r.rows[0] || {};
}

// Stamp due-at + warn-at on a fresh ticket. Should be called from the
// same transaction as the INSERT. Applies the org SLA rules (slaDrops):
// a dropped clock gets no due / warn time, so warnings and breaches
// never fire for it.
// Clear every SLA clock on a ticket (used when it lands in a
// project-management project).
async function clearSla(db, ticketId) {
  await db.query(
    `UPDATE tickets
        SET sla_response_due_at = NULL, sla_resolve_due_at = NULL,
            sla_response_warn_at = NULL, sla_resolve_warn_at = NULL,
            sla_response_warned = FALSE, sla_resolve_warned = FALSE,
            sla_response_breached = FALSE, sla_resolve_breached = FALSE
      WHERE id = $1`,
    [ticketId]
  );
}

// Project-management projects run without SLA clocks (planned work has
// start / due dates instead), so they never get response / resolve times.
async function slaOffForProject(db, projectId) {
  if (!projectId) return false;
  const r = await db.query('SELECT project_management FROM projects WHERE id = $1', [projectId]);
  return r.rows[0]?.project_management === true;
}

async function applyPolicyOnCreate(client, { ticketId, priority, projectId, createdAt }) {
  const locationId = await stampLocation(client, ticketId);
  if (await slaOffForProject(client, projectId)) return;
  const policy = await policyForTicket(client, priority, projectId);
  if (!policy) return;
  const bh = await businessHours.policyForSla(client, policy, locationId);
  const base = createdAt ? new Date(createdAt) : new Date();
  const t = await ticketForRules(client, ticketId);
  const { dropResponse, dropResolve } = slaDrops(await getSlaSettings(client), t, t.creator_role);
  const responseDue = dropResponse ? null : businessHours.addBusinessMinutes(base, policy.response_target_minutes, bh);
  const resolveDue = dropResolve ? null : businessHours.addBusinessMinutes(base, policy.resolve_target_minutes, bh);
  const threshold = policy.warning_threshold_percent ?? 80;
  const responseWarn = warnAtFromDue(responseDue, policy.response_target_minutes, threshold);
  const resolveWarn = warnAtFromDue(resolveDue, policy.resolve_target_minutes, threshold);
  await client.query(
    `UPDATE tickets
        SET sla_response_due_at  = $1,
            sla_resolve_due_at   = $2,
            sla_response_warn_at = $3,
            sla_resolve_warn_at  = $4
      WHERE id = $5`,
    [responseDue, resolveDue, responseWarn, resolveWarn, ticketId]
  );
}

// Re-apply the due-date rule after a ticket's due date is set or cleared.
// With drop_resolve_when_due_date on: a due date clears the resolve SLA
// (due / warn times and any warned / breached flags); clearing the due
// date puts the resolve SLA back, measured from the ticket's creation the
// way it was first stamped (time spent paused isn't added back). No-op
// when the rule is off or the ticket is already resolved.
async function applyDueDateRule(client, ticketId) {
  const db = client || pool;
  const settings = await getSlaSettings(db);
  if (!settings.drop_resolve_when_due_date) return { changed: false };
  const r = await db.query(
    `SELECT id, due_at, resolved_at, created_at, effective_priority, project_id, location_id,
            sla_resolve_due_at
       FROM tickets WHERE id = $1`,
    [ticketId]
  );
  const t = r.rows[0];
  if (!t || t.resolved_at) return { changed: false };
  if (t.due_at) {
    if (t.sla_resolve_due_at == null) return { changed: false };
    await db.query(
      `UPDATE tickets
          SET sla_resolve_due_at = NULL, sla_resolve_warn_at = NULL,
              sla_resolve_warned = FALSE, sla_resolve_warned_at = NULL,
              sla_resolve_breached = FALSE, sla_resolve_breached_at = NULL
        WHERE id = $1`,
      [ticketId]
    );
    return { changed: true, resolve: 'dropped' };
  }
  if (t.sla_resolve_due_at != null) return { changed: false };
  if (await slaOffForProject(db, t.project_id)) return { changed: false };
  const policy = await policyForTicket(db, t.effective_priority, t.project_id);
  if (!policy) return { changed: false };
  const bh = await businessHours.policyForSla(db, policy, t.location_id);
  const due = businessHours.addBusinessMinutes(new Date(t.created_at), policy.resolve_target_minutes, bh);
  const warn = warnAtFromDue(due, policy.resolve_target_minutes, policy.warning_threshold_percent ?? 80);
  await db.query(
    `UPDATE tickets SET sla_resolve_due_at = $1, sla_resolve_warn_at = $2 WHERE id = $3`,
    [due, warn, ticketId]
  );
  return { changed: true, resolve: 'restored' };
}

// Returns null when the status isn't a pause status; otherwise returns
// the pause kind ('vendor' | 'internal') so callers can split the
// resulting wait time on the right counter.
async function pauseKindForStatus(client, statusName) {
  if (!statusName) return null;
  const r = await (client || pool).query(
    `SELECT semantic_tag FROM statuses WHERE name = $1 LIMIT 1`,
    [statusName]
  );
  const tag = r.rows[0]?.semantic_tag;
  return PAUSE_KIND_BY_TAG[tag] || null;
}

async function pauseSla(client, ticketId, kind = 'vendor') {
  await (client || pool).query(
    `UPDATE tickets
        SET sla_paused_at = NOW(),
            sla_pause_kind = $2
      WHERE id = $1 AND sla_paused_at IS NULL`,
    [ticketId, kind]
  );
}

// Resume: shift all four timestamps forward by wall-clock pause
// duration, AND increment either sla_vendor_wait_seconds or
// sla_internal_hold_seconds based on the kind stamped at pause time.
// sla_paused_seconds is still maintained as the total so legacy
// readers don't break.
async function resumeSla(client, ticketId) {
  await (client || pool).query(
    `UPDATE tickets
        SET sla_paused_seconds = sla_paused_seconds + GREATEST(0, EXTRACT(EPOCH FROM (NOW() - sla_paused_at))::int),
            sla_vendor_wait_seconds = sla_vendor_wait_seconds
              + CASE WHEN sla_pause_kind = 'vendor'
                     THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - sla_paused_at))::int)
                     ELSE 0 END,
            sla_internal_hold_seconds = sla_internal_hold_seconds
              + CASE WHEN sla_pause_kind = 'internal'
                     THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - sla_paused_at))::int)
                     ELSE 0 END,
            sla_response_due_at  = sla_response_due_at  + (NOW() - sla_paused_at),
            sla_resolve_due_at   = sla_resolve_due_at   + (NOW() - sla_paused_at),
            sla_response_warn_at = sla_response_warn_at + (NOW() - sla_paused_at),
            sla_resolve_warn_at  = sla_resolve_warn_at  + (NOW() - sla_paused_at),
            sla_paused_at = NULL,
            sla_pause_kind = NULL
      WHERE id = $1 AND sla_paused_at IS NOT NULL`,
    [ticketId]
  );
}

async function onStatusChange(client, { ticketId, oldStatus, newStatus }) {
  const oldKind = await pauseKindForStatus(client, oldStatus);
  const newKind = await pauseKindForStatus(client, newStatus);
  if (!oldKind && newKind) {
    await pauseSla(client, ticketId, newKind);
  } else if (oldKind && !newKind) {
    await resumeSla(client, ticketId);
  } else if (oldKind && newKind && oldKind !== newKind) {
    // Kind changed mid-pause (rare but legal — e.g. moving from
    // awaiting_input → on_hold). Close the old kind, open the new.
    await resumeSla(client, ticketId);
    await pauseSla(client, ticketId, newKind);
  }
}

async function markResponded(client, ticketId) {
  await (client || pool).query(
    `UPDATE tickets
        SET sla_first_response_at = NOW()
      WHERE id = $1 AND sla_first_response_at IS NULL`,
    [ticketId]
  );
}

// Pre-breach warning sweep — fires BEFORE tickBreaches each cycle so a
// ticket can warn first, then breach on a later tick if unresolved.
async function tickWarnings() {
  let responseWarned = 0;
  let resolveWarned = 0;

  // Terminal-status guard: a ticket in a status flagged is_terminal=true
  // (Closed, etc.) is done — its SLA clocks should never fire warn /
  // breach notifications even if resolved_at somehow got skipped. This
  // is defense-in-depth on top of routes/tickets.js stamping resolved_at
  // on terminal transitions.
  const NOT_TERMINAL = `NOT EXISTS (
    SELECT 1 FROM statuses s
     WHERE s.kind = 'internal'
       AND s.name = tickets.internal_status
       AND s.is_terminal = TRUE
  )`;

  // Response warn/breach must also bail when resolved_at is stamped.
  // The "Resolved" status (semantic_tag=resolved_pending_close) is the
  // grace-period state before auto-close fires; is_terminal stays FALSE
  // so the autoClose worker can act on it. Without this extra guard a
  // ticket that resolved before anyone manually replied keeps tripping
  // the response timer every minute during the grace window — exactly
  // the spurious breach reported on INC-0099 (transient ping spike that
  // recovered on its own).
  const respWarn = await pool.query(
    `UPDATE tickets
        SET sla_response_warned = TRUE,
            sla_response_warned_at = NOW()
      WHERE sla_response_warn_at IS NOT NULL
        AND sla_response_warn_at <= NOW()
        AND sla_first_response_at IS NULL
        AND sla_response_breached = FALSE
        AND sla_paused_at IS NULL
        AND sla_response_warned = FALSE
        AND resolved_at IS NULL
        AND ${NOT_TERMINAL}
      RETURNING id, internal_ref, title, title_enc, project_id, assigned_to, sla_response_due_at`
  );
  responseWarned = respWarn.rowCount;

  const resWarn = await pool.query(
    `UPDATE tickets
        SET sla_resolve_warned = TRUE,
            sla_resolve_warned_at = NOW()
      WHERE sla_resolve_warn_at IS NOT NULL
        AND sla_resolve_warn_at <= NOW()
        AND resolved_at IS NULL
        AND sla_resolve_breached = FALSE
        AND sla_paused_at IS NULL
        AND sla_resolve_warned = FALSE
        AND ${NOT_TERMINAL}
      RETURNING id, internal_ref, title, title_enc, project_id, assigned_to, sla_resolve_due_at`
  );
  resolveWarned = resWarn.rowCount;

  if (responseWarned || resolveWarned) {
    const fanoutSlaWarning = require('./notificationFanout').fanoutSlaWarning;
    if (typeof fanoutSlaWarning === 'function') {
      for (const row of respWarn.rows) {
        await fanoutSlaWarning(pool, { ticket: row, kind: 'response' }).catch(err =>
          console.error('sla warning fanout (response) failed:', err.message));
      }
      for (const row of resWarn.rows) {
        await fanoutSlaWarning(pool, { ticket: row, kind: 'resolve' }).catch(err =>
          console.error('sla warning fanout (resolve) failed:', err.message));
      }
    }
    const slaWebhooks = require('./slaWebhooks');
    for (const row of respWarn.rows) await slaWebhooks.dispatch('warning_response', row.id);
    for (const row of resWarn.rows) await slaWebhooks.dispatch('warning_resolve', row.id);
  }
  return { response_warned: responseWarned, resolve_warned: resolveWarned };
}

async function tickBreaches() {
  let respondedBreached = 0;
  let resolveBreached = 0;
  // See tickWarnings for the NOT_TERMINAL rationale.
  const NOT_TERMINAL = `NOT EXISTS (
    SELECT 1 FROM statuses s
     WHERE s.kind = 'internal'
       AND s.name = tickets.internal_status
       AND s.is_terminal = TRUE
  )`;
  // resolved_at guard: see tickWarnings. A ticket sitting in the
  // Resolved grace state (not yet terminal) must not trip the response
  // breach — the issue is already done, response is moot.
  const respDue = await pool.query(
    `UPDATE tickets
        SET sla_response_breached = TRUE,
            sla_response_breached_at = NOW()
      WHERE sla_response_due_at IS NOT NULL
        AND sla_response_due_at < NOW()
        AND sla_first_response_at IS NULL
        AND sla_paused_at IS NULL
        AND sla_response_breached = FALSE
        AND resolved_at IS NULL
        AND ${NOT_TERMINAL}
      RETURNING id, internal_ref, title, title_enc, project_id, assigned_to`
  );
  respondedBreached = respDue.rowCount;
  const resDue = await pool.query(
    `UPDATE tickets
        SET sla_resolve_breached = TRUE,
            sla_resolve_breached_at = NOW()
      WHERE sla_resolve_due_at IS NOT NULL
        AND sla_resolve_due_at < NOW()
        AND resolved_at IS NULL
        AND sla_paused_at IS NULL
        AND sla_resolve_breached = FALSE
        AND ${NOT_TERMINAL}
      RETURNING id, internal_ref, title, title_enc, project_id, assigned_to`
  );
  resolveBreached = resDue.rowCount;

  if (respondedBreached || resolveBreached) {
    const fanoutSlaBreach = require('./notificationFanout').fanoutSlaBreach;
    if (typeof fanoutSlaBreach === 'function') {
      for (const row of respDue.rows) {
        await fanoutSlaBreach(pool, { ticket: row, kind: 'response' }).catch(err =>
          console.error('sla breach fanout (response) failed:', err.message));
      }
      for (const row of resDue.rows) {
        await fanoutSlaBreach(pool, { ticket: row, kind: 'resolve' }).catch(err =>
          console.error('sla breach fanout (resolve) failed:', err.message));
      }
    }
    const slaWebhooks = require('./slaWebhooks');
    for (const row of respDue.rows) await slaWebhooks.dispatch('breach_response', row.id);
    for (const row of resDue.rows) await slaWebhooks.dispatch('breach_resolve', row.id);
  }

  await pool.query(
    `UPDATE system_jobs
        SET last_run_at = NOW(), last_status = 'ok',
            metadata = jsonb_build_object('response_breached', $1::int, 'resolve_breached', $2::int)
      WHERE name = 'sla_breach_check'`,
    [respondedBreached, resolveBreached]
  ).catch(() => {});

  return { response_breached: respondedBreached, resolve_breached: resolveBreached };
}

// Single combined tick: warnings first, then breaches, then
// escalations. Each phase isolates errors so a downstream failure
// doesn't block the upstream sweep.
async function tickSla() {
  const warnSummary = await tickWarnings().catch(err => {
    console.error('sla warning tick error:', err.message);
    return null;
  });
  const breachSummary = await tickBreaches().catch(err => {
    console.error('sla breach tick error:', err.message);
    return null;
  });
  const escalations = require('./escalations');
  const escalationSummary = await escalations.tickEscalations().catch(err => {
    console.error('sla escalation tick error:', err.message);
    return null;
  });
  // Close PagerDuty incidents for tickets resolved since they paged.
  const webhookSummary = await require('./slaWebhooks').resolveSweep().catch(err => {
    console.error('sla webhook resolve sweep error:', err.message);
    return null;
  });
  return { warnings: warnSummary, breaches: breachSummary, escalations: escalationSummary, webhooks: webhookSummary };
}

let _interval = null;
function startScheduler() {
  if (_interval) return;
  _interval = setInterval(() => {
    tickSla().catch(err => console.error('sla tick error:', err.message));
  }, 5 * 60 * 1000);
  tickSla().catch(() => {});
}

module.exports = {
  slaOffForProject, clearSla,
  policyForTicket,
  applyPolicyOnCreate,
  applyDueDateRule,
  getSlaSettings,
  slaDrops,
  pauseSla,
  resumeSla,
  onStatusChange,
  markResponded,
  tickWarnings,
  tickBreaches,
  tickSla,
  startScheduler,
};
