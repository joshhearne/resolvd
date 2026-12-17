const express = require('express');
const { pool, transaction } = require('../db/pool');
const { nextInternalRef, computePriority } = require('../db/schema');
const { requireAuth, requireRole } = require('../middleware/auth');
const { numericId } = require('../middleware/params');
const {
  fanoutStatusChange,
  fanoutPendingReview,
  fanoutAssignment,
  fanoutNewComment,
  fanoutMention,
  fanoutNewTicket,
  fanoutFollowerAdded,
} = require('../services/notificationFanout');
const { getRestrictionDefaults, effectiveFlag } = require('../services/restrictions');
const { resolveMentions } = require('../services/mentions');
const sla = require('../services/sla');
const { MANUAL_SOURCE_KEYS, isSource, TICKET_SOURCES } = require('../services/ticketSources');
const assignmentPolicies = require('../services/assignmentPolicies');
const { getMode, buildWritePatch, decryptRow, decryptRows } = require('../services/fields');
const blindIndex = require('../services/blindIndex');
const { logSupportRead } = require('../middleware/supportAccess');
const { sendVendorEmail } = require('../services/vendorOutbound');
const { auditLog, systemComment, isProjectHandler, isProjectManager, isAssignable } = require('../services/ticketHelpers');
const deps = require('../services/dependencies');
const schedule = require('../services/schedule');
const projectStatuses = require('../services/projectStatuses');
const workstreams = require('../services/workstreams');
const matrix = require('../services/priorityMatrix');
const vendorSupport = require('../services/vendorSupport');
const ticketCustomFields = require('../services/ticketCustomFields');
const { getTicketScope, scopeClause, canViewTicket } = require('../services/ticketVisibility');

const router = express.Router();

// Error carrying an HTTP status. Thrown from inside transaction callbacks
// so the transaction ROLLs BACK and the outer catch responds once.
function httpError(status, message) {
  return Object.assign(new Error(message), { httpStatus: status });
}

// Aliases used in JOIN result rows so decryptRow can also recover ciphertext
// stored under aliased column names (`bt.title AS blocking_ticket_title`).
const TICKET_JOIN_ALIASES = {
  blocking_ticket_title: 'tickets.title',
};

// Strip ai_* fields from a ticket row when the viewer isn't allowed
// to see them. Author + Admins/Managers always see; otherwise the
// branding audience setting + per-row publish_consent control. Vendors
// (external) never reach this code path; defensive check kept for
// safety.
async function stripAiMetadataIfHidden(viewer, row) {
  if (!row || !row.ai_provider) return;
  const isPriv = ['Admin', 'Manager'].includes(viewer.role);
  const isAuthor = row.submitted_by === viewer.id;
  let visible = isPriv || isAuthor;
  if (!visible) {
    try {
      const aiSettings = await require('../services/aiSettings').getSettings();
      if (aiSettings.disclosure_audience === 'all_users') visible = true;
    } catch {}
  }
  if (!visible && row.ai_publish_consent === true) visible = true;
  if (!visible) {
    row.ai_provider = null;
    row.ai_model = null;
    row.ai_input_tokens = null;
    row.ai_output_tokens = null;
    row.ai_tone = null;
    row.ai_verbosity = null;
    row.ai_eli5 = null;
    row.ai_project_context_used = null;
  }
}

// GET /api/tickets/counts
router.get('/counts', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const { project_id } = req.query;

    const where = [];
    const params = [];
    let p = 1;

    // Project filter (optional narrow) + visibility scope. The scope
    // clause limits non-Admin/Manager callers to full-visibility projects
    // plus their own / followed tickets (Submitters: own + followed only).
    if (project_id) {
      where.push(`t.project_id = $${p++}`);
      params.push(Number(project_id));
    }
    const scope = await getTicketScope(user);
    if (!scope.unrestricted) {
      const c = scopeClause(scope, 't', p);
      where.push(c.sql);
      params.push(...c.params);
      p += c.params.length;
    }

    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const result = await pool.query(`
      SELECT
        COUNT(*)::int as total,
        SUM(CASE WHEN internal_status != 'Closed' THEN 1 ELSE 0 END)::int as active,
        SUM(CASE WHEN internal_status = 'Open' THEN 1 ELSE 0 END)::int as open,
        SUM(CASE WHEN internal_status = 'In Progress' THEN 1 ELSE 0 END)::int as in_progress,
        SUM(CASE WHEN internal_status = 'Awaiting Input' THEN 1 ELSE 0 END)::int as awaiting_mot,
        SUM(CASE WHEN internal_status = 'Pending Review' THEN 1 ELSE 0 END)::int as pending_review,
        SUM(CASE WHEN internal_status = 'Reopened' THEN 1 ELSE 0 END)::int as reopened,
        SUM(CASE WHEN internal_status = 'Closed' THEN 1 ELSE 0 END)::int as closed,
        SUM(CASE WHEN flagged_for_review = TRUE AND internal_status != 'Closed' THEN 1 ELSE 0 END)::int as flagged,
        SUM(CASE WHEN effective_priority = 1 AND internal_status != 'Closed' THEN 1 ELSE 0 END)::int as p1,
        SUM(CASE WHEN effective_priority = 2 AND internal_status != 'Closed' THEN 1 ELSE 0 END)::int as p2,
        SUM(CASE WHEN external_status = 'Unacknowledged' AND internal_status != 'Closed' THEN 1 ELSE 0 END)::int as external_unacked,
        SUM(CASE WHEN external_status = 'Resolved' AND internal_status != 'Closed' THEN 1 ELSE 0 END)::int as external_resolved,
        SUM(CASE WHEN blocker_type = 'internal_input' AND internal_status != 'Closed' THEN 1 ELSE 0 END)::int as internal_blocker
      FROM tickets t
      ${whereClause}
    `, params);

    const row = result.rows[0];
    const out = {};
    for (const k of Object.keys(row)) out[k] = row[k] ?? 0;
    res.json(out);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/tickets/sources — the ticket source list (key, label, manual).
router.get('/sources', requireAuth, (req, res) => {
  res.json(TICKET_SOURCES);
});

// GET /api/tickets
router.get('/', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const {
      project_id, internal_status, external_status, effective_priority,
      blocker_type, assigned_to, flagged_for_review, q, exclude_closed,
      has_fix, linked_article,
      sort_by = 'updated_at', sort_dir = 'desc',
      page = 1, limit = 50
    } = req.query;

    const where = [];
    const params = [];
    let p = 1;

    // Project filter. `project_id` may be a single id (legacy) or a
    // comma-separated list (matches the dashboard filter shape). It only
    // ever narrows: the visibility scope below is ANDed on top, so a
    // non-Admin can never widen past what they're allowed to see.
    const requestedProjectIds = project_id
      ? String(project_id)
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n) && n > 0)
      : [];
    if (requestedProjectIds.length) {
      where.push(`t.project_id = ANY($${p++}::int[])`);
      params.push(requestedProjectIds);
    }
    // Visibility scope (#101): Admin/Manager unrestricted; others see
    // full-visibility projects + own + followed. Submitter-scoped users
    // therefore get only their own submissions and followed tickets.
    const scope = await getTicketScope(user);
    if (!scope.unrestricted) {
      const c = scopeClause(scope, 't', p);
      where.push(c.sql);
      params.push(...c.params);
      p += c.params.length;
    }
    // Source facet — ?source=phone or ?source=phone,sms (unknown keys ignored).
    if (req.query.source) {
      const sources = String(req.query.source).split(',').map((v) => v.trim()).filter(isSource);
      if (sources.length) {
        where.push(`t.source = ANY($${p++}::text[])`);
        params.push(sources);
      }
    }
    // "Followed" facet — tickets the caller follows.
    if (req.query.following === '1' || req.query.following === 'true') {
      where.push(`EXISTS (SELECT 1 FROM ticket_followers tf_me WHERE tf_me.ticket_id = t.id AND tf_me.user_id = $${p++})`);
      params.push(user.id);
    }
    // "Mine" facet — tickets the caller submitted.
    if (req.query.submitted_by === 'me') {
      where.push(`t.submitted_by = $${p++}`);
      params.push(user.id);
    }

    // Search: under encrypted mode the title ciphertext is opaque to ILIKE.
    // Use the title_blind_idx HMAC array for word-equality candidate match,
    // then post-filter the decrypted rows for the actual substring match.
    let postFilterTerm = null;
    if (q && q.trim()) {
      const term = `%${q.trim()}%`;
      const mode = await getMode(pool);
      if (mode === 'off') {
        where.push(`(t.title ILIKE $${p} OR t.internal_ref ILIKE $${p+1} OR t.description ILIKE $${p+2} OR t.external_ticket_ref ILIKE $${p+3} OR t.legacy_ref ILIKE $${p+4})`);
        params.push(term, term, term, term, term);
        p += 5;
      } else {
        const tokenHashes = blindIndex.hashQuery(q);
        const titleClause = tokenHashes.length
          ? `t.title_blind_idx && $${p++}::text[]`
          : null;
        if (tokenHashes.length) params.push(tokenHashes);
        const refClauses = [`t.internal_ref ILIKE $${p++}`, `t.external_ticket_ref ILIKE $${p++}`, `t.legacy_ref ILIKE $${p++}`];
        params.push(term, term, term);
        const clauses = titleClause ? [titleClause, ...refClauses] : refClauses;
        where.push(`(${clauses.join(' OR ')})`);
        postFilterTerm = q.trim().toLowerCase();
      }
    }
    // internal_status / external_status accept a single value (legacy)
    // or a comma-separated list (matches dashboard filter shape).
    if (internal_status) {
      const list = String(internal_status).split(',').map((s) => s.trim()).filter(Boolean);
      if (list.length === 1) {
        where.push(`t.internal_status = $${p++}`); params.push(list[0]);
      } else {
        where.push(`t.internal_status = ANY($${p++}::text[])`); params.push(list);
      }
    }
    if (external_status) {
      const list = String(external_status).split(',').map((s) => s.trim()).filter(Boolean);
      if (list.length === 1) {
        where.push(`t.external_status = $${p++}`); params.push(list[0]);
      } else {
        where.push(`t.external_status = ANY($${p++}::text[])`); params.push(list);
      }
    }
    if (effective_priority) {
      const list = String(effective_priority).split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
      if (list.length === 1) {
        where.push(`t.effective_priority = $${p++}`); params.push(list[0]);
      } else if (list.length > 1) {
        where.push(`t.effective_priority = ANY($${p++}::int[])`); params.push(list);
      }
    }
    if (blocker_type) { where.push(`t.blocker_type = $${p++}`); params.push(blocker_type); }
    if (assigned_to) {
      // `me` sentinel resolves server-side so the URL stays user-agnostic
      // (saved view portability + bookmarkability).
      const id = assigned_to === 'me' ? user.id : Number(assigned_to);
      if (Number.isFinite(id)) {
        where.push(`t.assigned_to = $${p++}`); params.push(id);
      }
    }
    // Dashboard-style since filter — limits to tickets created in window.
    if (req.query.since) {
      const d = new Date(String(req.query.since));
      if (!Number.isNaN(d.getTime())) {
        where.push(`t.created_at >= $${p++}`); params.push(d.toISOString());
      }
    }
    if (flagged_for_review !== undefined && flagged_for_review !== '') {
      where.push(`t.flagged_for_review = $${p++}`);
      params.push(flagged_for_review === 'true');
    }
    if (exclude_closed === '1') { where.push(`t.internal_status != 'Closed'`); }
    // "active" = non-terminal AND not in the resolved grace window. Matches the
    // dashboard Priority Distribution (Active Tickets) so its bars can link to
    // the exact set.
    const liveExists = `EXISTS (SELECT 1 FROM statuses s
      WHERE s.kind='internal' AND s.name = t.internal_status
        AND s.is_terminal IS NOT TRUE
        AND COALESCE(s.semantic_tag,'') <> 'resolved_pending_close')`;
    if (req.query.active === '1') { where.push(liveExists); }
    // SLA facets — mirror the dashboard SLA card definitions so each card links
    // straight to its tickets. open/breached are scoped to live tickets (so
    // done tickets that never recorded a first response don't leak in);
    // mtd_* are historical (a ticket that breached this month then closed
    // still counts toward the month-to-date number).
    if (req.query.sla === 'open' || req.query.sla === 'breached') {
      where.push(liveExists);
      if (req.query.sla === 'open') {
        where.push(`(
          (t.sla_response_due_at IS NOT NULL AND t.sla_first_response_at IS NULL AND t.sla_response_breached = FALSE)
          OR (t.sla_resolve_due_at IS NOT NULL AND t.resolved_at IS NULL AND t.sla_resolve_breached = FALSE)
        )`);
      } else {
        where.push(`(
          (t.sla_response_breached = TRUE AND t.sla_first_response_at IS NULL)
          OR (t.sla_resolve_breached = TRUE AND t.resolved_at IS NULL)
        )`);
      }
    } else if (req.query.sla === 'mtd_response') {
      where.push(`t.sla_response_breached_at IS NOT NULL AND t.sla_response_breached_at >= date_trunc('month', NOW())`);
    } else if (req.query.sla === 'mtd_resolve') {
      where.push(`t.sla_resolve_breached_at IS NOT NULL AND t.sla_resolve_breached_at >= date_trunc('month', NOW())`);
    }
    // "Has fix applied" — resolution_summary set OR at least one KB
    // link. Driven by the ticket-list facet of the KB linking feature.
    if (has_fix === '1' || has_fix === 'true') {
      where.push(`(
        t.resolution_summary IS NOT NULL
        OR t.resolution_summary_enc IS NOT NULL
        OR EXISTS (SELECT 1 FROM ticket_kb_links l WHERE l.ticket_id = t.id)
      )`);
    } else if (has_fix === '0' || has_fix === 'false') {
      where.push(`(
        t.resolution_summary IS NULL
        AND t.resolution_summary_enc IS NULL
        AND NOT EXISTS (SELECT 1 FROM ticket_kb_links l WHERE l.ticket_id = t.id)
      )`);
    }
    // Drill from the KB article page: only tickets that link this article.
    if (linked_article) {
      where.push(`EXISTS (
        SELECT 1 FROM ticket_kb_links l
         WHERE l.ticket_id = t.id AND l.article_id = $${p++}
      )`);
      params.push(Number(linked_article));
    }

    const allowed_sorts = ['created_at', 'updated_at', 'effective_priority', 'internal_ref'];
    const col = allowed_sorts.includes(sort_by) ? sort_by : 'updated_at';
    const dir = sort_dir === 'asc' ? 'ASC' : 'DESC';
    // When sorting by priority, P1 should always surface above P5 with
    // recent activity. Add updated_at DESC as the secondary key so two
    // P1 rows don't return in arbitrary order.
    const tieBreaker = col === 'effective_priority' ? ', t.updated_at DESC' : '';
    const offset = (Number(page) - 1) * Number(limit);
    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const tickets = await pool.query(`
      SELECT t.*,
        proj.name as project_name, proj.prefix as project_prefix,
        sub.display_name as submitted_by_name,
        asgn.display_name as assigned_to_name,
        bt.internal_ref as blocking_ticket_ref,
        bt.title as blocking_ticket_title,
        bt.title_enc as blocking_ticket_title_enc,
        (
          t.resolution_summary IS NOT NULL
          OR t.resolution_summary_enc IS NOT NULL
          OR EXISTS (SELECT 1 FROM ticket_kb_links l WHERE l.ticket_id = t.id)
        ) AS has_fix
      FROM tickets t
      LEFT JOIN projects proj ON t.project_id = proj.id
      LEFT JOIN users sub ON t.submitted_by = sub.id
      LEFT JOIN users asgn ON t.assigned_to = asgn.id
      LEFT JOIN tickets bt ON t.blocked_by_ticket = bt.id
      ${whereClause}
      ORDER BY t.${col} ${dir}${tieBreaker}
      LIMIT $${p} OFFSET $${p+1}
    `, [...params, Number(limit), offset]);

    const total = await pool.query(`SELECT COUNT(*) as cnt FROM tickets t ${whereClause}`, params);

    await decryptRows('tickets', tickets.rows, { aliases: TICKET_JOIN_ALIASES });

    let outRows = tickets.rows;
    let outTotal = parseInt(total.rows[0].cnt, 10);
    if (postFilterTerm) {
      outRows = outRows.filter(r =>
        (r.title && r.title.toLowerCase().includes(postFilterTerm)) ||
        (r.description && r.description.toLowerCase().includes(postFilterTerm)) ||
        (r.internal_ref && r.internal_ref.toLowerCase().includes(postFilterTerm)) ||
        (r.external_ticket_ref && r.external_ticket_ref.toLowerCase().includes(postFilterTerm)) ||
        (r.legacy_ref && r.legacy_ref.toLowerCase().includes(postFilterTerm))
      );
      // Total in encrypted mode is approximate — the filter is partly
      // post-fetch, so we report the visible count rather than recompute.
      outTotal = outRows.length;
    }

    res.json({
      tickets: outRows,
      total: outTotal,
      page: Number(page),
      limit: Number(limit),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tickets
router.post('/', requireAuth, requireRole('Admin', 'Manager', 'Tech', 'Submitter'), async (req, res) => {
  try {
    const user = req.session.user;
    const { project_id, title, description, impact = 2, urgency = 2, external_ticket_ref, assigned_to, contact_ids, submitted_by, form_id, custom_fields, follower_ids, exclude_follower_ids, source, due_at, start_at, impact_level, urgency_level, priority_override, estimate_value, estimate_unit, workstream_id } = req.body;

    if (!project_id) return res.status(400).json({ error: 'project_id required' });
    if (!title) return res.status(400).json({ error: 'Title required' });

    // Source + due date are agent-set. Submitters always file as 'web'
    // with no due date; an agent logging a call / SMS / chat picks it.
    const isAgentFiler = ['Admin', 'Manager', 'Tech'].includes(user.role);
    let ticketSource = 'web';
    if (isAgentFiler && source != null && source !== '') {
      if (!MANUAL_SOURCE_KEYS.includes(source)) {
        return res.status(400).json({ error: `source must be one of ${MANUAL_SOURCE_KEYS.join(', ')}` });
      }
      ticketSource = source;
    }
    let ticketDueAt = null;
    if (isAgentFiler && due_at != null && due_at !== '') {
      const d = new Date(due_at);
      if (isNaN(d.getTime())) return res.status(400).json({ error: 'due_at must be a date/time' });
      ticketDueAt = d.toISOString();
    }
    // Planned start (project management): agent-set, any date.
    let ticketStartAt = null;
    if (isAgentFiler && start_at != null && start_at !== '') {
      const d = new Date(start_at);
      if (isNaN(d.getTime())) return res.status(400).json({ error: 'start_at must be a date/time' });
      ticketStartAt = d.toISOString();
    }
    if (ticketStartAt && ticketDueAt && ticketStartAt > ticketDueAt) {
      return res.status(400).json({ error: 'The start date is after the due date' });
    }

    // Verify project exists and is active
    const proj = await pool.query(
      "SELECT id, default_assignee_id, restrict_followers_to_members, project_management, estimate_default_unit, workstreams_enabled FROM projects WHERE id = $1 AND status = 'active'",
      [project_id]
    );
    if (!proj.rows[0]) return res.status(404).json({ error: 'Project not found or archived' });
    const isPlanned = proj.rows[0].project_management === true;

    // Workstreams: when the project numbers work by workstream, a new
    // ticket picks one and is numbered from it (PLAN-A001).
    let ws = null;
    if (isPlanned && proj.rows[0].workstreams_enabled) {
      if (workstream_id == null || workstream_id === '') {
        return res.status(400).json({ error: 'Pick a workstream for this ticket' });
      }
      try {
        ws = await workstreams.resolve(pool, Number(project_id), workstream_id);
      } catch (e) {
        return res.status(e.httpStatus || 500).json({ error: e.message });
      }
    }

    // Time needed (project management): a business-time amount + unit.
    let estValue = null;
    let estUnit = null;
    if (isPlanned && estimate_value != null && estimate_value !== '') {
      estValue = Number(estimate_value);
      if (!Number.isFinite(estValue) || estValue <= 0 || estValue > 100000) {
        return res.status(400).json({ error: 'Time needed must be a positive number' });
      }
      estUnit = estimate_unit || proj.rows[0].estimate_default_unit
        || (await require('../services/timeTracking').getSettings()).estimate_default_unit || 'days';
      if (!schedule.UNITS.includes(estUnit)) return res.status(400).json({ error: 'Time needed unit must be minutes, hours or days' });
    }
    // Planned work needs a start and a due date. No start = today (now);
    // no due date = start + time needed, on the project's business hours.
    if (isPlanned && isAgentFiler) {
      if (!ticketStartAt) ticketStartAt = new Date().toISOString();
      if (!ticketDueAt) {
        if (estValue == null) {
          return res.status(400).json({ error: 'Set a due date, or the time needed so the due date can be worked out' });
        }
        const bh = await schedule.calendarFor(pool, proj.rows[0].id);
        const begin = schedule.nextWorkStart(ticketStartAt, bh);
        ticketDueAt = schedule.add(begin, schedule.estimateMinutes(estValue, estUnit, bh), bh).toISOString();
      }
      if (ticketStartAt > ticketDueAt) return res.status(400).json({ error: 'The start date is after the due date' });
    }
    // Explicit assignee from the request always wins. Policy match and
    // project default are tried inside the transaction post-INSERT so
    // (a) round_robin cursor increments are atomic and (b) we know the
    // committed priority + project_id.
    let effectiveAssignee = assigned_to ? Number(assigned_to) : null;
    const projectDefaultAssigneeId = proj.rows[0].default_assignee_id || null;
    const canManage = await isProjectManager(pool, { userId: user.id, role: user.role, projectId: Number(project_id) });
    if (effectiveAssignee) {
      // Agents may take a ticket themselves; picking someone else is for
      // the project's Admins / Managers.
      if (!Number.isInteger(effectiveAssignee) || effectiveAssignee <= 0) {
        return res.status(400).json({ error: 'assigned_to must be a user id' });
      }
      if (effectiveAssignee === user.id ? !isAgentFiler && !canManage : !canManage) {
        return res.status(403).json({ error: 'Only project Admins and Managers can choose the assignee' });
      }
      if (!(await isAssignable(pool, { userId: effectiveAssignee, projectId: Number(project_id) }))) {
        return res.status(400).json({ error: 'That person can\'t be assigned tickets in this project' });
      }
    }

    // Non-admins must be project members
    if (user.role !== 'Admin') {
      const member = await pool.query(
        'SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2',
        [project_id, user.id]
      );
      if (!member.rows[0]) return res.status(403).json({ error: 'Not a member of this project' });
    }

    // Custom form: validate the form belongs to this project and that every
    // field the form marks required is supplied. Only THIS form's fields are
    // checked — fields on other projects'/forms' never apply here.
    let formId = null;
    let coercedCustomFields = [];
    if (form_id !== undefined && form_id !== null && form_id !== '') {
      formId = Number(form_id);
      if (!Number.isInteger(formId) || formId <= 0) return res.status(400).json({ error: 'invalid form_id' });
      const formRow = await pool.query(
        `SELECT c.project_id FROM ticket_forms f
           JOIN ticket_categories c ON c.id = f.category_id
          WHERE f.id = $1 AND f.enabled = TRUE`,
        [formId]
      );
      if (!formRow.rows[0]) return res.status(404).json({ error: 'form not found or disabled' });
      if (Number(formRow.rows[0].project_id) !== Number(project_id)) {
        return res.status(400).json({ error: 'form does not belong to this project' });
      }
      try {
        const isAgent = ['Admin', 'Manager', 'Tech'].includes(user.role);
        const { missing, coerced } = await ticketCustomFields.validateForForm(pool, formId, custom_fields, { agentView: isAgent });
        if (missing.length) {
          return res.status(422).json({ error: 'Required fields missing', missing });
        }
        coercedCustomFields = coerced;
      } catch (e) {
        if (e.status === 400) return res.status(400).json({ error: e.message });
        throw e;
      }
    }

    // Priority: 5-step impact / urgency levels (project management) or the
    // classic 3-step pair. Agents may override the result.
    let imp = Number(impact);
    let urg = Number(urgency);
    let computed = computePriority(imp, urg);
    let impLevel = null;
    let urgLevel = null;
    if (impact_level != null || urgency_level != null) {
      if (!matrix.isLevel(impact_level ?? 3) || !matrix.isLevel(urgency_level ?? 3)) {
        return res.status(400).json({ error: 'Impact and urgency must be 1–5' });
      }
      impLevel = Number(impact_level ?? 3);
      urgLevel = Number(urgency_level ?? 3);
      imp = matrix.levelToLegacy(impLevel);
      urg = matrix.levelToLegacy(urgLevel);
      computed = matrix.priorityFromLevels(impLevel, urgLevel);
    }
    let override = null;
    if (isAgentFiler && priority_override != null && priority_override !== '') {
      override = Number(priority_override);
      if (!Number.isInteger(override) || override < 1 || override > 5) {
        return res.status(400).json({ error: 'priority_override must be 1–5' });
      }
    }
    const effective = override ?? computed;

    // Submit-on-behalf: the project's Admins / Managers may file for an
    // active member of the project. Everyone else files under themselves.
    let effectiveSubmitterId = user.id;
    if (submitted_by && Number(submitted_by) !== user.id && canManage) {
      const targetUser = await pool.query(
        `SELECT u.id FROM users u
           JOIN project_members pm ON pm.user_id = u.id AND pm.project_id = $2
          WHERE u.id = $1 AND u.status = 'active'`,
        [Number(submitted_by), Number(project_id)]
      );
      if (!targetUser.rows[0]) return res.status(400).json({ error: 'The submitter must be an active member of this project' });
      effectiveSubmitterId = targetUser.rows[0].id;
    }

    // CC followers at create time. Any filer (Submitter included) may pick
    // other users to follow the ticket. Same gate as adding a follower
    // later: when the project's effective restrict_followers_to_members is
    // on, non-Admin targets must be project members (Admin filers bypass).
    let ccFollowerIds = [];
    if (follower_ids !== undefined && follower_ids !== null) {
      if (!Array.isArray(follower_ids)) return res.status(400).json({ error: 'follower_ids must be an array' });
      const ids = [...new Set(follower_ids.map(Number))];
      if (ids.some((n) => !Number.isInteger(n) || n <= 0)) {
        return res.status(400).json({ error: 'follower_ids must be positive integers' });
      }
      if (ids.length > 50) return res.status(400).json({ error: 'Too many followers (max 50)' });
      // Submitter + filer are auto-followed below; no need to re-add.
      ccFollowerIds = ids.filter((n) => n !== effectiveSubmitterId && n !== user.id);
      if (ccFollowerIds.length) {
        const found = await pool.query(
          `SELECT id, role, display_name, email FROM users WHERE id = ANY($1::int[]) AND status = 'active'`,
          [ccFollowerIds]
        );
        if (found.rows.length !== ccFollowerIds.length) {
          return res.status(400).json({ error: 'One or more followers not found or inactive' });
        }
        const defaults = await getRestrictionDefaults();
        const restrict = effectiveFlag(proj.rows[0].restrict_followers_to_members, defaults.followers);
        if (restrict && user.role !== 'Admin') {
          const candidates = found.rows.filter((r) => r.role !== 'Admin');
          if (candidates.length) {
            const mem = await pool.query(
              `SELECT user_id FROM project_members WHERE project_id = $1 AND user_id = ANY($2::int[])`,
              [Number(project_id), candidates.map((r) => r.id)]
            );
            const memberIds = new Set(mem.rows.map((r) => r.user_id));
            const outsiders = candidates.filter((r) => !memberIds.has(r.id));
            if (outsiders.length) {
              return res.status(403).json({
                error: `Not a member of this project: ${outsiders.map((r) => r.display_name || r.email).join(', ')}`,
              });
            }
          }
        }
      }
    }

    // Opt-outs from the automatic follows (the filer, and the submitter when
    // filing on behalf), removed as chips on the new-ticket form. Only those
    // two ids are honoured; anything else is ignored.
    const skipAutoFollow = new Set(
      (Array.isArray(exclude_follower_ids) ? exclude_follower_ids : [])
        .map(Number)
        .filter((n) => n === user.id || n === effectiveSubmitterId)
    );

    const ticket = await transaction(async (client) => {
      const internalRef = ws
        ? await workstreams.nextRef(client, ws.id)
        : await nextInternalRef(client, Number(project_id));

      const sensitivePatch = await buildWritePatch(client, 'tickets', {
        title,
        description: description || null,
      });
      const mode = await getMode(client);
      const baseCols = ['project_id', 'internal_ref', 'submitted_by', 'assigned_to',
        'impact', 'urgency', 'computed_priority', 'effective_priority', 'external_ticket_ref',
        'title_blind_idx', 'form_id', 'source', 'created_by', 'due_at', 'start_at',
        'impact_level', 'urgency_level', 'priority_override', 'estimate_value', 'estimate_unit', 'workstream_id'];
      const baseValues = [
        Number(project_id), internalRef, effectiveSubmitterId,
        effectiveAssignee || null,
        imp, urg, computed, effective,
        external_ticket_ref || null,
        mode === 'standard' ? blindIndex.buildIndex(title) : null,
        formId,
        ticketSource, user.id, ticketDueAt, ticketStartAt,
        impLevel, urgLevel, override, estValue, estUnit, ws ? ws.id : null,
      ];
      const cols = [...baseCols, ...sensitivePatch.cols];
      const values = [...baseValues, ...sensitivePatch.values];
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');

      const result = await client.query(
        `INSERT INTO tickets (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`,
        values
      );

      const t = result.rows[0];

      // Persist custom-field values for the chosen form (sensitive defs are
      // encrypted inside writeValues). Same transaction as the ticket INSERT.
      if (coercedCustomFields.length) {
        await ticketCustomFields.writeValues(client, t.id, coercedCustomFields);
      }

      // Apply AI rewrite log if client passed one (description was
      // AI-rewritten in the new-ticket form). Snapshot metadata onto
      // the ticket row.
      if (req.body.ai_rewrite_log_id) {
        try {
          const aiRewrite = require('../services/aiRewrite');
          const meta = await aiRewrite.applyRewriteLog({
            logId: Number(req.body.ai_rewrite_log_id),
            userId: user.id,
            table: 'tickets',
            rowId: t.id,
            client,
          });
          if (meta) {
            await client.query(
              `UPDATE tickets
                  SET ai_provider = $1, ai_model = $2,
                      ai_input_tokens = $3, ai_output_tokens = $4,
                      ai_tone = $5, ai_verbosity = $6, ai_eli5 = $7,
                      ai_publish_consent = $8,
                      ai_project_context_used = $9
                WHERE id = $10`,
              [meta.provider, meta.model, meta.input_tokens, meta.output_tokens,
               meta.tone, meta.verbosity, meta.eli5, meta.publish_consent,
               meta.project_context_used, t.id]
            );
            // Refresh local ref so subsequent helpers see the metadata.
            Object.assign(t, {
              ai_provider: meta.provider, ai_model: meta.model,
              ai_input_tokens: meta.input_tokens, ai_output_tokens: meta.output_tokens,
              ai_tone: meta.tone, ai_verbosity: meta.verbosity, ai_eli5: meta.eli5,
              ai_publish_consent: meta.publish_consent,
              ai_project_context_used: meta.project_context_used,
            });
          }
        } catch (err) {
          console.error('apply ai_rewrite_log (ticket create) failed:', err.message);
        }
      }

      // Stamp SLA due-at timestamps from the policy table. No-op when
      // no policy is configured for this priority/project pair.
      await sla.applyPolicyOnCreate(client, {
        ticketId: t.id,
        priority: t.effective_priority || computed,
        projectId: t.project_id,
        createdAt: t.created_at,
      });

      // Auto-assignment: only runs when the requester didn't already
      // pick an assignee. Policy match beats project default; if both
      // miss, ticket stays unassigned.
      if (!t.assigned_to) {
        const policyPick = await assignmentPolicies.applyOnCreate(client, {
          priority: t.effective_priority || computed,
          projectId: t.project_id,
        });
        const finalAssignee = policyPick || projectDefaultAssigneeId;
        if (finalAssignee) {
          await client.query(
            `UPDATE tickets SET assigned_to = $1 WHERE id = $2`,
            [finalAssignee, t.id]
          );
          t.assigned_to = finalAssignee;
        }
      }
      await auditLog(client, { ticketId: t.id, userId: user.id, action: 'ticket_created', newValue: internalRef });
      if (effectiveSubmitterId !== user.id) {
        await auditLog(client, {
          ticketId: t.id, userId: user.id,
          action: 'submitted_on_behalf',
          newValue: String(effectiveSubmitterId),
          note: `Created on behalf of user ${effectiveSubmitterId}`,
        });
      }
      // Auto-follow: submitter watches their own ticket. Also follow the
      // creator when filing on behalf, so they see comments roll in.
      // Either can be opted out of via exclude_follower_ids.
      if (!skipAutoFollow.has(effectiveSubmitterId)) {
        await client.query(
          'INSERT INTO ticket_followers (ticket_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [t.id, effectiveSubmitterId]
        );
      }
      if (effectiveSubmitterId !== user.id && !skipAutoFollow.has(user.id)) {
        await client.query(
          'INSERT INTO ticket_followers (ticket_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [t.id, user.id]
        );
      }
      // CC'd followers picked on the new-ticket form.
      for (const fid of ccFollowerIds) {
        await client.query(
          'INSERT INTO ticket_followers (ticket_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [t.id, fid]
        );
        await auditLog(client, {
          ticketId: t.id, userId: user.id,
          action: 'follower_added',
          newValue: String(fid),
          note: `Follower added at creation by ${user.displayName || user.email}`,
        });
      }
      // Attach any contacts selected at creation time.
      if (Array.isArray(contact_ids) && contact_ids.length) {
        for (const cid of contact_ids) {
          await client.query(
            `INSERT INTO ticket_contacts (ticket_id, contact_id, added_by_user_id)
             VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
            [t.id, Number(cid), user.id]
          );
        }
      }
      // Filed with the vendor ref already in hand → the external side is
      // past Unacknowledged. External only: the internal status of a
      // brand-new ticket stays at its initial value.
      if (t.external_ticket_ref) {
        const { getWorkflowAutomationSettings } = require('../services/autoResolve');
        const { planExternalRefAdvance, loadStatusConfig } = require('../services/externalEscalation');
        const { external_ref_auto_advance } = await getWorkflowAutomationSettings();
        const plan = external_ref_auto_advance && planExternalRefAdvance({
          oldRef: null,
          newRef: t.external_ticket_ref,
          explicitInternalStatus: t.internal_status,
          ticket: t,
          ...(await loadStatusConfig(client)),
        });
        if (plan) {
          const upd = await client.query(
            `UPDATE tickets SET external_status = $1, external_updated_at = NOW()
              WHERE id = $2 RETURNING external_status, external_updated_at`,
            [plan.externalStatus, t.id]
          );
          Object.assign(t, upd.rows[0]);
          await auditLog(client, {
            ticketId: t.id, userId: user.id, action: 'external_status_update',
            oldValue: plan.fromExternalStatus, newValue: plan.externalStatus,
            note: 'Auto-advanced: created with vendor ticket ref',
          });
        }
      }
      return t;
    });

    // Computed custom fields evaluate AFTER commit so each formula's context
    // sees the just-written form inputs. Best-effort: a bad formula never
    // fails the create.
    try {
      await ticketCustomFields.recomputeForTicket(pool, ticket.id);
    } catch (e) {
      console.error('recompute computed fields (ticket create) failed:', e.message);
    }
    // Agent-only note with the vendor's support channels (after the form
    // fields are in, since a vendor can match on one). Best-effort.
    vendorSupport.autoPrompt(ticket.id);

    await decryptRow('tickets', ticket);
    res.status(201).json(ticket);

    // Fire assignment email if the new ticket has an assignee that isn't
    // the creator. Covers both manual assignment and project-default
    // fall-through.
    if (ticket.assigned_to && ticket.assigned_to !== user.id) {
      fanoutAssignment(pool, {
        ticket,
        assigneeId: ticket.assigned_to,
        actorId: user.id,
        actorName: user.displayName,
      }).catch(err => console.error('fanoutAssignment (create) failed:', err.message));
    }
    // Broadcast to opted-in Admins/Managers. fanoutNewTicket excludes the
    // assignee + submitter so they don't double-notify.
    // CC'd followers get a direct notice; drop them from the broadcast so
    // an Admin/Manager who was CC'd isn't pinged twice.
    const ccNotify = ccFollowerIds.filter((id) => id !== ticket.assigned_to);
    fanoutNewTicket(pool, {
      ticket,
      actorId: user.id,
      actorName: user.displayName,
      submitterId: ticket.submitted_by,
      excludeUserIds: ccNotify,
    }).catch(err => console.error('fanoutNewTicket (create) failed:', err.message));
    if (ccNotify.length) {
      fanoutFollowerAdded(pool, {
        ticket,
        userIds: ccNotify,
        actorId: user.id,
        actorName: user.displayName,
        atCreate: true,
      }).catch(err => console.error('fanoutFollowerAdded (create) failed:', err.message));
    }
  } catch (err) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/tickets/similar?title=...&external_ref=...&project_id=...
router.get('/similar', requireAuth, async (req, res) => {
  try {
    const { title = '', external_ref = '', project_id } = req.query;
    const searchText = title.trim();
    const extRef = external_ref.trim();
    if (searchText.length < 4 && !extRef) return res.json([]);

    const user = req.session.user;
    const scope = await getTicketScope(user);

    // params: $1=searchText, $2=extRef, then project filters
    const params = [searchText, extRef];
    let p = 3;
    const where = [`t.internal_status = ANY(ARRAY['Open','In Progress','Awaiting','Pending Review','Reopened'])`];

    if (project_id) {
      where.push(`t.project_id = $${p++}`);
      params.push(Number(project_id));
    }
    // Duplicate hints must not leak titles of tickets the caller can't
    // see (Submitters: own + followed only).
    if (!scope.unrestricted) {
      const c = scopeClause(scope, 't', p);
      where.push(c.sql);
      params.push(...c.params);
      p += c.params.length;
    }

    const whereClause = 'AND ' + where.join(' AND ');

    // Encrypted mode disables Postgres full-text on title/description.
    // Phase 2c will reintroduce title fuzzy match via a HMAC blind index.
    // External-ref exact match still works either way.
    const mode = await getMode(pool);
    let result;
    if (mode === 'off') {
      result = await pool.query(`
        SELECT DISTINCT ON (t.id)
          t.id, t.internal_ref, t.title, t.internal_status, t.effective_priority,
          t.description, t.external_ticket_ref,
          proj.name AS project_name,
          ts_rank(
            to_tsvector('english', t.title || ' ' || COALESCE(t.description, '')),
            plainto_tsquery('english', $1)
          ) AS rank
        FROM tickets t
        LEFT JOIN projects proj ON t.project_id = proj.id
        WHERE (
          ($1 <> '' AND to_tsvector('english', t.title || ' ' || COALESCE(t.description, ''))
            @@ plainto_tsquery('english', $1))
          OR ($2 <> '' AND t.external_ticket_ref IS NOT NULL AND t.external_ticket_ref = $2)
        )
        ${whereClause}
        ORDER BY t.id, rank DESC
        LIMIT 5
      `, params);
    } else {
      // External-ref exact match only.
      if (!extRef) return res.json([]);
      result = await pool.query(`
        SELECT t.id, t.internal_ref, t.title, t.title_enc, t.internal_status, t.effective_priority,
          t.description, t.description_enc, t.external_ticket_ref,
          proj.name AS project_name, 0 AS rank
        FROM tickets t
        LEFT JOIN projects proj ON t.project_id = proj.id
        WHERE t.external_ticket_ref = $2
        ${whereClause}
        LIMIT 5
      `, params);
    }

    await decryptRows('tickets', result.rows);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/tickets/:id
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT t.*,
        proj.name as project_name, proj.prefix as project_prefix, proj.has_external_vendor as project_has_external_vendor,
        proj.project_management as project_management, proj.workstreams_enabled as project_workstreams_enabled,
        ws.code as workstream_code, ws.title as workstream_title,
        sub.display_name as submitted_by_name, sub.email as submitted_by_email,
        asgn.display_name as assigned_to_name,
        bt.internal_ref as blocking_ticket_ref, bt.title as blocking_ticket_title, bt.title_enc as blocking_ticket_title_enc, bt.internal_status as blocking_ticket_status,
        ast.hostname as asset_hostname, ast.serial as asset_serial,
        loc.name as location_name,
        tf.name as form_name, tfc.name as form_category_name
      FROM tickets t
      LEFT JOIN projects proj ON t.project_id = proj.id
      LEFT JOIN ticket_forms tf ON tf.id = t.form_id
      LEFT JOIN ticket_categories tfc ON tfc.id = tf.category_id
      LEFT JOIN users sub ON t.submitted_by = sub.id
      LEFT JOIN users asgn ON t.assigned_to = asgn.id
      LEFT JOIN tickets bt ON t.blocked_by_ticket = bt.id
      LEFT JOIN assets ast ON t.asset_id = ast.id
      LEFT JOIN locations loc ON t.location_id = loc.id
      LEFT JOIN project_workstreams ws ON ws.id = t.workstream_id
      WHERE t.id = $1
    `, [req.params.id]);

    if (!result.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    await decryptRow('tickets', result.rows[0], { aliases: TICKET_JOIN_ALIASES });
    await logSupportRead(req, { action: 'ticket.view', targetTable: 'tickets', targetId: result.rows[0].id });
    await stripAiMetadataIfHidden(req.session.user, result.rows[0]);
    // Custom-field values (from the form the ticket was filed with). Sensitive
    // values are revealed only to internal handlers; everyone else sees a mask.
    const reveal = ['Admin', 'Manager', 'Tech'].includes(req.session.user.role);
    result.rows[0].custom_fields = await ticketCustomFields.readValues(pool, result.rows[0].id, { reveal });
    // Project settings the ticket page needs: statuses the project turned
    // off, and whether this user manages the project (priority on planned work).
    const off = await projectStatuses.disabledFor(pool, result.rows[0].project_id);
    result.rows[0].project_disabled_statuses = { internal: [...off.internal], external: [...off.external] };
    result.rows[0].can_manage_project = await isProjectManager(pool, {
      userId: req.session.user.id, role: req.session.user.role, projectId: result.rows[0].project_id,
    });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// PATCH /api/tickets/:id/custom-fields — agent-side fill/update of custom
// field values (including agent-only fields that are hidden from the
// submitter form, and fields attached ad hoc). Handlers only. Body: [{def_id, value}] or
// { custom_fields: [...] }; an empty value clears the field. Returns the
// refreshed (revealed) custom_fields.
router.patch('/:id/custom-fields', numericId, requireAuth, requireRole('Admin', 'Manager', 'Tech'), async (req, res) => {
  try {
    const ticketId = Number(req.params.id);
    const tk = await pool.query('SELECT id, form_id FROM tickets WHERE id = $1', [ticketId]);
    if (!tk.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    const items = Array.isArray(req.body) ? req.body
      : (Array.isArray(req.body?.custom_fields) ? req.body.custom_fields : null);
    if (!items) return res.status(400).json({ error: 'expected array of {def_id, value}' });

    let changed = [];
    let badReq = null;
    await transaction(async (client) => {
      try {
        changed = await ticketCustomFields.applyTicketPatch(client, ticketId, tk.rows[0].form_id, items);
      } catch (e) {
        if (e.status === 400) { badReq = e.message; return; } // no writes happened yet
        throw e;
      }
      if (changed.length) {
        await auditLog(client, {
          ticketId, userId: req.session.user.id,
          action: 'custom_fields_updated', oldValue: '', newValue: changed.join(', '),
        });
      }
    });
    if (badReq) return res.status(400).json({ error: badReq });
    const values = await ticketCustomFields.readValues(pool, ticketId, { reveal: true });
    res.json({ ok: true, custom_fields: values });
  } catch (err) {
    console.error('ticket custom-fields patch:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/tickets/:id/fields — the ticket's editable field set (form
// fields + ad-hoc fields), each tagged source: 'form' | 'adhoc'. Handlers.
router.get('/:id/fields', numericId, requireAuth, requireRole('Admin', 'Manager', 'Tech'), async (req, res) => {
  try {
    const ticketId = Number(req.params.id);
    const tk = await pool.query('SELECT id, form_id FROM tickets WHERE id = $1', [ticketId]);
    if (!tk.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    res.json(await ticketCustomFields.loadTicketFields(pool, ticketId, tk.rows[0].form_id));
  } catch (err) {
    console.error('ticket fields list:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tickets/:id/fields — attach individual custom fields to a ticket
// without a form (pick-and-choose). Body: { def_ids: [..] }. Eligible defs:
// ticket entity, not archived, shared (project_id NULL) or local to the
// ticket's project. Optional custom_fields [{def_id, value}] fills them in
// the same call. Handlers only.
router.post('/:id/fields', numericId, requireAuth, requireRole('Admin', 'Manager', 'Tech'), async (req, res) => {
  try {
    const user = req.session.user;
    const ticketId = Number(req.params.id);
    const raw = req.body?.def_ids;
    if (!Array.isArray(raw) || !raw.length) return res.status(400).json({ error: 'def_ids required' });
    const defIds = [...new Set(raw.map(Number))];
    if (defIds.some((n) => !Number.isInteger(n) || n <= 0)) return res.status(400).json({ error: 'def_ids must be positive integers' });
    if (defIds.length > 50) return res.status(400).json({ error: 'Too many fields (max 50)' });

    const tk = await pool.query('SELECT id, project_id, form_id FROM tickets WHERE id = $1', [ticketId]);
    const ticket = tk.rows[0];
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
    const defs = await pool.query(
      `SELECT id, label FROM custom_field_defs
        WHERE id = ANY($1::int[]) AND entity_type = 'ticket' AND archived = FALSE
          AND (project_id IS NULL OR project_id = $2)`,
      [defIds, ticket.project_id]
    );
    if (defs.rows.length !== defIds.length) {
      return res.status(400).json({ error: 'One or more fields not found, archived, or not available in this project' });
    }

    let badReq = null;
    await transaction(async (client) => {
      const existing = new Set((await ticketCustomFields.loadTicketFields(client, ticketId, ticket.form_id)).map((f) => f.def_id));
      const added = [];
      for (const d of defs.rows) {
        if (existing.has(d.id)) continue; // already on the ticket via form or ad hoc
        await client.query(
          `INSERT INTO ticket_adhoc_fields (ticket_id, field_def_id, added_by) VALUES ($1, $2, $3)
           ON CONFLICT DO NOTHING`,
          [ticketId, d.id, user.id]
        );
        added.push(d.label);
      }
      if (added.length) {
        await auditLog(client, {
          ticketId, userId: user.id, action: 'custom_field_added', oldValue: '', newValue: added.join(', '),
        });
      }
      if (Array.isArray(req.body?.custom_fields) && req.body.custom_fields.length) {
        try {
          await ticketCustomFields.applyTicketPatch(client, ticketId, ticket.form_id, req.body.custom_fields);
        } catch (e) {
          if (e.status === 400) badReq = e.message;
          throw e;
        }
      }
    }).catch((e) => { if (!badReq) throw e; });
    if (badReq) return res.status(400).json({ error: badReq });

    try { await ticketCustomFields.recomputeForTicket(pool, ticketId); }
    catch (e) { console.error('recompute (add fields) failed:', e.message); }

    res.json({
      ok: true,
      fields: await ticketCustomFields.loadTicketFields(pool, ticketId, ticket.form_id),
      custom_fields: await ticketCustomFields.readValues(pool, ticketId, { reveal: true }),
    });
  } catch (err) {
    console.error('ticket fields add:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// DELETE /api/tickets/:id/fields/:defId — detach an ad-hoc field and clear
// its value. Form-bound fields can't be removed this way. Handlers only.
router.delete('/:id/fields/:defId', numericId, requireAuth, requireRole('Admin', 'Manager', 'Tech'), async (req, res) => {
  try {
    const ticketId = Number(req.params.id);
    const defId = Number(req.params.defId);
    if (!Number.isInteger(defId) || defId <= 0) return res.status(400).json({ error: 'invalid field id' });
    const tk = await pool.query('SELECT id, form_id FROM tickets WHERE id = $1', [ticketId]);
    if (!tk.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    if (tk.rows[0].form_id) {
      const bound = await pool.query(
        'SELECT 1 FROM ticket_form_fields WHERE form_id = $1 AND field_def_id = $2',
        [tk.rows[0].form_id, defId]
      );
      if (bound.rows[0]) return res.status(400).json({ error: 'Field belongs to the ticket\'s form and can\'t be removed' });
    }
    let removed = false;
    await transaction(async (client) => {
      const del = await client.query(
        `DELETE FROM ticket_adhoc_fields WHERE ticket_id = $1 AND field_def_id = $2
         RETURNING (SELECT label FROM custom_field_defs WHERE id = $2) AS label`,
        [ticketId, defId]
      );
      if (!del.rows[0]) return;
      removed = true;
      await client.query('DELETE FROM custom_field_values WHERE ticket_id = $1 AND def_id = $2', [ticketId, defId]);
      await auditLog(client, {
        ticketId, userId: req.session.user.id, action: 'custom_field_removed', oldValue: del.rows[0].label, newValue: '',
      });
    });
    if (!removed) return res.status(404).json({ error: 'Field is not attached to this ticket' });
    res.json({
      ok: true,
      fields: await ticketCustomFields.loadTicketFields(pool, ticketId, tk.rows[0].form_id),
      custom_fields: await ticketCustomFields.readValues(pool, ticketId, { reveal: true }),
    });
  } catch (err) {
    console.error('ticket fields remove:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tickets/:id/recompute-fields — re-evaluate the ticket's computed
// (formula) custom fields against the current ticket context and persist the
// results. Handlers only. Use after editing the human inputs a formula reads.
// Random formulas (generated passwords) keep their value unless the body
// asks for { regenerate: true | [slug…] }.
// Returns the refreshed (revealed) custom_fields plus the per-field results.
router.post('/:id/recompute-fields', numericId, requireAuth, requireRole('Admin', 'Manager', 'Tech'), async (req, res) => {
  try {
    const ticketId = Number(req.params.id);
    const tk = await pool.query('SELECT id, form_id FROM tickets WHERE id = $1', [ticketId]);
    if (!tk.rows[0]) return res.status(404).json({ error: 'Ticket not found' });

    let results = [];
    await transaction(async (client) => {
      // Body { regenerate: true | [slug…] } re-rolls random (volatile)
      // formulas such as generated passwords; otherwise they're kept.
      const rg = req.body && req.body.regenerate;
      const regenerate = rg === true ? true : (Array.isArray(rg) ? rg.map(String) : false);
      results = await ticketCustomFields.recomputeForTicket(client, ticketId, { regenerate });
      if (results.length) {
        await auditLog(client, {
          ticketId, userId: req.session.user.id,
          action: 'custom_fields_recomputed', oldValue: '',
          newValue: results.map((r) => r.slug).join(', '),
        });
      }
    });
    const values = await ticketCustomFields.readValues(pool, ticketId, { reveal: true });
    res.json({ ok: true, recomputed: results.length, custom_fields: values });
  } catch (err) {
    console.error('ticket recompute-fields:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// PATCH /api/tickets/:id
// ── Dependencies (project management) ───────────────────────────────

async function notifyUnblocked(ticket, actor) {
  const statuses = await deps.statusMap(pool);
  if (!deps.isComplete(statuses.get(ticket.internal_status))) return;
  const ready = await deps.newlyUnblocked(pool, ticket.id);
  const fanout = require('../services/notificationFanout');
  for (const t of ready) {
    if (!t.assigned_to || t.assigned_to === actor.id) continue;
    const u = await fanout.getUserById(t.assigned_to);
    if (!u) continue;
    const title = `${t.ref} can start: ${ticket.internal_ref} is done`;
    await fanout.dispatchPerRecipient({
      user: u, eventType: 'status_change', ticketId: t.id, ticketRef: t.ref,
      payload: { ticket_id: t.id, ticket_ref: t.ref, ticket_title: t.title },
      inApp: { title, body: t.title || null },
      push: { title, body: t.title || '', url: `/tickets/${t.id}`, tag: `unblocked-${t.id}` },
    });
  }
}

// GET /api/tickets/:id/dependencies → { blocked_by, blocking, can_edit }
router.get('/:id/dependencies', numericId, requireAuth, async (req, res) => {
  try {
    const t = await pool.query('SELECT id, project_id FROM tickets WHERE id = $1', [req.params.id]);
    if (!t.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    const user = req.session.user;
    const list = await deps.listFor(pool, t.rows[0].id);
    // Linked tickets the caller can't see show as a ref only.
    for (const side of ['blocked_by', 'blocking']) {
      for (const d of list[side]) {
        if (!(await canViewTicket(user, d.id))) {
          // Anonymized: ref and whether it's complete, nothing else.
          Object.assign(d, {
            title: null, status: null, status_color: null, assigned_to: null,
            assignee_name: null, start_at: null, due_at: null, hidden: true,
          });
        }
      }
    }
    const canEdit = await isProjectManager(pool, { userId: user.id, role: user.role, projectId: t.rows[0].project_id });
    res.json({ ...list, can_edit: canEdit });
  } catch (err) {
    console.error('dependencies list:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tickets/:id/dependencies { blocked_by: "<ref|id>" } or { blocking: "<ref|id>" }
router.post('/:id/dependencies', numericId, requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const here = await deps.findTicket(pool, req.params.id);
    if (!here) return res.status(404).json({ error: 'Ticket not found' });
    if (!(await isProjectManager(pool, { userId: user.id, role: user.role, projectId: here.project_id }))) {
      return res.status(403).json({ error: 'Only project Admins and Managers can change dependencies' });
    }
    const side = req.body?.blocked_by !== undefined ? 'blocked_by' : req.body?.blocking !== undefined ? 'blocking' : null;
    if (!side) return res.status(400).json({ error: 'Give blocked_by or blocking' });
    const other = await deps.findTicket(pool, req.body[side]);
    if (!other || !(await canViewTicket(user, other.id))) return res.status(404).json({ error: `No ticket ${req.body[side]}` });
    const [blocker, blocked] = side === 'blocked_by' ? [other, here] : [here, other];
    const depId = await transaction((client) => deps.addDependency(client, { blocker, blocked, userId: user.id }));
    // Offer to line the dates up: the follower starts when the leader is
    // due, or the leader is due when the follower starts.
    let alignment = null;
    const pm = await pool.query('SELECT project_management FROM projects WHERE id = $1', [here.project_id]);
    if (pm.rows[0]?.project_management) {
      const opts = await schedule.alignmentOptions(pool, await schedule.load(pool, blocker.id), await schedule.load(pool, blocked.id));
      if (opts.follower || opts.leader) alignment = { dependency_id: depId, ...opts };
    }
    res.status(201).json({ ...(await deps.listFor(pool, here.id)), dependency_id: depId, alignment });
  } catch (err) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ error: err.message });
    if (err.code === '23505') return res.status(409).json({ error: 'Those tickets are already linked' });
    console.error('dependency add:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/tickets/:id/dependency-candidates?q= — tickets in the same
// project that could be linked: the most recent ones when q is empty,
// otherwise matches on ref or title. Only tickets the caller can see;
// already-linked tickets and the ticket itself are left out.
router.get('/:id/dependency-candidates', numericId, requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const here = await deps.findTicket(pool, req.params.id);
    if (!here) return res.status(404).json({ error: 'Ticket not found' });
    const q = String(req.query.q || '').trim().toLowerCase();
    const c = scopeClause(await getTicketScope(user), 't', 3);
    const r = await pool.query(
      `SELECT t.id, t.internal_ref, t.title, t.title_enc, t.internal_status, t.start_at, t.due_at, t.created_at
         FROM tickets t
        WHERE t.project_id = $1 AND t.id <> $2 AND ${c.sql}
          AND NOT EXISTS (SELECT 1 FROM ticket_dependencies d
                           WHERE (d.blocker_id = $2 AND d.blocked_id = t.id)
                              OR (d.blocked_id = $2 AND d.blocker_id = t.id))
        ORDER BY t.created_at DESC, t.id DESC
        LIMIT 1000`,
      [here.project_id, here.id, ...c.params]
    );
    await decryptRows('tickets', r.rows);
    const statuses = await deps.statusMap(pool);
    const matches = q
      ? r.rows.filter((t) => t.internal_ref.toLowerCase().includes(q) || (t.title || '').toLowerCase().includes(q))
      : r.rows;
    // Exact ref hits first, then most recent.
    matches.sort((a, b) => (b.internal_ref.toLowerCase() === q) - (a.internal_ref.toLowerCase() === q));
    res.json(matches.slice(0, 15).map((t) => ({
      id: t.id, ref: t.internal_ref, title: t.title, status: t.internal_status,
      complete: deps.isComplete(statuses.get(t.internal_status)),
      start_at: t.start_at, due_at: t.due_at,
    })));
  } catch (err) {
    console.error('dependency candidates:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tickets/:id/dependencies/:depId/align { move: 'follower' | 'leader' }
// follower: the blocked ticket starts the next business moment after the
// blocker is due. leader: the blocker is due at close of business before
// the blocked ticket starts. Either keeps the moved ticket's duration and
// pushes back anything downstream that now overlaps.
router.post('/:id/dependencies/:depId/align', numericId, requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const here = await deps.findTicket(pool, req.params.id);
    if (!here) return res.status(404).json({ error: 'Ticket not found' });
    if (!(await isProjectManager(pool, { userId: user.id, role: user.role, projectId: here.project_id }))) {
      return res.status(403).json({ error: 'Only project Admins and Managers can change dependencies' });
    }
    const move = req.body?.move;
    if (!['follower', 'leader'].includes(move)) return res.status(400).json({ error: 'move must be follower or leader' });
    const result = await transaction(async (client) => {
      const e = await client.query(
        'SELECT blocker_id, blocked_id FROM ticket_dependencies WHERE id = $1 AND (blocker_id = $2 OR blocked_id = $2)',
        [Number(req.params.depId), here.id]
      );
      if (!e.rows[0]) throw Object.assign(new Error('Dependency not found'), { httpStatus: 404 });
      const a = await schedule.load(client, e.rows[0].blocker_id);
      const b = await schedule.load(client, e.rows[0].blocked_id);
      const opt = (await schedule.alignmentOptions(client, a, b))[move];
      if (!opt) throw Object.assign(new Error('Those dates already line up'), { httpStatus: 409 });
      const target = move === 'follower' ? b : a;
      const note = move === 'follower' ? `Lined up to start after ${a.internal_ref}` : `Lined up to finish before ${b.internal_ref}`;
      await schedule.writeDates(client, target, { start_at: opt.start_at, due_at: opt.due_at }, user.id, note);
      await sla.applyDueDateRule(client, target.id);
      const moved = await schedule.cascadeFrom(client, target.id, user.id);
      return [{ id: target.id, ref: target.internal_ref, start_at: opt.start_at, due_at: opt.due_at }, ...moved];
    });
    res.json({ moved: result });
  } catch (err) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ error: err.message });
    console.error('dependency align:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// DELETE /api/tickets/:id/dependencies/:depId
router.delete('/:id/dependencies/:depId', numericId, requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const here = await deps.findTicket(pool, req.params.id);
    if (!here) return res.status(404).json({ error: 'Ticket not found' });
    if (!(await isProjectManager(pool, { userId: user.id, role: user.role, projectId: here.project_id }))) {
      return res.status(403).json({ error: 'Only project Admins and Managers can change dependencies' });
    }
    const ok = await transaction((client) => deps.removeDependency(client, {
      dependencyId: Number(req.params.depId), ticketId: here.id, userId: user.id,
    }));
    if (!ok) return res.status(404).json({ error: 'Dependency not found' });
    res.json(await deps.listFor(pool, here.id));
  } catch (err) {
    console.error('dependency remove:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.patch('/:id', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const ticketResult = await pool.query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
    const ticket = ticketResult.rows[0];
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

    // Local `isAdmin` here means "elevated handler" — anyone who can
    // manage the ticket beyond what a Submitter can do. Tech sits in
    // this group (internal IT staff). Keep variable name for blast-
    // radius reasons; the true-Admin-only paths key off the body
    // intent rather than this flag.
    const isAdmin = ['Admin', 'Manager', 'Tech'].includes(user.role);
    const isSubmitter = user.role === 'Submitter';
    const updates = {};
    // Shallow copy: the external-ref auto-advance below folds its planned
    // status moves into body so they run through the same paths (audit,
    // SLA, timers, notifications) as an admin-picked status.
    const body = { ...(req.body || {}) };
    // Statuses the person picked (before any auto-advance), checked against
    // the project's turned-off statuses.
    const pickedInternal = req.body?.internal_status;
    const pickedExternal = req.body?.external_status;
    let autoAdvance = null;
    let enrichSubmitterId = null;
    let scheduleMoved = [];

    const updated = await transaction(async (client) => {
      if (isAdmin && body.external_ticket_ref !== undefined) {
        const { getWorkflowAutomationSettings } = require('../services/autoResolve');
        const { planExternalRefAdvance, loadStatusConfig } = require('../services/externalEscalation');
        const { external_ref_auto_advance } = await getWorkflowAutomationSettings();
        if (external_ref_auto_advance) {
          autoAdvance = planExternalRefAdvance({
            oldRef: ticket.external_ticket_ref,
            newRef: body.external_ticket_ref,
            explicitExternalStatus: body.external_status,
            explicitInternalStatus: body.internal_status,
            ticket,
            ...(await loadStatusConfig(client)),
          });
        }
        if (autoAdvance) {
          body.external_status = autoAdvance.externalStatus;
          if (autoAdvance.internalStatus) body.internal_status = autoAdvance.internalStatus;
        }
      }

      if ((isAdmin || isSubmitter) && body.title !== undefined) updates.title = body.title;
      if ((isAdmin || isSubmitter) && body.description !== undefined) updates.description = body.description;
      // Resolution summary — free-text capture of how the ticket was
      // fixed. Admin/Manager/Tech only (submitters can't claim their
      // own fix). Drives the "Fix applied" filter on the ticket list
      // and seeds Promote-to-KB.
      if (isAdmin && body.resolution_summary !== undefined) {
        const next = body.resolution_summary === null ? null : String(body.resolution_summary).slice(0, 4000);
        updates.resolution_summary = next;
        await auditLog(client, {
          ticketId: ticket.id, userId: user.id,
          action: next ? 'resolution_summary_set' : 'resolution_summary_cleared',
          oldValue: ticket.resolution_summary || '',
          newValue: next || '',
        });
      }
      if ((isAdmin || isSubmitter) && body.assigned_to !== undefined) {
        updates.assigned_to = body.assigned_to ? Number(body.assigned_to) : null;
      }
      // Asset linking — anyone who can edit the ticket can update the
      // link (admin/manager/submitter), gated by project setting +
      // company filter so MSP project A can't link to customer B's
      // assets even if a user knows the id.
      if (body.asset_id !== undefined) {
        const assetId = body.asset_id === null ? null : Number(body.asset_id);
        if (assetId !== null) {
          const proj = await client.query(
            `SELECT allow_asset_linking, asset_company_ids FROM projects WHERE id = $1`,
            [ticket.project_id]
          );
          if (!proj.rows[0]?.allow_asset_linking) {
            throw httpError(400, 'Asset linking is disabled for this project');
          }
          const assetRes = await client.query(`SELECT id, company_id FROM assets WHERE id = $1`, [assetId]);
          if (!assetRes.rows[0]) throw httpError(400, 'Asset not found');
          const companyIds = proj.rows[0].asset_company_ids || [];
          if (companyIds.length && !companyIds.includes(assetRes.rows[0].company_id)) {
            throw httpError(400, 'Asset is not in an allowed company for this project');
          }
        }
        updates.asset_id = assetId;
      }
      // Admin/Manager can reassign the submitter (e.g. correcting an
      // import or filing-on-behalf metadata). Submitters cannot.
      if (isAdmin && body.submitted_by !== undefined && body.submitted_by !== null) {
        const targetId = Number(body.submitted_by);
        if (!Number.isInteger(targetId) || targetId <= 0) {
          throw httpError(400, 'submitted_by must be a user id');
        }
        const targetUser = await client.query(
          `SELECT id, display_name FROM users WHERE id = $1 AND status = 'active'`,
          [targetId]
        );
        if (!targetUser.rows[0]) throw httpError(400, 'submitted_by user not found or inactive');
        if (targetId !== ticket.submitted_by) {
          updates.submitted_by = targetId;
          await auditLog(client, {
            ticketId: ticket.id, userId: user.id,
            action: 'submitter_change',
            oldValue: String(ticket.submitted_by ?? ''),
            newValue: String(targetId),
          });
          // New submitter auto-follows; old submitter stays a follower
          // (we don't unfollow on change — they may still want updates).
          await client.query(
            'INSERT INTO ticket_followers (ticket_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
            [ticket.id, targetId]
          );
        }
        // Email-only target: enrich from the directory AFTER commit (see
        // below). Doing it here deadlocked (#104): the follower insert
        // above holds a FOR KEY SHARE lock on the user row and the
        // enrichment's UPDATE users (entra_oid) on another connection
        // waits on it forever, while this transaction waits on it.
        if (!targetUser.rows[0].display_name) enrichSubmitterId = targetId;
      }

      // On a planned (project management) project, only project Admins and
      // Managers change priority. Values equal to the current ones pass.
      {
        const num = (v) => (v === null || v === '' || v === undefined ? null : Number(v));
        const changes = (body.impact !== undefined && num(body.impact) !== ticket.impact)
          || (body.urgency !== undefined && num(body.urgency) !== ticket.urgency)
          || (body.impact_level !== undefined && num(body.impact_level) !== (ticket.impact_level ?? matrix.legacyToLevel(ticket.impact)))
          || (body.urgency_level !== undefined && num(body.urgency_level) !== (ticket.urgency_level ?? matrix.legacyToLevel(ticket.urgency)))
          || (body.priority_override !== undefined && num(body.priority_override) !== (ticket.priority_override ?? null));
        if (changes) {
          const pm = (await client.query('SELECT project_management FROM projects WHERE id = $1', [ticket.project_id])).rows[0];
          if (pm?.project_management && !(await isProjectManager(client, { userId: user.id, role: user.role, projectId: ticket.project_id }))) {
            throw Object.assign(new Error('Only project Admins and Managers can change priority on a planned project'), { httpStatus: 403 });
          }
        }
      }
      // Workstream change renumbers the ticket from the new workstream's
      // series (PLAN-A004 → PLAN-B012). Project Admins / Managers only.
      if (body.workstream_id !== undefined && Number(body.workstream_id || 0) !== (ticket.workstream_id || 0)) {
        if (!(await isProjectManager(client, { userId: user.id, role: user.role, projectId: ticket.project_id }))) {
          throw Object.assign(new Error('Only project Admins and Managers can change a ticket\'s workstream'), { httpStatus: 403 });
        }
        if (!(await workstreams.requiredFor(client, ticket.project_id))) {
          throw Object.assign(new Error('Workstreams are off for this project'), { httpStatus: 400 });
        }
        if (!body.workstream_id) {
          throw Object.assign(new Error('Pick a workstream; every ticket in this project has one'), { httpStatus: 400 });
        }
        const next = await workstreams.resolve(client, ticket.project_id, body.workstream_id);
        const newRef = await workstreams.nextRef(client, next.id);
        updates.workstream_id = next.id;
        updates.internal_ref = newRef;
        await auditLog(client, {
          ticketId: ticket.id, userId: user.id, action: 'workstream_change',
          oldValue: ticket.internal_ref, newValue: newRef,
          note: `Workstream ${next.code} · ${next.title}`,
        });
        await systemComment(client, ticket.id, `Renumbered ${ticket.internal_ref} → ${newRef} (workstream ${next.code} · ${next.title}).`);
      }
      if (pickedInternal !== undefined && pickedInternal !== ticket.internal_status) {
        await projectStatuses.assertAllowed(client, ticket.project_id, 'internal', pickedInternal);
      }
      if (pickedExternal !== undefined && pickedExternal !== ticket.external_status) {
        await projectStatuses.assertAllowed(client, ticket.project_id, 'external', pickedExternal);
      }

      let imp = ticket.impact, urg = ticket.urgency;
      const levelsSent = (isAdmin || isSubmitter) && (body.impact_level !== undefined || body.urgency_level !== undefined);
      if (levelsSent) {
        // 5-step levels (Priority & Scheduling). The legacy pair follows.
        const iL = body.impact_level !== undefined ? Number(body.impact_level)
          : (ticket.impact_level ?? matrix.legacyToLevel(ticket.impact));
        const uL = body.urgency_level !== undefined ? Number(body.urgency_level)
          : (ticket.urgency_level ?? matrix.legacyToLevel(ticket.urgency));
        if (!matrix.isLevel(iL) || !matrix.isLevel(uL)) throw httpError(400, 'Impact and urgency must be 1–5');
        if (iL !== ticket.impact_level || uL !== ticket.urgency_level) {
          await auditLog(client, {
            ticketId: ticket.id, userId: user.id, action: 'priority_matrix_change',
            oldValue: `impact ${ticket.impact_level ?? '-'} / urgency ${ticket.urgency_level ?? '-'}`,
            newValue: `impact ${iL} / urgency ${uL}`,
          });
        }
        updates.impact_level = iL;
        updates.urgency_level = uL;
        imp = updates.impact = matrix.levelToLegacy(iL);
        urg = updates.urgency = matrix.levelToLegacy(uL);
        updates.computed_priority = matrix.priorityFromLevels(iL, uL);
        updates.effective_priority = ticket.priority_override ?? updates.computed_priority;
      } else {
        if ((isAdmin || isSubmitter) && body.impact !== undefined) { imp = Number(body.impact); updates.impact = imp; }
        if ((isAdmin || isSubmitter) && body.urgency !== undefined) { urg = Number(body.urgency); updates.urgency = urg; }
        if (updates.impact !== undefined || updates.urgency !== undefined) {
          // The classic pair now drives priority; drop any 5-step levels.
          updates.impact_level = null;
          updates.urgency_level = null;
          updates.computed_priority = computePriority(imp, urg);
          updates.effective_priority = ticket.priority_override ?? updates.computed_priority;
        }
      }

      if (isAdmin && body.priority_override !== undefined) {
        const old = ticket.priority_override;
        const ovr = body.priority_override === null || body.priority_override === '' ? null : Number(body.priority_override);
        if (ovr !== null && (!Number.isInteger(ovr) || ovr < 1 || ovr > 5)) throw httpError(400, 'priority_override must be 1–5');
        updates.priority_override = ovr;
        updates.effective_priority = ovr ?? updates.computed_priority ?? ticket.computed_priority;
        await auditLog(client, { ticketId: ticket.id, userId: user.id, action: 'priority_override', oldValue: String(old), newValue: String(ovr) });
      }

      if (isAdmin && body.internal_status !== undefined) {
        if (ticket.followup_at && body.internal_status !== ticket.internal_status) {
          throw Object.assign(
            new Error('Cannot change status while a follow-up reminder is pending. Cancel it or wait for it to fire.'),
            { httpStatus: 409 }
          );
        }
        const old = ticket.internal_status;
        const nextStatus = body.internal_status;
        // Dependencies: work can't start while a blocker is incomplete.
        if (nextStatus !== old) await deps.assertCanStart(client, ticket.id, nextStatus);
        updates.internal_status = nextStatus;
        await auditLog(client, {
          ticketId: ticket.id, userId: user.id,
          action: 'status_change', oldValue: old, newValue: nextStatus,
          ...(autoAdvance?.internalStatus === nextStatus
            ? { note: `Mirrored external ${autoAdvance.externalStatus} after vendor ref was added` }
            : {}),
        });
        if (nextStatus === 'Reopened') {
          await auditLog(client, { ticketId: ticket.id, userId: user.id, action: 'reopened', note: 'Ticket reopened' });
          // Reopening a ticket that's (or was) escalated to a vendor bumps the
          // external side back to In Progress — the vendor's work resumes.
          // No external ref attached → purely internal reopen, leave external
          // status alone.
          if (ticket.external_ticket_ref && body.external_status === undefined && ticket.external_status !== 'In Progress') {
            updates.external_status = 'In Progress';
            updates.external_updated_at = new Date().toISOString();
            await auditLog(client, {
              ticketId: ticket.id, userId: user.id, action: 'external_status_update',
              oldValue: ticket.external_status, newValue: 'In Progress',
              note: 'Reopened with external ticket attached — external bumped to In Progress',
            });
          }
        }
        // Alert-side ack: an alert-driven ticket moving OUT of Open
        // signals "human has it" — flip the linked alert from firing
        // to acknowledged so it drops off the default Problems board.
        // Suppressed alerts are left alone (admin explicitly hid them).
        // Recovered/acknowledged stay where they are. The alert's
        // refire path will lift it back to firing if the underlying
        // condition reasserts.
        if (old === 'Open' && nextStatus !== 'Open') {
          try {
            await client.query(
              `UPDATE alerts SET state = 'acknowledged'
                WHERE ticket_id = $1 AND state = 'firing'`,
              [ticket.id]
            );
          } catch (e) {
            console.warn('alert auto-ack on ticket transition failed:', e.message);
          }
        }
        // Track resolved_at — drives the auto-close grace window AND
        // stops the SLA resolve clock. Stamp on entering either a
        // resolved_pending_close-tagged status OR any terminal status
        // (direct Open -> Closed without going through Resolved must
        // still close the resolve clock, otherwise tickWarnings keeps
        // firing on a closed ticket — see INC-0002 incident).
        // Reopening / moving back to a non-resolved non-terminal
        // status clears resolved_at so the clock resumes.
        const tagRow = await client.query(
          `SELECT semantic_tag, is_terminal FROM statuses WHERE kind='internal' AND name=$1`,
          [nextStatus]
        );
        const tag = tagRow.rows[0]?.semantic_tag || null;
        const isTerminal = !!tagRow.rows[0]?.is_terminal;
        if (tag === 'resolved_pending_close') {
          updates.resolved_at = new Date().toISOString();
        } else if (isTerminal) {
          // Preserve prior resolved_at if one exists (closing a previously
          // Resolved ticket shouldn't reset the resolve timestamp);
          // otherwise stamp NOW so the resolve clock stops here.
          updates.resolved_at = ticket.resolved_at || new Date().toISOString();
        } else {
          updates.resolved_at = null;
        }
        // Kill any pending response-SLA timer on resolve/close. A ticket
        // that resolved before anyone manually replied (transient alert
        // that recovered, duplicate that got closed, etc.) was tripping
        // the response-breach query every minute during the grace
        // window — surfacing a breach the team can't act on. Stamp
        // sla_first_response_at when it's still NULL on resolve/close
        // so the query's `sla_first_response_at IS NULL` predicate stops
        // matching, AND clear any prior warned flag so a future reopen
        // doesn't carry the warn state over.
        if ((tag === 'resolved_pending_close' || isTerminal) && !ticket.sla_first_response_at) {
          updates.sla_first_response_at = new Date().toISOString();
          if (ticket.sla_response_warned) updates.sla_response_warned = false;
          if (ticket.sla_response_warned_at) updates.sla_response_warned_at = null;
        }
        // SLA pause/resume on transitions into / out of awaiting_input
        // or on_hold tagged statuses. Done in the same transaction so
        // the pause-second accounting stays consistent with the audit
        // row above.
        await sla.onStatusChange(client, {
          ticketId: ticket.id,
          oldStatus: old,
          newStatus: body.internal_status,
        });
        // Hold / resolved / terminal pauses every running time-tracking
        // timer on the ticket. Nothing resumes them automatically.
        await require('../services/timeTracking').pauseForStatus(client, {
          ticketId: ticket.id, statusName: nextStatus, tag, isTerminal,
        });
        // Follow-up timer lives on pending_review states. Defensive
        // clear on any move out of pending_review (the in-flight guard
        // above already blocks transitions while followup_at is set).
        const oldTag = await client.query(
          `SELECT semantic_tag FROM statuses WHERE kind='internal' AND name=$1`,
          [ticket.internal_status]
        );
        if (oldTag.rows[0]?.semantic_tag === 'pending_review' && tag !== 'pending_review') {
          updates.followup_at = null;
          updates.followup_user_id = null;
        }
      }

      if (isAdmin && body.external_status !== undefined) {
        const old = ticket.external_status;
        updates.external_status = body.external_status;
        updates.external_updated_at = new Date().toISOString();
        await auditLog(client, {
          ticketId: ticket.id, userId: user.id, action: 'external_status_update',
          oldValue: old, newValue: body.external_status,
          ...(autoAdvance ? { note: 'Auto-advanced: vendor ticket ref added' } : {}),
        });
        if (body.external_status === 'Resolved') {
          updates.internal_status = 'Pending Review';
          updates.flagged_for_review = true;
          await auditLog(client, { ticketId: ticket.id, userId: user.id, action: 'status_change', oldValue: ticket.internal_status, newValue: 'Pending Review', note: 'External partner marked resolved — flagged for review' });
          await systemComment(client, ticket.id, 'The external partner has marked this issue as Resolved. Please review and confirm the fix, then close or reopen this ticket.');
        }
      }

      if (isAdmin && body.external_ticket_ref !== undefined) updates.external_ticket_ref = body.external_ticket_ref;
      // Site the ticket is for. Drives per-location business hours for
      // escalation delays from here on; due-at stamps already set stay.
      if (isAdmin && body.location_id !== undefined) {
        const next = body.location_id ? Number(body.location_id) : null;
        if (next !== null && (!Number.isInteger(next) || next <= 0)) {
          throw Object.assign(new Error('location_id must be a location id or null'), { httpStatus: 400 });
        }
        if (next !== (ticket.location_id ?? null)) {
          updates.location_id = next;
          await auditLog(client, {
            ticketId: ticket.id, userId: user.id, action: 'location_change',
            oldValue: ticket.location_id == null ? null : String(ticket.location_id),
            newValue: next == null ? null : String(next),
          });
        }
      }
      if (isAdmin && body.review_note !== undefined) updates.review_note = body.review_note;
      if (isAdmin && body.flagged_for_review !== undefined) updates.flagged_for_review = !!body.flagged_for_review;
      // Per-ticket "mute the vendor" toggle. Vendor replies still land
      // in the thread, but arrive with is_muted=TRUE (the UI collapses
      // them) and don't ping followers. Admin/Manager can un-mute any
      // single comment they decide is relevant.
      if ((isAdmin || user.role === 'Manager') && body.auto_mute_vendor_replies !== undefined) {
        updates.auto_mute_vendor_replies = !!body.auto_mute_vendor_replies;
        await auditLog(client, {
          ticketId: ticket.id, userId: user.id,
          action: 'auto_mute_vendor_replies_change',
          oldValue: String(ticket.auto_mute_vendor_replies),
          newValue: String(!!body.auto_mute_vendor_replies),
        });
      }

      if (isAdmin && body.blocker_type !== undefined) {
        const oldBlocker = ticket.blocker_type;
        updates.blocker_type = body.blocker_type || null;
        if (body.blocker_type === 'internal') {
          updates.blocked_by_ticket = body.blocked_by_ticket ? Number(body.blocked_by_ticket) : null;
          updates.internal_blocker_note = null;
        } else if (body.blocker_type === 'internal_input') {
          updates.internal_blocker_note = body.internal_blocker_note || null;
          updates.blocked_by_ticket = null;
          if (ticket.internal_status !== 'Awaiting Input') {
            updates.internal_status = 'Awaiting Input';
            await auditLog(client, { ticketId: ticket.id, userId: user.id, action: 'status_change', oldValue: ticket.internal_status, newValue: 'Awaiting Input', note: 'Blocker set: team input required' });
          }
        } else if (!body.blocker_type) {
          updates.blocked_by_ticket = null;
          updates.internal_blocker_note = null;
          if (ticket.internal_status === 'Awaiting Input') {
            updates.internal_status = 'In Progress';
            await auditLog(client, { ticketId: ticket.id, userId: user.id, action: 'status_change', oldValue: 'Awaiting Input', newValue: 'In Progress', note: 'Blocker cleared' });
          }
        }
        await auditLog(client, { ticketId: ticket.id, userId: user.id, action: 'blocker_change', oldValue: oldBlocker, newValue: body.blocker_type || null });
      }

      // Due date + source: handler-set. A due-date change re-applies the
      // SLA due-date rule after the write (sla.applyDueDateRule).
      let dueChanged = false;
      if (isAdmin && body.due_at !== undefined) {
        let next = null;
        if (body.due_at !== null && body.due_at !== '') {
          const d = new Date(body.due_at);
          if (isNaN(d.getTime())) throw Object.assign(new Error('due_at must be a date/time'), { httpStatus: 400 });
          next = d.toISOString();
        }
        const prev = ticket.due_at ? new Date(ticket.due_at).toISOString() : null;
        if (prev !== next) {
          updates.due_at = next;
          dueChanged = true;
          await auditLog(client, { ticketId: ticket.id, userId: user.id, action: 'due_date_change', oldValue: prev, newValue: next });
        }
      }
      if (isAdmin && body.start_at !== undefined) {
        let next = null;
        if (body.start_at !== null && body.start_at !== '') {
          const d = new Date(body.start_at);
          if (isNaN(d.getTime())) throw Object.assign(new Error('start_at must be a date/time'), { httpStatus: 400 });
          next = d.toISOString();
        }
        const prev = ticket.start_at ? new Date(ticket.start_at).toISOString() : null;
        if (prev !== next) {
          updates.start_at = next;
          await auditLog(client, { ticketId: ticket.id, userId: user.id, action: 'start_date_change', oldValue: prev, newValue: next });
        }
      }
      // Project management: time needed, and keeping a task's duration
      // when its start moves (a 3-day slip finishes 3 days later too).
      const planned = isAdmin && ticket.project_id
        ? (await client.query('SELECT project_management, estimate_default_unit FROM projects WHERE id = $1', [ticket.project_id])).rows[0]
        : null;
      const isPlanned = planned?.project_management === true;
      if (isPlanned && (body.estimate_value !== undefined || body.estimate_unit !== undefined)) {
        let v = body.estimate_value !== undefined ? body.estimate_value : ticket.estimate_value;
        let unit = body.estimate_unit !== undefined ? body.estimate_unit : ticket.estimate_unit;
        if (v === null || v === '') { v = null; unit = null; } else {
          v = Number(v);
          if (!Number.isFinite(v) || v <= 0 || v > 100000) throw httpError(400, 'Time needed must be a positive number');
          unit = unit || planned.estimate_default_unit
            || (await require('../services/timeTracking').getSettings()).estimate_default_unit || 'days';
          if (!schedule.UNITS.includes(unit)) throw httpError(400, 'Time needed unit must be minutes, hours or days');
        }
        const prevV = ticket.estimate_value == null ? null : Number(ticket.estimate_value);
        if (prevV !== v || (ticket.estimate_unit || null) !== (unit || null)) {
          updates.estimate_value = v;
          updates.estimate_unit = unit;
          await auditLog(client, {
            ticketId: ticket.id, userId: user.id, action: 'estimate_change',
            oldValue: prevV == null ? null : `${prevV} ${ticket.estimate_unit}`,
            newValue: v == null ? null : `${v} ${unit}`,
          });
        }
      }
      if (isPlanned && body.due_at === undefined
          && ((updates.start_at !== undefined && updates.start_at) || (updates.estimate_value !== undefined && updates.estimate_value != null))) {
        const bh = await schedule.calendarFor(client, ticket.project_id);
        const dur = updates.estimate_value !== undefined
          ? schedule.estimateMinutes(updates.estimate_value, updates.estimate_unit, bh)
          : schedule.durationOf(ticket, bh);
        const startFrom = updates.start_at !== undefined ? updates.start_at : (ticket.start_at || new Date());
        if (dur != null && dur > 0) {
          const next = schedule.add(schedule.nextWorkStart(startFrom, bh), dur, bh).toISOString();
          const prev = ticket.due_at ? new Date(ticket.due_at).toISOString() : null;
          if (next !== prev) {
            updates.due_at = next;
            dueChanged = true;
            await auditLog(client, { ticketId: ticket.id, userId: user.id, action: 'due_date_change', oldValue: prev, newValue: next, note: 'Kept the time needed' });
          }
        }
      }
      {
        const start = updates.start_at !== undefined ? updates.start_at : (ticket.start_at ? new Date(ticket.start_at).toISOString() : null);
        const due = updates.due_at !== undefined ? updates.due_at : (ticket.due_at ? new Date(ticket.due_at).toISOString() : null);
        if ((updates.start_at !== undefined || updates.due_at !== undefined) && start && due && start > due) {
          throw Object.assign(new Error('The start date is after the due date'), { httpStatus: 400 });
        }
      }
      if (isAdmin && body.source !== undefined && body.source !== ticket.source) {
        if (!isSource(body.source)) throw Object.assign(new Error('invalid source'), { httpStatus: 400 });
        updates.source = body.source;
        await auditLog(client, { ticketId: ticket.id, userId: user.id, action: 'source_change', oldValue: ticket.source, newValue: body.source });
      }

      if (Object.keys(updates).length === 0) return ticket;
      updates.updated_at = new Date().toISOString();

      // Split sensitive vs pass-through fields, then encrypt the sensitive
      // ones via buildWritePatch so writes go to *_enc when mode='standard'.
      const SENSITIVE = new Set(['title', 'description', 'review_note', 'internal_blocker_note', 'resolution_summary']);
      const plainObj = {};
      const passthrough = {};
      for (const [k, v] of Object.entries(updates)) {
        if (SENSITIVE.has(k)) plainObj[k] = v; else passthrough[k] = v;
      }
      const sensitivePatch = await buildWritePatch(client, 'tickets', plainObj);
      const updMode = await getMode(client);
      const extraCols = [];
      const extraVals = [];
      if ('title' in plainObj) {
        extraCols.push('title_blind_idx');
        extraVals.push(updMode === 'standard' ? blindIndex.buildIndex(plainObj.title) : null);
      }
      const finalCols = [...Object.keys(passthrough), ...sensitivePatch.cols, ...extraCols];
      const finalVals = [...Object.values(passthrough), ...sensitivePatch.values, ...extraVals];
      const setClauses = finalCols.map((k, i) => `${k} = $${i + 1}`).join(', ');

      await client.query(
        `UPDATE tickets SET ${setClauses} WHERE id = $${finalCols.length + 1}`,
        [...finalVals, ticket.id]
      );
      if (dueChanged) await sla.applyDueDateRule(client, ticket.id);
      // A slip pushes back the work waiting on this ticket.
      if (isPlanned && (updates.start_at !== undefined || updates.due_at !== undefined)) {
        scheduleMoved = await schedule.cascadeFrom(client, ticket.id, user.id);
      }

      // Apply AI rewrite log if client passed one (description / title
      // was rewritten via the modal). Snapshot metadata onto the ticket
      // so the badge surfaces in the timeline.
      if (body.ai_rewrite_log_id) {
        try {
          const aiRewrite = require('../services/aiRewrite');
          const meta = await aiRewrite.applyRewriteLog({
            logId: Number(body.ai_rewrite_log_id),
            userId: user.id,
            table: 'tickets',
            rowId: ticket.id,
            client,
          });
          if (meta) {
            await client.query(
              `UPDATE tickets
                  SET ai_provider = $1, ai_model = $2,
                      ai_input_tokens = $3, ai_output_tokens = $4,
                      ai_tone = $5, ai_verbosity = $6, ai_eli5 = $7,
                      ai_publish_consent = $8,
                      ai_project_context_used = $9
                WHERE id = $10`,
              [meta.provider, meta.model, meta.input_tokens, meta.output_tokens,
               meta.tone, meta.verbosity, meta.eli5, meta.publish_consent,
               meta.project_context_used, ticket.id]
            );
          }
        } catch (err) {
          console.error('apply ai_rewrite_log (ticket) failed:', err.message);
        }
      }

      const updResult = await client.query(`
        SELECT t.*,
          proj.name as project_name, proj.prefix as project_prefix,
          proj.has_external_vendor as project_has_external_vendor,
          proj.project_management as project_management, proj.workstreams_enabled as project_workstreams_enabled,
          ws.code as workstream_code, ws.title as workstream_title,
          sub.display_name as submitted_by_name,
          asgn.display_name as assigned_to_name,
          bt.internal_ref as blocking_ticket_ref, bt.title as blocking_ticket_title,
          bt.title_enc as blocking_ticket_title_enc, bt.internal_status as blocking_ticket_status,
          ast.hostname as asset_hostname, ast.serial as asset_serial,
          loc.name as location_name,
          tf.name as form_name, tfc.name as form_category_name
        FROM tickets t
        LEFT JOIN projects proj ON t.project_id = proj.id
        LEFT JOIN ticket_forms tf ON tf.id = t.form_id
        LEFT JOIN ticket_categories tfc ON tfc.id = tf.category_id
        LEFT JOIN users sub ON t.submitted_by = sub.id
        LEFT JOIN users asgn ON t.assigned_to = asgn.id
        LEFT JOIN tickets bt ON t.blocked_by_ticket = bt.id
        LEFT JOIN assets ast ON t.asset_id = ast.id
        LEFT JOIN locations loc ON t.location_id = loc.id
        LEFT JOIN project_workstreams ws ON ws.id = t.workstream_id
        WHERE t.id = $1
      `, [ticket.id]);

      const row = updResult.rows[0];
      await decryptRow('tickets', row, { aliases: TICKET_JOIN_ALIASES });
      return row;
    });

    // Taking a ticket (assigning it to yourself) can auto-start your
    // timer. Awaited so the client's refetch sees it; failure never
    // blocks the update.
    if (
      body.assigned_to !== undefined &&
      isAdmin &&
      updated.assigned_to === user.id &&
      ticket.assigned_to !== user.id
    ) {
      await require('../services/timeTracking')
        .startTimer({ userId: user.id, ticketId: ticket.id, auto: true, trigger: 'take' })
        .catch((err) => console.error('time tracking auto-start on take:', err.message));
    }

    // A ticket that just completed may free the tickets waiting on it:
    // tell their assignees they can start.
    if (updated.internal_status !== ticket.internal_status) {
      notifyUnblocked(updated, user).catch((err) => console.error('dependency unblock notify:', err.message));
    }

    // Post-commit, best-effort directory enrichment for an email-only
    // submitter so the UI renders the resolved name right away.
    if (enrichSubmitterId) {
      try {
        const { enrichExistingUser } = require('../services/userAutoProvision');
        const u = await enrichExistingUser(enrichSubmitterId);
        if (u?.display_name && updated.submitted_by === enrichSubmitterId) {
          updated.submitted_by_name = u.display_name;
        }
      } catch (err) {
        console.warn('submitter enrich failed:', err.message);
      }
    }

    // The client replaces its ticket state with this response, so it must
    // carry the same custom_fields as GET /:id — otherwise any status /
    // assignee / priority edit blanks the custom-field values on screen.
    try {
      const reveal = ['Admin', 'Manager', 'Tech'].includes(user.role);
      updated.custom_fields = await ticketCustomFields.readValues(pool, ticket.id, { reveal });
    } catch (err) {
      console.error('ticket patch: custom_fields read failed:', err.message);
    }

    // A priority change can change which vendor support channels suit the
    // ticket (e.g. phone at P2 and above): note the new ones. Awaited so a
    // refetch of notes sees it; it never fails the update.
    if (updated.effective_priority !== ticket.effective_priority) {
      await vendorSupport.autoPrompt(ticket.id, { reason: 'priority' });
    }

    if (scheduleMoved.length) updated.schedule_moved = scheduleMoved;
    res.json(updated);

    // Fire notifications async (don't block response)
    if (body.internal_status && body.internal_status !== ticket.internal_status) {
      fanoutStatusChange(pool, {
        ticket: updated,
        oldStatus: ticket.internal_status,
        newStatus: body.internal_status,
        actorId: user.id,
      }).catch(() => {});
      if (body.internal_status === 'Pending Review') {
        fanoutPendingReview(pool, { ticket: updated, actorId: user.id }).catch(() => {});
      }
      // Vendor-bound: 'Closed' uses the ticket_resolved template, every
      // other transition uses status_change. The template renderer
      // falls back to the next-best match if the specific event has
      // no template configured.
      const event = body.internal_status === 'Closed' ? 'ticket_resolved' : 'status_change';
      sendVendorEmail({ eventType: event, ticketId: ticket.id, actorId: user.id })
        .catch(err => console.error('vendor outbound failed:', err.message));
    }
    // external_status → Resolved sets internal_status to Pending Review
    if (body.external_status === 'Resolved' && ticket.internal_status !== 'Pending Review') {
      fanoutPendingReview(pool, { ticket: updated, actorId: user.id }).catch(() => {});
    }
    // Email the assignee when assigned_to changes to a new non-null user.
    if (
      body.assigned_to !== undefined &&
      updated.assigned_to &&
      updated.assigned_to !== ticket.assigned_to
    ) {
      fanoutAssignment(pool, {
        ticket: updated,
        assigneeId: updated.assigned_to,
        actorId: user.id,
        actorName: user.displayName,
      }).catch(err => console.error('fanoutAssignment failed:', err.message));
    }
  } catch (err) {
    if (err.httpStatus) return res.status(err.httpStatus).json({ error: err.message });
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tickets/:id/followup — schedule (or update) a follow-up
// reminder N days from now. Admin/Manager only. Only meaningful while
// ticket sits in a resolved_pending_close state; cleared automatically
// on status change. DELETE clears it.
router.post('/:id/followup', requireAuth, requireRole('Admin', 'Manager', 'Tech'), async (req, res) => {
  try {
    const days = Math.max(1, Math.floor(Number(req.body?.days || 0)));
    if (!days || !Number.isFinite(days)) return res.status(400).json({ error: 'days must be a positive integer' });
    const r = await pool.query(`
      UPDATE tickets SET followup_at = NOW() + ($1 || ' days')::interval,
                         followup_user_id = $2,
                         updated_at = NOW()
       WHERE id = $3
       RETURNING followup_at, followup_user_id
    `, [days, req.session.user.id, req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    await pool.query(
      `INSERT INTO audit_log (ticket_id, user_id, action, note)
       VALUES ($1, $2, 'followup_scheduled', $3)`,
      [req.params.id, req.session.user.id, `Follow-up reminder in ${days} day(s)`]
    );
    res.json(r.rows[0]);
  } catch (err) {
    console.error('followup schedule error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.delete('/:id/followup', requireAuth, requireRole('Admin', 'Manager', 'Tech'), async (req, res) => {
  try {
    await pool.query(
      `UPDATE tickets SET followup_at = NULL, followup_user_id = NULL, updated_at = NOW() WHERE id = $1`,
      [req.params.id]
    );
    await pool.query(
      `INSERT INTO audit_log (ticket_id, user_id, action, note)
       VALUES ($1, $2, 'followup_cancelled', 'Follow-up reminder cancelled')`,
      [req.params.id, req.session.user.id]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('followup cancel error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tickets/bulk — apply the same set of updates to many tickets.
// Admin only. Body: { ids: int[], status?: string, assigned_to?: int|null,
// project_id?: int }. At least one update field is required. Each ticket
// is processed in its own transaction so a single failure doesn't roll
// back the batch. Vendor outbound is intentionally skipped (too noisy
// for bulk); status-change + assignment in-app/push/email notifications
// still fire (gated by recipient prefs as usual).
router.post('/bulk', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const user = req.session.user;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
    if (!ids.length) return res.status(400).json({ error: 'ids required' });
    if (ids.length > 500) return res.status(400).json({ error: 'Bulk capped at 500 tickets per call' });

    const newStatus = typeof req.body?.status === 'string' && req.body.status.trim() ? req.body.status.trim() : null;
    const hasAssignee = req.body?.assigned_to !== undefined;
    const newAssignee = hasAssignee
      ? (req.body.assigned_to === null ? null : Number(req.body.assigned_to))
      : undefined;
    const targetProjectId = req.body?.project_id !== undefined && req.body.project_id !== null
      ? Number(req.body.project_id) : null;

    if (!newStatus && !hasAssignee && !targetProjectId) {
      return res.status(400).json({ error: 'At least one update field required (status, assigned_to, project_id)' });
    }
    if (hasAssignee && newAssignee !== null && (!Number.isInteger(newAssignee) || newAssignee <= 0)) {
      return res.status(400).json({ error: 'assigned_to must be a user id or null' });
    }
    if (targetProjectId !== null && (!Number.isInteger(targetProjectId) || targetProjectId <= 0)) {
      return res.status(400).json({ error: 'project_id must be a positive integer' });
    }

    let targetProj = null;
    if (targetProjectId) {
      const r = await pool.query(`SELECT id, name, prefix, status FROM projects WHERE id = $1`, [targetProjectId]);
      if (!r.rows[0]) return res.status(404).json({ error: 'Target project not found' });
      if (r.rows[0].status !== 'active') return res.status(400).json({ error: 'Target project is archived' });
      targetProj = r.rows[0];
    }

    let validatedAssigneeName = null;
    if (hasAssignee && newAssignee !== null) {
      const u = await pool.query(`SELECT id, display_name FROM users WHERE id = $1 AND status = 'active'`, [newAssignee]);
      if (!u.rows[0]) return res.status(400).json({ error: 'Assignee not found or inactive' });
      validatedAssigneeName = u.rows[0].display_name;
    }

    const updated = [];
    const skipped = [];
    const notifyStatusList = []; // {ticketId, oldStatus, newStatus}
    const notifyAssignList = []; // {ticketId, assigneeId}

    for (const id of ids) {
      try {
        const result = await transaction(async (client) => {
          const tRes = await client.query(`SELECT * FROM tickets WHERE id = $1 FOR UPDATE`, [id]);
          const ticket = tRes.rows[0];
          if (!ticket) return { ok: false, reason: 'not_found' };

          const updates = {};
          let movedToRef = null;

          // Status change.
          if (newStatus && newStatus !== ticket.internal_status) {
            if (ticket.followup_at) {
              return { ok: false, reason: 'follow_up_pending' };
            }
            if (!(await projectStatuses.isAllowed(client, ticket.project_id, 'internal', newStatus))) {
              return { ok: false, reason: 'status_off_for_project' };
            }
            try {
              await deps.assertCanStart(client, ticket.id, newStatus);
            } catch (e) {
              if (e.httpStatus === 409) return { ok: false, reason: 'blocked_by_dependency' };
              throw e;
            }
            const old = ticket.internal_status;
            updates.internal_status = newStatus;
            await auditLog(client, { ticketId: ticket.id, userId: user.id, action: 'status_change', oldValue: old, newValue: newStatus, note: 'Bulk update' });
            if (newStatus === 'Reopened') {
              await auditLog(client, { ticketId: ticket.id, userId: user.id, action: 'reopened', note: 'Bulk reopen' });
            }
            // Alert-side ack: same as the single PATCH path. When the
            // ticket leaves Open, mark its linked firing alert as
            // acknowledged so it drops off the default Problems board.
            if (old === 'Open' && newStatus !== 'Open') {
              await client.query(
                `UPDATE alerts SET state = 'acknowledged'
                  WHERE ticket_id = $1 AND state = 'firing'`,
                [ticket.id]
              ).catch((e) => console.warn('bulk alert auto-ack failed:', e.message));
            }
            const tagRow = await client.query(`SELECT semantic_tag, is_terminal FROM statuses WHERE kind='internal' AND name=$1`, [newStatus]);
            const tag = tagRow.rows[0]?.semantic_tag || null;
            const isTerminal = !!tagRow.rows[0]?.is_terminal;
            await require('../services/timeTracking').pauseForStatus(client, {
              ticketId: ticket.id, statusName: newStatus, tag, isTerminal,
            });
            // Mirror single-ticket PATCH: terminal statuses (Closed) also
            // stop the resolve clock. Without this, SLA tickWarnings /
            // tickBreaches keep firing on bulk-closed tickets.
            if (tag === 'resolved_pending_close') {
              updates.resolved_at = new Date().toISOString();
            } else if (isTerminal) {
              updates.resolved_at = ticket.resolved_at || new Date().toISOString();
            } else {
              updates.resolved_at = null;
            }
            // Mirror single-ticket PATCH: kill the response-SLA timer on
            // resolve/close so bulk-resolved tickets don't trip the
            // breach query during the grace window.
            if ((tag === 'resolved_pending_close' || isTerminal) && !ticket.sla_first_response_at) {
              updates.sla_first_response_at = new Date().toISOString();
              if (ticket.sla_response_warned) updates.sla_response_warned = false;
              if (ticket.sla_response_warned_at) updates.sla_response_warned_at = null;
            }
            const oldTag = await client.query(`SELECT semantic_tag FROM statuses WHERE kind='internal' AND name=$1`, [ticket.internal_status]);
            if (oldTag.rows[0]?.semantic_tag === 'pending_review' && tag !== 'pending_review') {
              updates.followup_at = null;
              updates.followup_user_id = null;
            }
            notifyStatusList.push({ ticketId: ticket.id, oldStatus: old, newStatus });
          }

          // Assignment.
          if (hasAssignee && (newAssignee ?? null) !== (ticket.assigned_to ?? null)) {
            updates.assigned_to = newAssignee;
            await auditLog(client, {
              ticketId: ticket.id, userId: user.id, action: 'assignment_change',
              oldValue: String(ticket.assigned_to ?? ''), newValue: String(newAssignee ?? ''),
              note: 'Bulk update',
            });
            if (newAssignee && newAssignee !== user.id) {
              notifyAssignList.push({ ticketId: ticket.id, assigneeId: newAssignee });
            }
          }

          // Project move (re-issues internal_ref, detaches vendor contacts).
          if (targetProjectId && ticket.project_id !== targetProjectId) {
            const newRef = await nextInternalRef(client, targetProjectId);
            await client.query(
              `UPDATE tickets SET project_id = $1, internal_ref = $2, workstream_id = NULL WHERE id = $3`,
              [targetProjectId, newRef, ticket.id]
            );
            // Dependency links stay inside one project; project-management
            // projects run without SLA clocks.
            await client.query('DELETE FROM ticket_dependencies WHERE blocker_id = $1 OR blocked_id = $1', [ticket.id]);
            if (await sla.slaOffForProject(client, targetProjectId)) await sla.clearSla(client, ticket.id);
            const detached = await client.query(
              `DELETE FROM ticket_contacts WHERE ticket_id = $1 RETURNING contact_id`,
              [ticket.id]
            );
            await auditLog(client, {
              ticketId: ticket.id, userId: user.id, action: 'ticket_moved',
              oldValue: `${ticket.internal_ref} (project ${ticket.project_id})`,
              newValue: `${newRef} (project ${targetProjectId})`,
              note: `Bulk move to ${targetProj.name}; ${detached.rowCount} contact(s) detached`,
            });
            await systemComment(client, ticket.id,
              `Ticket moved (bulk) from project ID ${ticket.project_id} (was ${ticket.internal_ref}) to ${targetProj.name} as ${newRef}.`
            );
            movedToRef = newRef;
          }

          if (Object.keys(updates).length > 0) {
            updates.updated_at = new Date().toISOString();
            const cols = Object.keys(updates);
            const vals = Object.values(updates);
            const setClauses = cols.map((k, i) => `${k} = $${i + 1}`).join(', ');
            await client.query(`UPDATE tickets SET ${setClauses} WHERE id = $${cols.length + 1}`, [...vals, ticket.id]);
          }

          return { ok: true, id: ticket.id, oldRef: ticket.internal_ref, newRef: movedToRef };
        });

        if (result.ok) {
          updated.push({ id: result.id, old_ref: result.oldRef, new_ref: result.newRef });
        } else {
          skipped.push({ id, reason: result.reason });
        }
      } catch (err) {
        console.error(`bulk update ticket ${id} failed:`, err.message);
        skipped.push({ id, reason: 'error' });
      }
    }

    res.json({ updated, skipped });

    // Best-effort notifications. Hydrate the tickets minimally for fan-out
    // helpers (they need internal_ref + title to compose messages).
    if (notifyStatusList.length || notifyAssignList.length) {
      const allIds = Array.from(new Set([
        ...notifyStatusList.map(n => n.ticketId),
        ...notifyAssignList.map(n => n.ticketId),
      ]));
      const refRows = await pool.query(
        `SELECT id, internal_ref, title FROM tickets WHERE id = ANY($1::int[])`,
        [allIds]
      );
      await decryptRows('tickets', refRows.rows);
      const byId = new Map(refRows.rows.map(r => [r.id, r]));
      for (const { ticketId, oldStatus, newStatus } of notifyStatusList) {
        const t = byId.get(ticketId); if (!t) continue;
        fanoutStatusChange(pool, { ticket: t, oldStatus, newStatus, actorId: user.id })
          .catch(err => console.error('fanoutStatusChange (bulk) failed:', err.message));
      }
      for (const { ticketId, assigneeId } of notifyAssignList) {
        const t = byId.get(ticketId); if (!t) continue;
        fanoutAssignment(pool, { ticket: t, assigneeId, actorId: user.id, actorName: user.displayName })
          .catch(err => console.error('fanoutAssignment (bulk) failed:', err.message));
      }
    }
  } catch (err) {
    console.error('bulk update error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tickets/bulk/comment — add the same comment body to many tickets.
// Body: { ids: int[], body: string, is_external_visible?: bool, send_as?: 'submitter'|<user_id> }.
// Admin/Manager/Tech can post; only Admin/Manager can flag external (vendor) visibility.
// Each ticket gets its own comment row; fanout fires per ticket. Vendor outbound
// fires per ticket when is_external_visible=true and the ticket has contacts.
router.post('/bulk/comment', requireAuth, requireRole('Admin', 'Manager', 'Tech'), async (req, res) => {
  try {
    const user = req.session.user;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
    if (!ids.length) return res.status(400).json({ error: 'ids required' });
    if (ids.length > 500) return res.status(400).json({ error: 'Bulk capped at 500 tickets per call' });

    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    if (!body) return res.status(400).json({ error: 'Comment body required' });

    const wantsExternal = !!req.body?.is_external_visible;
    if (wantsExternal && !['Admin', 'Manager'].includes(user.role)) {
      return res.status(403).json({ error: 'Only Admin/Manager can mark a comment as vendor-visible' });
    }
    const sendAs = req.body?.send_as;

    const autoFollowRow = await pool.query(
      'SELECT preferences FROM users WHERE id = $1', [user.id]
    );
    const autoFollow = autoFollowRow.rows[0]?.preferences?.auto_follow_on_comment !== false;

    const posted = [];
    const skipped = [];

    for (const id of ids) {
      try {
        const tRes = await pool.query(
          'SELECT id, internal_ref, title, title_enc, submitted_by, project_id FROM tickets WHERE id = $1',
          [id]
        );
        const ticket = tRes.rows[0];
        if (!ticket || !(await canViewTicket(user, ticket.id))) { skipped.push({ id, reason: 'not_found' }); continue; }
        await decryptRow('tickets', ticket);

        const patch = await buildWritePatch(pool, 'comments', { body });
        const cols = ['ticket_id', 'user_id', 'is_external_visible', ...patch.cols];
        const values = [ticket.id, user.id, wantsExternal, ...patch.values];
        const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
        const ins = await pool.query(
          `INSERT INTO comments (${cols.join(', ')}) VALUES (${placeholders}) RETURNING id`,
          values
        );
        const commentId = ins.rows[0].id;

        await pool.query('UPDATE tickets SET updated_at = NOW() WHERE id = $1', [ticket.id]);

        if (autoFollow) {
          await pool.query(
            `INSERT INTO ticket_followers (ticket_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [ticket.id, user.id]
          );
        }

        posted.push({ id: ticket.id, comment_id: commentId, internal_ref: ticket.internal_ref });

        // SLA first-response stamp (skip self-reply by submitter).
        if (user.id !== ticket.submitted_by) {
          sla.markResponded(null, ticket.id)
            .catch(err => console.error('sla markResponded (bulk comment) failed:', err.message));
        }

        // Vendor outbound when externally visible.
        if (wantsExternal) {
          let vendorActorId = user.id;
          if (sendAs === 'submitter' && ticket.submitted_by) {
            vendorActorId = ticket.submitted_by;
          } else {
            const numeric = Number(sendAs);
            if (Number.isInteger(numeric) && numeric > 0) {
              const u = await pool.query(
                `SELECT id FROM users WHERE id = $1 AND status = 'active'`, [numeric]
              );
              if (u.rows[0]) vendorActorId = u.rows[0].id;
            }
          }
          sendVendorEmail({
            eventType: 'new_comment',
            ticketId: ticket.id,
            actorId: vendorActorId,
            commentId,
          }).catch(err => console.error('vendor outbound (bulk comment) failed:', err.message));
        }

        // In-app/push/email fanout per ticket, mentions split off.
        (async () => {
          try {
            const mentioned = await resolveMentions(body, {
              excludeUserId: user.id,
              projectId: ticket.project_id,
            });
            const mentionedIds = mentioned.map(m => m.id);
            await Promise.all([
              fanoutNewComment(pool, {
                ticket,
                comment: body,
                commentId,
                actorId: user.id,
                actorName: user.displayName,
                excludeUserIds: mentionedIds,
              }).catch(err => console.error('fanoutNewComment (bulk) failed:', err.message)),
              mentioned.length
                ? fanoutMention(pool, {
                    ticket,
                    comment: body,
                    commentId,
                    mentionedUsers: mentioned,
                    actorId: user.id,
                    actorName: user.displayName,
                  }).catch(err => console.error('fanoutMention (bulk) failed:', err.message))
                : null,
            ]);
          } catch (err) {
            console.error('bulk comment fanout failed:', err.message);
          }
        })();
      } catch (err) {
        console.error(`bulk comment ticket ${id} failed:`, err.message);
        skipped.push({ id, reason: 'error' });
      }
    }

    res.json({ posted, skipped });
  } catch (err) {
    console.error('bulk comment error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Re-home a ticket into another project inside an open transaction:
// re-issue internal_ref from the target's counter, detach project-scoped
// vendor contacts, audit. Callers add their own system comment. Shared by
// POST /:id/move and POST /:id/apply-form.
async function moveTicketToProject(client, { ticket, target, userId }) {
  const newRef = await nextInternalRef(client, target.id);
  await client.query(
    `UPDATE tickets SET project_id = $1, internal_ref = $2, workstream_id = NULL, updated_at = NOW() WHERE id = $3`,
    [target.id, newRef, ticket.id]
  );
  // Dependency links stay inside one project; project-management projects
  // run without SLA clocks.
  await client.query('DELETE FROM ticket_dependencies WHERE blocker_id = $1 OR blocked_id = $1', [ticket.id]);
  if (await sla.slaOffForProject(client, target.id)) await sla.clearSla(client, ticket.id);
  // Vendor contacts are project-scoped — drop them on move.
  const detached = await client.query(
    `DELETE FROM ticket_contacts WHERE ticket_id = $1 RETURNING contact_id`,
    [ticket.id]
  );
  await auditLog(client, {
    ticketId: ticket.id, userId,
    action: 'ticket_moved',
    oldValue: `${ticket.internal_ref} (project ${ticket.project_id})`,
    newValue: `${newRef} (project ${target.id})`,
    note: `Moved to ${target.name}; ${detached.rowCount} contact(s) detached`,
  });
  return { newRef, detachedCount: detached.rowCount };
}

// Quote multi-line text as a markdown blockquote for system notes.
function mdQuote(text) {
  return String(text).split(/\r?\n/).map((l) => `> ${l}`).join('\n');
}

// POST /api/tickets/:id/apply-form — convert an existing ticket (typically
// one filed without a form) into a request type. Handlers only.
// Body: { form_id, custom_fields?: [{def_id, value}] }
//  - If the form belongs to another project, the ticket moves there first
//    (new ref, vendor contacts detached — same as /move).
//  - tickets.form_id is set; supplied values are written via the same path
//    as PATCH /:id/custom-fields. Required fields are NOT enforced here —
//    the agent may fill them later; the response lists what's still missing.
//  - The submitter's title/description are never overwritten. The form's
//    default title/description (template text) are posted in a system note
//    alongside a summary of what changed.
//  - Existing custom-field values are kept; fields shared with the new form
//    carry over.
router.post('/:id/apply-form', numericId, requireAuth, requireRole('Admin', 'Manager', 'Tech'), async (req, res) => {
  try {
    const user = req.session.user;
    const ticketId = Number(req.params.id);
    const formId = Number(req.body?.form_id);
    if (!Number.isInteger(formId) || formId <= 0) return res.status(400).json({ error: 'form_id required' });
    const items = req.body?.custom_fields;
    if (items !== undefined && !Array.isArray(items)) {
      return res.status(400).json({ error: 'custom_fields must be an array of {def_id, value}' });
    }

    const tk = await pool.query(
      `SELECT t.id, t.project_id, t.internal_ref, t.form_id,
              p.name AS project_name,
              oldf.name AS old_form_name, oldc.name AS old_category_name
         FROM tickets t
         JOIN projects p ON p.id = t.project_id
         LEFT JOIN ticket_forms oldf ON oldf.id = t.form_id
         LEFT JOIN ticket_categories oldc ON oldc.id = oldf.category_id
        WHERE t.id = $1`,
      [ticketId]
    );
    const ticket = tk.rows[0];
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });

    const fm = await pool.query(
      `SELECT f.id, f.name, f.enabled, f.default_title, f.default_description,
              c.name AS category_name, c.project_id,
              p.name AS project_name, p.status AS project_status
         FROM ticket_forms f
         JOIN ticket_categories c ON c.id = f.category_id
         JOIN projects p ON p.id = c.project_id
        WHERE f.id = $1`,
      [formId]
    );
    const form = fm.rows[0];
    if (!form || !form.enabled) return res.status(404).json({ error: 'Form not found or disabled' });
    if (form.project_status !== 'active') return res.status(400).json({ error: 'Form\'s project is archived' });
    if (ticket.form_id === form.id) return res.status(400).json({ error: 'Ticket already uses this form' });

    const moving = Number(form.project_id) !== Number(ticket.project_id);
    // Techs must belong to the ticket's current project and the form's
    // project. Admin/Manager can act across all projects.
    if (!['Admin', 'Manager'].includes(user.role)) {
      const need = [...new Set([ticket.project_id, form.project_id].map(Number))];
      const m = await pool.query(
        `SELECT project_id FROM project_members WHERE user_id = $1 AND project_id = ANY($2::int[])`,
        [user.id, need]
      );
      if (m.rows.length !== need.length) {
        return res.status(403).json({ error: 'You must be a member of the ticket\'s project and the form\'s project' });
      }
    }

    let badReq = null;
    let result = null;
    await transaction(async (client) => {
      let moved = null;
      if (moving) {
        moved = await moveTicketToProject(client, {
          ticket,
          target: { id: Number(form.project_id), name: form.project_name },
          userId: user.id,
        });
      }
      await client.query(`UPDATE tickets SET form_id = $1, updated_at = NOW() WHERE id = $2`, [form.id, ticketId]);

      let filled = [];
      if (Array.isArray(items) && items.length) {
        try {
          filled = await ticketCustomFields.applyTicketPatch(client, ticketId, form.id, items);
        } catch (e) {
          if (e.status === 400) { badReq = e.message; throw e; } // roll back the move too
          throw e;
        }
      }

      // Human labels for the note/audit (applyTicketPatch returns slugs).
      if (filled.length) {
        const bySlug = new Map((await ticketCustomFields.loadFormFields(client, form.id)).map((f) => [f.slug, f.label]));
        filled = filled.map((sl) => bySlug.get(sl) || sl);
      }
      const label = `${form.category_name} › ${form.name}`;
      await auditLog(client, {
        ticketId, userId: user.id,
        action: 'form_applied',
        oldValue: ticket.form_id ? `${ticket.old_category_name} › ${ticket.old_form_name}` : '',
        newValue: label,
        note: filled.length ? `Fields filled: ${filled.join(', ')}` : null,
      });

      const who = user.displayName || user.email;
      const lines = [`**Converted to request type: ${label}** by ${who}.`, ''];
      if (moved) {
        lines.push(`- Moved from **${ticket.project_name}** (was ${ticket.internal_ref}) to **${form.project_name}** as **${moved.newRef}**.`);
        if (moved.detachedCount) lines.push(`- ${moved.detachedCount} vendor contact(s) detached (project-scoped); re-attach as needed.`);
      }
      if (ticket.form_id) lines.push(`- Replaces previous request type: ${ticket.old_category_name} › ${ticket.old_form_name}. Existing field values were kept.`);
      if (filled.length) lines.push(`- Fields filled: ${filled.join(', ')}.`);
      lines.push('- The original request (title and description) is unchanged.');
      const tplTitle = (form.default_title || '').trim();
      const tplDesc = (form.default_description || '').trim();
      if (tplTitle || tplDesc) {
        lines.push('', '**Form template text:**', '');
        if (tplTitle) lines.push(mdQuote(`**${tplTitle}**`));
        if (tplTitle && tplDesc) lines.push('>');
        if (tplDesc) lines.push(mdQuote(tplDesc));
      }
      await systemComment(client, ticketId, lines.join('\n'));

      result = { moved, filled };
    }).catch((e) => { if (!badReq) throw e; });
    if (badReq) return res.status(400).json({ error: badReq });

    // Computed fields evaluate after commit (same as create). Best-effort.
    try {
      await ticketCustomFields.recomputeForTicket(pool, ticketId);
    } catch (e) {
      console.error('recompute computed fields (apply-form) failed:', e.message);
    }

    // What's still required and empty, so the UI can prompt the agent.
    const fields = await ticketCustomFields.loadFormFields(pool, form.id);
    const values = await ticketCustomFields.readValues(pool, ticketId, { reveal: true });
    const have = new Set(values
      .filter((v) => v.value != null && v.value !== '' && !(Array.isArray(v.value) && !v.value.length) && !(v.type === 'bool' && !v.value))
      .map((v) => v.def_id));
    const missing = fields.filter((f) => f.required && !f.computed && !have.has(f.def_id)).map((f) => f.label);

    res.json({
      ok: true,
      ticket_id: ticketId,
      form_id: form.id,
      moved: !!result.moved,
      old_ref: ticket.internal_ref,
      new_ref: result.moved ? result.moved.newRef : ticket.internal_ref,
      filled: result.filled,
      missing_required: missing,
      custom_fields: values,
    });
  } catch (err) {
    console.error('apply-form error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tickets/:id/move — relocate a ticket to a different project.
// Re-issues internal_ref from the target project's counter (old ref kept
// in audit log). Detaches vendor contacts (vendor scope = project).
// Auth: Admin/Manager any project; Submitter must be a member of BOTH
// the source and target projects.
router.post('/:id/move', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const targetProjectId = Number(req.body?.project_id);
    if (!Number.isInteger(targetProjectId) || targetProjectId <= 0) {
      return res.status(400).json({ error: 'project_id required' });
    }

    const t = await pool.query(
      `SELECT id, project_id, internal_ref FROM tickets WHERE id = $1`,
      [req.params.id]
    );
    if (!t.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    const ticket = t.rows[0];
    if (ticket.project_id === targetProjectId) {
      return res.status(400).json({ error: 'Ticket is already in that project' });
    }

    const targetProj = await pool.query(
      `SELECT id, name, prefix, status FROM projects WHERE id = $1`,
      [targetProjectId]
    );
    if (!targetProj.rows[0]) return res.status(404).json({ error: 'Target project not found' });
    if (targetProj.rows[0].status !== 'active') return res.status(400).json({ error: 'Target project is archived' });

    // Permission gate.
    const isPriv = ['Admin', 'Manager'].includes(user.role);
    if (!isPriv) {
      // Submitter (or other role) must belong to BOTH projects.
      const memberships = await pool.query(
        `SELECT project_id FROM project_members
          WHERE user_id = $1 AND project_id = ANY($2::int[])`,
        [user.id, [ticket.project_id, targetProjectId]]
      );
      const ids = new Set(memberships.rows.map(r => r.project_id));
      if (!ids.has(ticket.project_id) || !ids.has(targetProjectId)) {
        return res.status(403).json({ error: 'You must be a member of both the source and target projects' });
      }
    }

    const result = await transaction(async (client) => {
      const moved = await moveTicketToProject(client, { ticket, target: targetProj.rows[0], userId: user.id });
      await systemComment(
        client, ticket.id,
        `Ticket moved from project ID ${ticket.project_id} (was ${ticket.internal_ref}) to ${targetProj.rows[0].name} as ${moved.newRef}.`
      );
      return moved;
    });

    res.json({
      ok: true,
      ticket_id: ticket.id,
      old_ref: ticket.internal_ref,
      new_ref: result.newRef,
      detached_contacts: result.detachedCount,
    });
  } catch (err) {
    console.error('move ticket error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tickets/:id/notify-vendor — manually fire new_ticket vendor email
router.post('/:id/notify-vendor', requireAuth, requireRole('Admin', 'Manager', 'Tech'), async (req, res) => {
  try {
    const ticket = await pool.query('SELECT id, submitted_by FROM tickets WHERE id = $1', [req.params.id]);
    if (!ticket.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    const sendAs = req.body?.send_as;
    let actorId = req.session.user.id;
    if (sendAs === 'submitter' && ticket.rows[0].submitted_by) {
      actorId = ticket.rows[0].submitted_by;
    } else {
      const numeric = Number(sendAs);
      if (Number.isInteger(numeric) && numeric > 0) {
        const u = await pool.query(
          `SELECT id FROM users WHERE id = $1 AND status = 'active'`,
          [numeric]
        );
        if (u.rows[0]) actorId = u.rows[0].id;
      }
    }
    const result = await sendVendorEmail({ eventType: 'new_ticket', ticketId: Number(req.params.id), actorId });
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to send vendor notification' });
  }
});

// POST /api/tickets/:id/merge — Admin merges this ticket (loser) INTO
// the winner ticket (request body: { winner_id }). All comments,
// attachments, audit entries, vendor contacts, and followers are
// reassigned to the winner. Loser is closed with an audit row pointing
// at the winner; winner gets a "Merged in PROJECT-XX" audit row. Both
// tickets must exist in the same project.
router.post('/:id/merge', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const loserId = parseInt(req.params.id, 10);
    const winnerId = parseInt(req.body?.winner_id, 10);
    if (!winnerId || winnerId === loserId) {
      return res.status(400).json({ error: 'winner_id required and distinct from loser' });
    }
    const merged = await transaction(async (client) => {
      const both = await client.query(
        `SELECT id, internal_ref, project_id, internal_status, external_ticket_ref FROM tickets WHERE id = ANY($1::int[])`,
        [[loserId, winnerId]]
      );
      const loser  = both.rows.find(r => r.id === loserId);
      const winner = both.rows.find(r => r.id === winnerId);
      if (!loser || !winner) throw Object.assign(new Error('Ticket not found'), { http: 404 });
      if (loser.project_id !== winner.project_id) {
        throw Object.assign(new Error('Tickets must be in the same project'), { http: 400 });
      }

      // Preserve loser's external_ticket_ref by folding into winner's as
      // CSV. Winner's existing value (possibly already CSV from a prior
      // merge) keeps its slot; each loser token gets a `*old` suffix
      // unless already tagged. If only one side has a ref, copy/keep it.
      const winnerRef = (winner.external_ticket_ref || '').trim();
      const loserRef  = (loser.external_ticket_ref  || '').trim();
      if (winnerRef && loserRef) {
        const loserTokens = loserRef.split(',')
          .map(s => s.trim())
          .filter(Boolean)
          .map(t => t.endsWith('*old') ? t : `${t}*old`);
        const combined = [winnerRef, ...loserTokens].join(', ');
        await client.query(
          `UPDATE tickets SET external_ticket_ref = $1 WHERE id = $2`,
          [combined, winnerId]
        );
      } else if (!winnerRef && loserRef) {
        await client.query(
          `UPDATE tickets SET external_ticket_ref = $1 WHERE id = $2`,
          [loserRef, winnerId]
        );
      }

      // Reassign children. Followers and contacts use ON CONFLICT to
      // collapse duplicates that already exist on the winner.
      await client.query(`UPDATE comments      SET ticket_id = $1 WHERE ticket_id = $2`, [winnerId, loserId]);
      await client.query(`UPDATE attachments   SET ticket_id = $1 WHERE ticket_id = $2`, [winnerId, loserId]);
      await client.query(`UPDATE audit_log     SET ticket_id = $1 WHERE ticket_id = $2`, [winnerId, loserId]);
      await client.query(`
        INSERT INTO ticket_followers (ticket_id, user_id, created_at)
          SELECT $1, user_id, created_at FROM ticket_followers WHERE ticket_id = $2
          ON CONFLICT DO NOTHING
      `, [winnerId, loserId]);
      await client.query(`DELETE FROM ticket_followers WHERE ticket_id = $1`, [loserId]);
      await client.query(`
        INSERT INTO ticket_contacts (ticket_id, contact_id, added_by_user_id, added_at)
          SELECT $1, contact_id, added_by_user_id, added_at FROM ticket_contacts WHERE ticket_id = $2
          ON CONFLICT DO NOTHING
      `, [winnerId, loserId]);
      await client.query(`DELETE FROM ticket_contacts WHERE ticket_id = $1`, [loserId]);

      // Audit on both sides so the timeline records the operation. The
      // loser's audit was reassigned above, but a final entry on the
      // loser still helps if anyone visits its row directly via SQL.
      await client.query(
        `INSERT INTO audit_log (ticket_id, user_id, action, new_value, note)
         VALUES ($1, $2, 'merged_in', $3, $4)`,
        [winnerId, req.session.user.id, loser.internal_ref, `Merged in ${loser.internal_ref}`]
      );
      await client.query(
        `INSERT INTO audit_log (ticket_id, user_id, action, new_value, note)
         VALUES ($1, $2, 'merged_into', $3, $4)`,
        [loserId, req.session.user.id, winner.internal_ref, `Merged into ${winner.internal_ref}`]
      );

      // Close the loser. Plaintext title intentionally untouched so the
      // operation is reversible by manual SQL if absolutely necessary —
      // a "Merged into PROJECT-XX" annotation lives in audit only.
      await client.query(
        `UPDATE tickets SET internal_status = 'Closed', updated_at = NOW() WHERE id = $1`,
        [loserId]
      );
      // Bump winner's updated_at so it sorts to the top.
      await client.query(`UPDATE tickets SET updated_at = NOW() WHERE id = $1`, [winnerId]);

      return { winner_ref: winner.internal_ref, loser_ref: loser.internal_ref };
    });
    res.json({ ok: true, ...merged });
  } catch (err) {
    console.error(err);
    res.status(err.http || 500).json({ error: err.message || 'Database error' });
  }
});

// DELETE /api/tickets/:id
router.delete('/:id', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM tickets WHERE id = $1 RETURNING id', [req.params.id]);
    if (!result.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/tickets/:id/people — who to call about this ticket (#153):
// the requester and the contacts attached to it, with the phone numbers
// on file. Ticket handlers (Admin / Manager / Tech) who can see the
// ticket only. Per person: direct (DID), mobile, and the main line of
// their location with their extension when the location uses extensions.

// The main line a person's extension is dialled on: their site's own
// number when the site uses extensions, else the site it routes
// extensions through (locations.extension_location_id), else none — the
// extension is then internal use only. `row` carries the site (l.*) and
// routing site (xl_*) columns. site_phone is the site's own number, kept
// so older contacts whose stored phone is that number aren't offered
// twice.
function extensionLine(row, ext) {
  let phone = null;
  let via = null;
  if (row.use_extensions && row.location_phone) {
    phone = row.location_phone;
  } else if (row.xl_phone && row.xl_use_extensions && !row.xl_archived) {
    phone = row.xl_phone;
    via = row.xl_name || null;
  }
  return {
    location_phone: phone,
    ext_via: via,
    ext_internal_only: !!(ext && !phone),
    site_phone: row.location_phone || null,
  };
}

router.get('/:id/people', requireAuth, requireRole('Admin', 'Manager', 'Tech'), async (req, res) => {
  try {
    const ticketId = Number(req.params.id);
    const t = await pool.query('SELECT id, project_id, submitted_by FROM tickets WHERE id = $1', [ticketId]);
    if (!t.rows[0] || !(await canViewTicket(req.session.user, t.rows[0]))) {
      return res.status(404).json({ error: 'Ticket not found' });
    }
    const people = [];

    if (t.rows[0].submitted_by) {
      // Requester: their earliest company membership supplies title + site.
      const r = await pool.query(
        `SELECT u.id, u.display_name, u.email, u.role,
                u.phone_direct, u.phone_direct_enc, u.phone_extension, u.phone_mobile, u.phone_mobile_enc,
                m.role_label, m.company_id, c.kind AS company_kind, c.name AS company_name, c.name_enc AS company_name_enc,
                l.name AS location_name, l.phone AS location_phone, l.use_extensions,
                xl.name AS xl_name, xl.phone AS xl_phone, xl.use_extensions AS xl_use_extensions, xl.is_archived AS xl_archived
           FROM users u
           LEFT JOIN LATERAL (
             SELECT cm.* FROM company_members cm WHERE cm.user_id = u.id
              ORDER BY cm.added_at, cm.company_id LIMIT 1
           ) m ON TRUE
           LEFT JOIN companies c ON c.id = m.company_id
           LEFT JOIN locations l ON l.id = m.location_id
           LEFT JOIN locations xl ON xl.id = l.extension_location_id
          WHERE u.id = $1`,
        [t.rows[0].submitted_by]
      );
      await decryptRows('users', r.rows, { aliases: { company_name: 'companies.name' } });
      const u = r.rows[0];
      if (u) {
        people.push({
          kind: 'requester', id: u.id, name: u.display_name || u.email, email: u.email,
          // Internal users (members of an internal company) can be reached
          // on their extension alone in apps that dial internal extensions.
          internal: u.company_kind === 'internal',
          title: u.role_label || null, company_name: u.company_name || null,
          location_name: u.location_name || null, ...extensionLine(u, u.phone_extension),
          use_extensions: !!u.use_extensions, extension: u.phone_extension || null,
          direct: u.phone_direct || null, mobile: u.phone_mobile || null,
        });
      }
    }

    const cs = await pool.query(
      `SELECT ct.id, ct.name, ct.name_enc, ct.email, ct.email_enc, ct.phone, ct.phone_enc,
              ct.mobile, ct.mobile_enc, ct.extension, ct.role_title,
              co.name AS company_name, co.name_enc AS company_name_enc,
              l.name AS location_name, l.phone AS location_phone, l.use_extensions,
              xl.name AS xl_name, xl.phone AS xl_phone, xl.use_extensions AS xl_use_extensions, xl.is_archived AS xl_archived
         FROM ticket_contacts tc
         JOIN contacts ct ON ct.id = tc.contact_id
         JOIN companies co ON co.id = ct.company_id
         LEFT JOIN locations l ON l.id = ct.location_id
         LEFT JOIN locations xl ON xl.id = l.extension_location_id
        WHERE tc.ticket_id = $1
        ORDER BY tc.added_at ASC`,
      [ticketId]
    );
    await decryptRows('contacts', cs.rows, { aliases: { company_name: 'companies.name' } });
    for (const c of cs.rows) {
      people.push({
        kind: 'contact', id: c.id, name: c.name || c.email, email: c.email, internal: false,
        title: c.role_title || null, company_name: c.company_name || null,
        location_name: c.location_name || null, ...extensionLine(c, c.extension),
        use_extensions: !!c.use_extensions, extension: c.extension || null,
        direct: c.phone || null, mobile: c.mobile || null,
      });
    }
    res.json({ people });
  } catch (err) {
    console.error('ticket people error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/tickets/:id/contacts — vendor contacts on a ticket
router.get('/:id/contacts', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT c.*, co.id AS company_id, co.name AS company_name, co.name_enc AS company_name_enc,
             co.domain AS company_domain
        FROM ticket_contacts tc
        JOIN contacts c ON c.id = tc.contact_id
        JOIN companies co ON co.id = c.company_id
       WHERE tc.ticket_id = $1
       ORDER BY tc.added_at ASC
    `, [req.params.id]);
    await decryptRows('contacts', result.rows, {
      aliases: { company_name: 'companies.name' },
    });
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tickets/:id/contacts — link a contact to a ticket
router.post('/:id/contacts', requireAuth, requireRole('Admin', 'Manager', 'Tech', 'Submitter'), async (req, res) => {
  try {
    const { contact_id } = req.body || {};
    if (!contact_id) return res.status(400).json({ error: 'contact_id required' });
    const ticket = await pool.query(`SELECT id FROM tickets WHERE id = $1`, [req.params.id]);
    if (!ticket.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    const contact = await pool.query(
      `SELECT id FROM contacts WHERE id = $1 AND is_active = TRUE`,
      [Number(contact_id)]
    );
    if (!contact.rows[0]) return res.status(404).json({ error: 'Contact not found or inactive' });
    await pool.query(
      `INSERT INTO ticket_contacts (ticket_id, contact_id, added_by_user_id)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [Number(req.params.id), Number(contact_id), req.session.user.id]
    );
    res.status(201).json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// DELETE /api/tickets/:id/contacts/:contactId — unlink a contact
router.delete('/:id/contacts/:contactId', requireAuth, requireRole('Admin', 'Manager', 'Tech', 'Submitter'),
  async (req, res) => {
    try {
      const result = await pool.query(
        `DELETE FROM ticket_contacts WHERE ticket_id = $1 AND contact_id = $2 RETURNING ticket_id`,
        [req.params.id, req.params.contactId]
      );
      if (!result.rows[0]) return res.status(404).json({ error: 'Link not found' });
      res.json({ ok: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Database error' });
    }
  }
);

// GET /api/tickets/:id/audit
const TIME_AUDIT_ACTIONS = new Set(['time_logged', 'time_entry_deleted']);
router.get('/:id/audit', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT a.*, u.display_name as user_name
      FROM audit_log a
      LEFT JOIN users u ON a.user_id = u.id
      WHERE a.ticket_id = $1
      ORDER BY a.created_at ASC
    `, [req.params.id]);
    await decryptRows('audit_log', result.rows);
    // Time-tracking rows reveal private work logs — handlers only.
    const user = req.session.user;
    const proj = await pool.query('SELECT project_id FROM tickets WHERE id = $1', [req.params.id]);
    const handler = await isProjectHandler(pool, {
      userId: user.id, role: user.role, projectId: proj.rows[0]?.project_id,
    });
    res.json(handler ? result.rows : result.rows.filter((r) => !TIME_AUDIT_ACTIONS.has(r.action)));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/tickets/:id/source-email[?comment_id=N]
//
// Returns the raw inbound email a ticket (no comment_id) or one of its
// comments (comment_id) was created/appended from. The ingest pipeline
// strips signatures, quoted history, external-sender banners and (for
// reply-above-quote) forwarded blocks before writing the description /
// comment body — this hands back the ORIGINAL so the UI can reveal that
// hidden content behind a toggle instead of losing it.
//
// Internal handlers only (Admin/Manager/Tech): the raw body can carry
// quoted third-party content that shouldn't reach submitters/vendors.
// 404 when the ticket/comment has no inbound source row.
router.get('/:id/source-email', numericId, requireAuth, requireRole('Admin', 'Manager', 'Tech'), async (req, res) => {
  try {
    const ticketId = Number(req.params.id);
    const commentId = req.query.comment_id ? Number(req.query.comment_id) : null;
    let queueId;
    if (commentId) {
      // Scope the comment to this ticket so a valid comment id from another
      // ticket can't be used to read its source email through this route.
      const c = await pool.query(
        `SELECT source_inbound_email_id FROM comments WHERE id = $1 AND ticket_id = $2`,
        [commentId, ticketId]
      );
      if (!c.rows[0]) return res.status(404).json({ error: 'Comment not found' });
      queueId = c.rows[0].source_inbound_email_id;
    } else {
      const t = await pool.query('SELECT source_inbound_email_id FROM tickets WHERE id = $1', [ticketId]);
      if (!t.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
      queueId = t.rows[0].source_inbound_email_id;
    }
    if (!queueId) return res.status(404).json({ error: 'No inbound source' });

    const q = await pool.query(
      `SELECT id, from_addr, from_name, to_addr, subject, subject_enc,
              body, body_enc, received_at
         FROM inbound_email_queue WHERE id = $1`,
      [queueId]
    );
    if (!q.rows[0]) return res.status(404).json({ error: 'Source email not found' });
    await decryptRow('inbound_email_queue', q.rows[0]);
    const row = q.rows[0];
    res.json({
      id: row.id,
      from_addr: row.from_addr,
      from_name: row.from_name,
      to_addr: row.to_addr,
      subject: row.subject,
      body: row.body || '',
      received_at: row.received_at,
    });
  } catch (err) {
    console.error('source-email fetch:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/tickets/:id/print-consumable-label
//
// Print a delivery label for a consumable tied to this ticket. Resolves:
//   - ticket.internal_ref (SR-####)
//   - requestor: Graph displayName for submitter.email → users.display_name
//   - location:  Graph officeLocation matched ILIKE to locations.name|code
//                → company_members.location_id linked location → raw
//                Graph string → blank
//   - consumable: part_no + title from consumables row
//
// Body: { consumable_id, requestor_override?, location_override? }
//
// The overrides let the print modal pre-fill from resolved values but
// still accept a manual edit before fire. Server uses the override when
// non-empty, otherwise the resolved value.
router.post('/:id/print-consumable-label', numericId,
  requireAuth, requireRole('Admin', 'Manager', 'Tech'),
  async (req, res) => {
    try {
      const ticketId = Number(req.params.id);
      const consumableId = Number(req.body?.consumable_id);
      if (!Number.isInteger(consumableId) || consumableId <= 0) {
        return res.status(400).json({ error: 'consumable_id required' });
      }

      const tr = await pool.query(
        `SELECT t.id, t.internal_ref, t.submitted_by,
                u.email AS submitter_email, u.display_name AS submitter_name
           FROM tickets t
           LEFT JOIN users u ON u.id = t.submitted_by
          WHERE t.id = $1`,
        [ticketId]
      );
      const ticket = tr.rows[0];
      if (!ticket) return res.status(404).json({ error: 'ticket not found' });

      const cr = await pool.query(
        `SELECT id, part_no, title, current_stock, low_stock_threshold,
                purchase_url, vendor_part_no, is_metered, vendor_company_id
           FROM consumables WHERE id = $1`,
        [consumableId]
      );
      const cons = cr.rows[0];
      if (!cons) return res.status(404).json({ error: 'consumable not found' });

      // Graph user lookup. Silently null on failure / missing scope.
      const graphUsers = require('../services/graphUsers');
      const graphUser = ticket.submitter_email
        ? await graphUsers.lookupUserByEmail(ticket.submitter_email).catch(() => null)
        : null;

      // Requestor: Graph displayName beats local; both fall back to email
      // local-part. Override always wins.
      let requestor = (req.body?.requestor_override || '').trim();
      if (!requestor) {
        requestor = graphUser?.displayName
          || ticket.submitter_name
          || (ticket.submitter_email ? String(ticket.submitter_email).split('@')[0] : '');
      }

      // Location ranking: Graph officeLocation wins (per admin choice).
      // If Graph string matches an internal location row by name or code,
      // expand to "Name [CODE]" for label clarity. Otherwise use the raw
      // Graph string. Fall back to company_members → locations join.
      let location = (req.body?.location_override || '').trim();
      if (!location) {
        const graphLoc = (graphUser?.officeLocation || '').trim();
        if (graphLoc) {
          const lr = await pool.query(
            `SELECT name, location_code FROM locations
              WHERE is_archived = FALSE
                AND (name ILIKE $1 OR location_code ILIKE $1)
              ORDER BY (CASE WHEN location_code ILIKE $1 THEN 0 ELSE 1 END)
              LIMIT 1`,
            [graphLoc]
          );
          if (lr.rows[0]) {
            location = lr.rows[0].location_code
              ? `${lr.rows[0].name} [${lr.rows[0].location_code}]`
              : lr.rows[0].name;
          } else {
            location = graphLoc;
          }
        } else if (ticket.submitted_by) {
          const dbLoc = await pool.query(
            `SELECT l.name, l.location_code
               FROM company_members cm
               JOIN locations l ON l.id = cm.location_id
              WHERE cm.user_id = $1 AND l.is_archived = FALSE
              ORDER BY cm.id ASC
              LIMIT 1`,
            [ticket.submitted_by]
          );
          if (dbLoc.rows[0]) {
            location = dbLoc.rows[0].location_code
              ? `${dbLoc.rows[0].name} [${dbLoc.rows[0].location_code}]`
              : dbLoc.rows[0].name;
          }
        }
      }

      // ── Allocation ─────────────────────────────────────────────────
      // First dispatch decrements stock; subsequent reprints (label
      // damaged, end-of-roll, etc.) skip the decrement so the ledger
      // shows one allocation per ticket/consumable pair. Out-of-stock
      // on first dispatch blocks the print and pages the admin/tech
      // group via system comment + admin notification with the right
      // restock CTA (self-serve URL vs metered support call).
      const { systemComment } = require('../services/ticketHelpers');
      const { notifyAdmins } = require('../services/notifications');
      const transaction = require('../db/pool').transaction;
      const userId = req.session.user.id;

      // Look up an existing allocation movement on this ticket so the
      // reprint path can fork before we hit the consumables row.
      const prior = await pool.query(
        `SELECT id FROM consumable_movements
          WHERE ticket_id = $1 AND consumable_id = $2 AND delta < 0
          LIMIT 1`,
        [ticket.id, cons.id]
      );
      const isReprint = !!prior.rows[0];

      // Pull a host hint from the most recent linked alert payload so
      // the movement ledger row carries the device name + date. Best
      // effort: tickets without an alert just get the date.
      let hostName = null;
      try {
        const ar = await pool.query(
          `SELECT raw_payload->>'host_name' AS host
             FROM alerts
            WHERE ticket_id = $1
            ORDER BY last_seen_at DESC NULLS LAST, id DESC
            LIMIT 1`,
          [ticket.id]
        );
        hostName = ar.rows[0]?.host || null;
      } catch { /* alert lookup is non-critical */ }
      const today = new Date().toISOString().slice(0, 10);
      const movementNote = hostName ? `${hostName} • ${today}` : today;

      // OOS gate (first dispatch only). Lock the row before deciding.
      if (!isReprint) {
        try {
          await transaction(async (client) => {
            const lock = await client.query(
              `SELECT current_stock FROM consumables WHERE id = $1 FOR UPDATE`,
              [cons.id]
            );
            const stock = Number(lock.rows[0]?.current_stock || 0);
            if (stock <= 0) {
              const err = new Error('out_of_stock');
              err.oos = true;
              throw err;
            }
            await client.query(
              `UPDATE consumables SET current_stock = current_stock - 1, updated_at = NOW() WHERE id = $1`,
              [cons.id]
            );
            await client.query(
              `INSERT INTO consumable_movements (consumable_id, delta, reason, ticket_id, by_user_id, note)
               VALUES ($1, -1, 'ticket_dispatch', $2, $3, $4)`,
              [cons.id, ticket.id, userId, movementNote]
            );
          });
        } catch (e) {
          if (e?.oos) {
            // Post OOS comment + admin alert + return 409 so the UI
            // can flag the situation instead of silently printing.
            const restockCta = cons.is_metered
              ? `**Metered consumable** — contact the vendor (${cons.vendor_part_no || cons.part_no}) for a service-agreement restock. Use canned response "Consumable restock — metered / leased printer".`
              : (cons.purchase_url
                  ? `**Restock URL:** ${cons.purchase_url}\n**Vendor P/N:** ${cons.vendor_part_no || cons.part_no}\nUse canned response "Consumable restock — self-serve RFQ".`
                  : `No purchase URL on file for **${cons.part_no}**. Add one in Admin → Consumables, or use canned response "Consumable restock — self-serve RFQ".`);
            await systemComment(
              pool, ticket.id,
              `⚠ **${cons.part_no} (${cons.title || ''}) is out of stock.** Label not printed.\n\n${restockCta}`
            ).catch((cmtErr) => console.error('OOS system comment failed:', cmtErr.message));
            await notifyAdmins(pool, {
              type: 'consumable_out_of_stock',
              title: `Out of stock: ${cons.part_no}`,
              body: `Ticket ${ticket.internal_ref} requested ${cons.part_no} (${cons.title || ''}) but stock is 0.`,
              data: {
                ticket_id: ticket.id, ticket_ref: ticket.internal_ref,
                consumable_id: cons.id, part_no: cons.part_no,
                is_metered: cons.is_metered, purchase_url: cons.purchase_url,
                vendor_part_no: cons.vendor_part_no,
              },
            }).catch((nErr) => console.error('OOS admin notify failed:', nErr.message));
            return res.status(409).json({
              error: 'out_of_stock',
              consumable: { id: cons.id, part_no: cons.part_no, title: cons.title,
                            is_metered: cons.is_metered, purchase_url: cons.purchase_url,
                            vendor_part_no: cons.vendor_part_no },
            });
          }
          throw e;
        }
      }

      const labelPrinter = require('../services/labelPrinter');
      const labelTemplates = require('../services/labelTemplates');
      const cfg = await labelPrinter.getConfig();
      if (!cfg?.enabled) return res.status(400).json({ error: 'Label printer disabled' });
      if (!cfg.host) return res.status(400).json({ error: 'Label printer host not configured' });

      const zpl = labelTemplates.renderConsumableLabel({
        ticket: { id: ticket.id, internal_ref: ticket.internal_ref },
        requestor,
        location,
        consumable: { part_number: cons.part_no, title: cons.title },
      }, cfg);
      await labelPrinter.print(zpl);

      // Reprint also logs a zero-delta movement so admins can see how
      // many physical labels were spun off one allocation — useful when
      // chasing why the on-hand count diverges from a roll of labels.
      if (isReprint) {
        await pool.query(
          `INSERT INTO consumable_movements (consumable_id, delta, reason, ticket_id, by_user_id, note)
           VALUES ($1, 0, 'ticket_reprint', $2, $3, $4)`,
          [cons.id, ticket.id, userId, `reprint • ${movementNote}`]
        ).catch((e) => console.warn('reprint movement log failed:', e.message));
      }

      // Post-decrement low-stock warning. Threshold of 0 disables this
      // check entirely (admin opt-out). We post + alert once per
      // crossing — repeated dispatches at low stock will fire again,
      // which is intentional ("getting closer to zero, do something").
      if (!isReprint) {
        const fresh = await pool.query(
          `SELECT current_stock, low_stock_threshold FROM consumables WHERE id = $1`,
          [cons.id]
        );
        const now = Number(fresh.rows[0]?.current_stock || 0);
        const thr = Number(fresh.rows[0]?.low_stock_threshold || 0);
        if (thr > 0 && now <= thr) {
          const restockCta = cons.is_metered
            ? `**Metered consumable** — order via service agreement (${cons.vendor_part_no || cons.part_no}).`
            : (cons.purchase_url
                ? `**Restock URL:** ${cons.purchase_url}`
                : `No purchase URL on file — add one in Admin → Consumables.`);
          await systemComment(
            pool, ticket.id,
            `🟡 **Low stock:** ${cons.part_no} now at ${now}/${thr} (threshold). ${restockCta}`
          ).catch((cmtErr) => console.error('low-stock system comment failed:', cmtErr.message));
          await notifyAdmins(pool, {
            type: 'consumable_low_stock',
            title: `Low stock: ${cons.part_no} at ${now}/${thr}`,
            body: `${cons.title || cons.part_no} hit the low-stock threshold after a dispatch on ${ticket.internal_ref}.`,
            data: {
              ticket_id: ticket.id, ticket_ref: ticket.internal_ref,
              consumable_id: cons.id, part_no: cons.part_no, current_stock: now,
              low_stock_threshold: thr, is_metered: cons.is_metered,
              purchase_url: cons.purchase_url, vendor_part_no: cons.vendor_part_no,
            },
          }).catch((nErr) => console.error('low-stock admin notify failed:', nErr.message));
        }
      }

      res.json({
        ok: true,
        reprint: isReprint,
        resolved: { requestor, location, ticket_ref: ticket.internal_ref,
                    consumable: { part_no: cons.part_no, title: cons.title } },
      });
    } catch (err) {
      console.error('ticket print-consumable-label:', err);
      res.status(500).json({ error: err.message || 'Print failed' });
    }
  }
);

// GET /api/tickets/:id/print-label-resolve — preview the resolved label
// fields without actually printing. Used by the modal to pre-fill the
// override inputs.
router.get('/:id/print-label-resolve', numericId,
  requireAuth, requireRole('Admin', 'Manager', 'Tech'),
  async (req, res) => {
    try {
      const ticketId = Number(req.params.id);
      const tr = await pool.query(
        `SELECT t.id, t.internal_ref, t.submitted_by,
                u.email AS submitter_email, u.display_name AS submitter_name
           FROM tickets t
           LEFT JOIN users u ON u.id = t.submitted_by
          WHERE t.id = $1`,
        [ticketId]
      );
      const ticket = tr.rows[0];
      if (!ticket) return res.status(404).json({ error: 'ticket not found' });

      const graphUsers = require('../services/graphUsers');
      const graphUser = ticket.submitter_email
        ? await graphUsers.lookupUserByEmail(ticket.submitter_email).catch(() => null)
        : null;

      const requestor = graphUser?.displayName
        || ticket.submitter_name
        || (ticket.submitter_email ? String(ticket.submitter_email).split('@')[0] : '');

      let location = '';
      const graphLoc = (graphUser?.officeLocation || '').trim();
      if (graphLoc) {
        const lr = await pool.query(
          `SELECT name, location_code FROM locations
            WHERE is_archived = FALSE
              AND (name ILIKE $1 OR location_code ILIKE $1)
            ORDER BY (CASE WHEN location_code ILIKE $1 THEN 0 ELSE 1 END)
            LIMIT 1`,
          [graphLoc]
        );
        if (lr.rows[0]) {
          location = lr.rows[0].location_code
            ? `${lr.rows[0].name} [${lr.rows[0].location_code}]`
            : lr.rows[0].name;
        } else {
          location = graphLoc;
        }
      } else if (ticket.submitted_by) {
        const dbLoc = await pool.query(
          `SELECT l.name, l.location_code
             FROM company_members cm
             JOIN locations l ON l.id = cm.location_id
            WHERE cm.user_id = $1 AND l.is_archived = FALSE
            ORDER BY cm.id ASC
            LIMIT 1`,
          [ticket.submitted_by]
        );
        if (dbLoc.rows[0]) {
          location = dbLoc.rows[0].location_code
            ? `${dbLoc.rows[0].name} [${dbLoc.rows[0].location_code}]`
            : dbLoc.rows[0].name;
        }
      }

      // Suggest a consumable when the linked alert carries a part
      // number tag. Zabbix templates emit tags like
      // "part.number:106R03539" on Low-cartridge triggers; we parse the
      // alert's event_tags string (comma-separated key:value pairs) or
      // the structured tags array, then ILIKE-match consumables.part_no
      // / vendor_part_no. First active hit wins.
      let suggestedConsumableId = null;
      let suggestedFromTag = null;
      let suggestedFromText = null;
      let suggestedSource = null; // 'alert_tag' | 'ticket_text' | null
      try {
        const ar = await pool.query(
          `SELECT raw_payload FROM alerts
            WHERE ticket_id = $1
            ORDER BY last_seen_at DESC NULLS LAST, id DESC
            LIMIT 1`,
          [ticketId]
        );
        const payload = ar.rows[0]?.raw_payload || null;
        const partTag = extractPartNumberFromPayload(payload);
        if (partTag) {
          suggestedFromTag = partTag;
          const cm = await pool.query(
            `SELECT id, part_no, title
               FROM consumables
              WHERE is_archived = FALSE
                AND (part_no ILIKE $1 OR vendor_part_no ILIKE $1)
              ORDER BY (CASE WHEN part_no ILIKE $1 THEN 0 ELSE 1 END), id ASC
              LIMIT 1`,
            [partTag]
          );
          suggestedConsumableId = cm.rows[0]?.id || null;
          if (suggestedConsumableId) suggestedSource = 'alert_tag';
        }

        // Fallback: the alert tag was missing/unmatched (e.g. the Zabbix
        // trigger fired without a part.number, then the description was fixed
        // by hand). Scan the ticket's title + description for any active
        // consumable's part_no / vendor_part_no appearing verbatim — this is
        // what "Rescan" re-evaluates after an edit. Longest part_no wins so a
        // more specific code beats a prefix.
        if (!suggestedConsumableId) {
          const txt = await pool.query(
            `SELECT title, title_enc, description, description_enc FROM tickets WHERE id = $1`,
            [ticketId]
          );
          const row = txt.rows[0] || {};
          await decryptRow('tickets', row).catch(() => {});
          const ticketText = `${row.title || ''}\n${row.description || ''}`.trim();
          if (ticketText) {
            const tm = await pool.query(
              `SELECT id, part_no, title
                 FROM consumables
                WHERE is_archived = FALSE
                  AND (
                    ($1 ILIKE '%' || part_no || '%')
                    OR (vendor_part_no IS NOT NULL AND vendor_part_no <> '' AND $1 ILIKE '%' || vendor_part_no || '%')
                  )
                ORDER BY length(part_no) DESC, id ASC
                LIMIT 1`,
              [ticketText]
            );
            if (tm.rows[0]) {
              suggestedConsumableId = tm.rows[0].id;
              suggestedFromText = tm.rows[0].part_no;
              suggestedSource = 'ticket_text';
            }
          }
        }
      } catch (e) {
        console.warn('print-label-resolve: consumable suggest failed:', e.message);
      }

      res.json({
        ticket_ref: ticket.internal_ref,
        requestor,
        location,
        graph_available: !!graphUser,
        suggested_consumable_id: suggestedConsumableId,
        suggested_from_tag: suggestedFromTag,
        suggested_from_text: suggestedFromText,
        suggested_source: suggestedSource,
      });
    } catch (err) {
      console.error('print-label-resolve:', err);
      res.status(500).json({ error: 'Database error' });
    }
  }
);

// Pull a "part.number:<value>" tag out of an alert payload. Zabbix
// renders {EVENT.TAGS} as a flat comma-separated string; structured
// integrations may pass tags as an array of {tag, value} objects.
// Returns the raw part number string or null.
function extractPartNumberFromPayload(payload) {
  if (!payload) return null;
  const tagsRaw = payload.event_tags;
  if (typeof tagsRaw === 'string' && tagsRaw) {
    for (const part of tagsRaw.split(',')) {
      const m = /^\s*part\.number\s*:\s*(.+?)\s*$/i.exec(part);
      if (m && m[1]) return m[1];
    }
  }
  // Some senders push tags as [{tag:'part.number', value:'106R...'}]
  if (Array.isArray(payload.tags)) {
    for (const t of payload.tags) {
      if (t && /^part\.number$/i.test(String(t.tag || '').trim()) && t.value) {
        return String(t.value).trim();
      }
    }
  }
  return null;
}

module.exports = router;
