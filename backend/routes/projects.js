const express = require('express');
const { pool } = require('../db/pool');
const { requireAuth, requireRole } = require('../middleware/auth');
const { getRestrictionDefaults, effectiveFlag } = require('../services/restrictions');
const { getTicketScope, scopeClause } = require('../services/ticketVisibility');
const { isProjectManager, isProjectHandler } = require('../services/ticketHelpers');
const workstreams = require('../services/workstreams');
const { decryptRows } = require('../services/fields');
const deps = require('../services/dependencies');
const projectStatuses = require('../services/projectStatuses');

const router = express.Router();

const VALID_ROLES = ['Admin', 'Manager', 'Tech', 'Submitter', 'Viewer'];

// GET /api/projects — Admin: all; others: their projects
router.get('/', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    let result;

    if (user.role === 'Admin') {
      result = await pool.query(`
        SELECT p.*,
          u.display_name as created_by_name,
          (SELECT COUNT(*) FROM tickets t WHERE t.project_id = p.id)::int as ticket_count,
          (SELECT COUNT(*) FROM project_members pm WHERE pm.project_id = p.id)::int as member_count,
          (sp.user_id IS NOT NULL) AS starred
        FROM projects p
        LEFT JOIN users u ON p.created_by = u.id
        LEFT JOIN user_starred_projects sp ON sp.project_id = p.id AND sp.user_id = $1
        ORDER BY p.status ASC, starred DESC, p.name ASC
      `, [user.id]);
    } else {
      result = await pool.query(`
        SELECT p.*,
          u.display_name as created_by_name,
          CASE WHEN $2 THEN (SELECT COUNT(*) FROM tickets t WHERE t.project_id = p.id)
               ELSE (SELECT COUNT(*) FROM tickets t WHERE t.project_id = p.id
                        AND (t.assigned_to = $1 OR t.submitted_by = $1)) END::int as ticket_count,
          (SELECT COUNT(*) FROM project_members pm2 WHERE pm2.project_id = p.id)::int as member_count,
          pm.role_override,
          (sp.user_id IS NOT NULL) AS starred
        FROM projects p
        JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = $1
        LEFT JOIN users u ON p.created_by = u.id
        LEFT JOIN user_starred_projects sp ON sp.project_id = p.id AND sp.user_id = $1
        WHERE p.status = 'active'
        ORDER BY starred DESC, p.name ASC
      `, [user.id, user.role === 'Manager']);
    }

    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/projects — Admin only
router.post('/', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const { name, prefix, description, has_external_vendor } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'Name required' });
    if (!prefix?.trim()) return res.status(400).json({ error: 'Prefix required' });

    const cleanPrefix = prefix.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!cleanPrefix) return res.status(400).json({ error: 'Prefix must contain letters or numbers' });

    const hasVendor = has_external_vendor !== false && has_external_vendor !== 'false';
    const result = await pool.query(`
      INSERT INTO projects (name, prefix, description, has_external_vendor, created_by)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `, [name.trim(), cleanPrefix, description?.trim() || null, hasVendor, req.session.user.id]);

    res.status(201).json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Prefix already in use' });
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/projects/:id — with members
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;

    const projectResult = await pool.query(`
      SELECT p.*, u.display_name as created_by_name,
        (SELECT COUNT(*) FROM tickets t WHERE t.project_id = p.id)::int as ticket_count
      FROM projects p
      LEFT JOIN users u ON p.created_by = u.id
      WHERE p.id = $1
    `, [req.params.id]);

    const project = projectResult.rows[0];
    if (!project) return res.status(404).json({ error: 'Project not found' });

    // Access check: Admin / Manager see any project; others must be members.
    if (user.role !== 'Admin' && user.role !== 'Manager') {
      const member = await pool.query(
        'SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2',
        [req.params.id, user.id]
      );
      if (!member.rows[0]) return res.status(403).json({ error: 'Not a project member' });
    }

    const membersResult = await pool.query(`
      SELECT pm.id, pm.user_id, pm.role_override, pm.is_agent, pm.added_at,
        u.display_name, u.email, u.role as global_role, u.status,
        adder.display_name as added_by_name
      FROM project_members pm
      JOIN users u ON pm.user_id = u.id
      LEFT JOIN users adder ON pm.added_by = adder.id
      WHERE pm.project_id = $1
      ORDER BY u.display_name ASC
    `, [req.params.id]);

    const defaults = await getRestrictionDefaults();
    res.json({
      ...project,
      members: membersResult.rows,
      effective_restrict_followers: effectiveFlag(project.restrict_followers_to_members, defaults.followers),
      effective_restrict_mentions: effectiveFlag(project.restrict_mentions_to_members, defaults.mentions),
      // Time needed: the project's unit, else the org default.
      org_estimate_default_unit: (await require('../services/timeTracking').getSettings()).estimate_default_unit || 'days',
      workstreams: await workstreams.list(pool, req.params.id),
      // Tickets per status in this project, so turning one off can warn.
      status_usage: (await pool.query(
        `SELECT 'internal' AS kind, internal_status AS name, COUNT(*)::int AS n FROM tickets WHERE project_id = $1 GROUP BY internal_status
         UNION ALL
         SELECT 'external', external_status, COUNT(*)::int FROM tickets WHERE project_id = $1 AND external_status IS NOT NULL GROUP BY external_status`,
        [req.params.id]
      )).rows,
      defaults,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// PATCH /api/projects/:id — Admin only
router.patch('/:id', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const { name, description, status, has_external_vendor, default_assignee_id, restrict_followers_to_members, restrict_mentions_to_members, auto_add_new_users, ai_context_md, ai_context_enabled, allow_asset_linking, asset_company_ids, private_tickets, project_management, estimate_default_unit, disabled_status_ids, workstreams_enabled } = req.body;
    const updates = {};
    if (name !== undefined) updates.name = name.trim();
    if (description !== undefined) updates.description = description?.trim() || null;
    if (status !== undefined) {
      if (!['active', 'archived'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
      updates.status = status;
    }
    if (has_external_vendor !== undefined) updates.has_external_vendor = has_external_vendor !== false && has_external_vendor !== 'false';
    // Tri-state: null clears the per-project override and inherits the
    // org default; true/false sets an explicit per-project policy.
    if (restrict_followers_to_members !== undefined) {
      updates.restrict_followers_to_members = restrict_followers_to_members === null
        ? null
        : (restrict_followers_to_members !== false && restrict_followers_to_members !== 'false');
    }
    if (restrict_mentions_to_members !== undefined) {
      updates.restrict_mentions_to_members = restrict_mentions_to_members === null
        ? null
        : (restrict_mentions_to_members !== false && restrict_mentions_to_members !== 'false');
    }
    if (auto_add_new_users !== undefined) {
      updates.auto_add_new_users = auto_add_new_users !== false && auto_add_new_users !== 'false';
    }
    if (ai_context_md !== undefined) {
      // Cap context at 8KB. AI providers will accept much more, but
      // every byte costs input tokens on every rewrite call. If admin
      // needs more, raise the cap deliberately.
      const md = (ai_context_md ?? '').toString();
      if (md.length > 8000) return res.status(400).json({ error: 'ai_context_md too long (8000 char limit)' });
      updates.ai_context_md = md.trim() || null;
    }
    if (ai_context_enabled !== undefined) {
      updates.ai_context_enabled = ai_context_enabled !== false && ai_context_enabled !== 'false';
    }
    if (private_tickets !== undefined) {
      updates.private_tickets = private_tickets === true || private_tickets === 'true';
    }
    if (project_management !== undefined) {
      updates.project_management = project_management === true || project_management === 'true';
    }
    if (estimate_default_unit !== undefined) {
      if (estimate_default_unit !== null && estimate_default_unit !== '' && !['minutes', 'hours', 'days'].includes(estimate_default_unit)) {
        return res.status(400).json({ error: 'estimate_default_unit must be minutes, hours, days or empty' });
      }
      updates.estimate_default_unit = estimate_default_unit || null;
    }
    // Workstream numbering (project-management projects).
    if (workstreams_enabled !== undefined) updates.workstreams_enabled = workstreams_enabled === true || workstreams_enabled === 'true';
    // Statuses the project doesn't use. Admin only.
    if (disabled_status_ids !== undefined) {
      if (req.session.user.role !== 'Admin') return res.status(403).json({ error: 'Only Admins can change a project\'s statuses' });
      try {
        updates.disabled_status_ids = await projectStatuses.cleanDisabledIds(pool, disabled_status_ids);
      } catch (e) {
        if (e.httpStatus) return res.status(e.httpStatus).json({ error: e.message });
        throw e;
      }
    }
    if (allow_asset_linking !== undefined) {
      updates.allow_asset_linking = allow_asset_linking !== false && allow_asset_linking !== 'false';
    }
    if (asset_company_ids !== undefined) {
      if (!Array.isArray(asset_company_ids) || asset_company_ids.some((id) => !Number.isInteger(id) || id <= 0)) {
        return res.status(400).json({ error: 'asset_company_ids must be an array of positive integer ids' });
      }
      updates.asset_company_ids = asset_company_ids;
    }
    if (default_assignee_id !== undefined) {
      if (default_assignee_id === null || default_assignee_id === '') {
        updates.default_assignee_id = null;
      } else {
        const id = Number(default_assignee_id);
        if (!Number.isInteger(id) || id <= 0) {
          return res.status(400).json({ error: 'default_assignee_id must be a user id or null' });
        }
        const u = await pool.query(
          `SELECT id, role FROM users WHERE id = $1 AND status = 'active'`,
          [id]
        );
        if (!u.rows[0]) return res.status(400).json({ error: 'default_assignee_id user not found or inactive' });
        if (!['Admin', 'Manager', 'Submitter'].includes(u.rows[0].role)) {
          return res.status(400).json({ error: 'Default assignee must have role Submitter, Manager, or Admin' });
        }
        updates.default_assignee_id = id;
      }
    }
    if (Object.keys(updates).length === 0) {
      const r = await pool.query('SELECT * FROM projects WHERE id = $1', [req.params.id]);
      return res.json(r.rows[0]);
    }
    updates.updated_at = new Date().toISOString();
    const keys = Object.keys(updates);
    const vals = Object.values(updates);
    const setClauses = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
    const result = await pool.query(
      `UPDATE projects SET ${setClauses} WHERE id = $${keys.length + 1} RETURNING *`,
      [...vals, req.params.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Project not found' });
    // Project management runs without SLA clocks: turning it on clears the
    // response / resolve timers on the project's open tickets.
    if (updates.project_management === true) {
      await pool.query(
        `UPDATE tickets
            SET sla_response_due_at = NULL, sla_resolve_due_at = NULL,
                sla_response_warn_at = NULL, sla_resolve_warn_at = NULL,
                sla_response_warned = FALSE, sla_resolve_warned = FALSE,
                sla_response_breached = FALSE, sla_resolve_breached = FALSE
          WHERE project_id = $1 AND resolved_at IS NULL`,
        [req.params.id]
      );
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// DELETE /api/projects/:id — Admin only, only if no tickets
router.delete('/:id', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const count = await pool.query('SELECT COUNT(*) as cnt FROM tickets WHERE project_id = $1', [req.params.id]);
    if (parseInt(count.rows[0].cnt, 10) > 0) {
      return res.status(409).json({ error: 'Cannot delete project with tickets. Archive it instead.' });
    }
    const result = await pool.query('DELETE FROM projects WHERE id = $1 RETURNING id', [req.params.id]);
    if (!result.rows[0]) return res.status(404).json({ error: 'Project not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── Permanent delete of an archived project (Admin) ──────────────────
// Removes the project and everything in it: tickets with their comments,
// notes, attachments (files too), time entries and audit history, plus
// the project's KB articles, forms, schedules and project-scoped
// companies. Other projects' tickets that were blocked by one of these
// lose that link. The caller must type the project's prefix to confirm.

const PURGE_COUNTS = {
  tickets: `SELECT COUNT(*)::int AS n FROM tickets WHERE project_id = $1`,
  comments: `SELECT COUNT(*)::int AS n FROM comments c JOIN tickets t ON t.id = c.ticket_id WHERE t.project_id = $1`,
  attachments: `SELECT COUNT(*)::int AS n FROM attachments a JOIN tickets t ON t.id = a.ticket_id WHERE t.project_id = $1`,
  time_entries: `SELECT COUNT(*)::int AS n FROM time_entries e JOIN tickets t ON t.id = e.ticket_id WHERE t.project_id = $1`,
  kb_articles: `SELECT COUNT(*)::int AS n FROM kb_articles WHERE project_id = $1`,
  companies: `SELECT COUNT(*)::int AS n FROM companies WHERE project_id = $1`,
  members: `SELECT COUNT(*)::int AS n FROM project_members WHERE project_id = $1`,
};

async function purgeCounts(client, projectId) {
  const out = {};
  for (const [k, sql] of Object.entries(PURGE_COUNTS)) out[k] = (await client.query(sql, [projectId])).rows[0].n;
  return out;
}

// Workstreams — lettered sub-series of ticket numbers on a project-
// management project (see services/workstreams.js). Project handlers
// (agents, Techs, Managers, Admins) add one, so filing work is never stuck;
// project Admins / Managers rename or delete them.
async function workstreamGuard(req, res, level) {
  const user = req.session.user;
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) { res.status(400).json({ error: 'Invalid project id' }); return null; }
  const p = (await pool.query('SELECT id, project_management, workstreams_enabled FROM projects WHERE id = $1', [id])).rows[0];
  if (!p) { res.status(404).json({ error: 'Project not found' }); return null; }
  const ok = level === 'manage'
    ? await isProjectManager(pool, { userId: user.id, role: user.role, projectId: id })
    : await isProjectHandler(pool, { userId: user.id, role: user.role, projectId: id });
  if (!ok) { res.status(403).json({ error: level === 'manage' ? 'Only project Admins and Managers can change workstreams' : 'Only the project\'s agents can add workstreams' }); return null; }
  if (!p.project_management || !p.workstreams_enabled) {
    res.status(400).json({ error: 'Turn on workstreams in the project settings first' });
    return null;
  }
  return id;
}
function sendErr(res, e) {
  if (e.httpStatus) return res.status(e.httpStatus).json({ error: e.message });
  console.error('workstreams:', e);
  return res.status(500).json({ error: 'Database error' });
}

router.post('/:id/workstreams', requireAuth, async (req, res) => {
  try {
    const id = await workstreamGuard(req, res, 'add');
    if (!id) return;
    const w = await workstreams.create(pool, id, req.body || {}, req.session.user.id);
    res.status(201).json(w);
  } catch (e) { sendErr(res, e); }
});

router.patch('/:id/workstreams/:wid', requireAuth, async (req, res) => {
  try {
    const id = await workstreamGuard(req, res, 'manage');
    if (!id) return;
    if (req.body?.code !== undefined) {
      return res.status(400).json({ error: 'A workstream\'s letter is part of its ticket numbers and can\'t be changed; add a new workstream instead' });
    }
    await workstreams.rename(pool, id, Number(req.params.wid), req.body?.title);
    res.json(await workstreams.list(pool, id));
  } catch (e) { sendErr(res, e); }
});

router.delete('/:id/workstreams/:wid', requireAuth, async (req, res) => {
  try {
    const id = await workstreamGuard(req, res, 'manage');
    if (!id) return;
    await workstreams.remove(pool, id, Number(req.params.wid));
    res.json(await workstreams.list(pool, id));
  } catch (e) { sendErr(res, e); }
});

// GET /api/projects/:id/plan — the project-management dashboard: the
// tickets (with start/due dates, status, assignee), the dependency edges
// touching them, and the internal statuses in board order.
//
// Project Admins / Managers see every ticket they can see in the grid.
// Everyone else sees only their own items (assigned to or submitted by
// them). A blocking or waiting ticket outside that set still appears,
// anonymized: its ref and whether it's complete, nothing else.
const PLAN_LIMIT = 2000;
router.get('/:id/plan', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid project id' });
    const pr = await pool.query('SELECT id, name, prefix, status, project_management, workstreams_enabled FROM projects WHERE id = $1', [id]);
    const project = pr.rows[0];
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (user.role !== 'Admin' && user.role !== 'Manager') {
      const m = await pool.query('SELECT 1 FROM project_members WHERE project_id = $1 AND user_id = $2', [id, user.id]);
      if (!m.rows[0]) return res.status(403).json({ error: 'Not a project member' });
    }
    const canManage = await isProjectManager(pool, { userId: user.id, role: user.role, projectId: id });
    const c = scopeClause(await getTicketScope(user), 't', 2);
    const params = [id, ...c.params];
    let own = '';
    if (!canManage) {
      params.push(user.id);
      own = `AND (t.assigned_to = $${params.length} OR t.submitted_by = $${params.length})`;
    }
    const tr = await pool.query(
      `SELECT t.id, t.internal_ref, t.title, t.title_enc, t.internal_status, t.effective_priority,
              t.assigned_to, u.display_name AS assignee_name,
              t.start_at, t.due_at, t.created_at, t.resolved_at, t.estimate_value, t.estimate_unit, t.workstream_id
         FROM tickets t LEFT JOIN users u ON u.id = t.assigned_to
        WHERE t.project_id = $1 AND ${c.sql} ${own}
        ORDER BY COALESCE(t.start_at, t.created_at), t.id
        LIMIT ${PLAN_LIMIT + 1}`,
      params
    );
    const truncated = tr.rows.length > PLAN_LIMIT;
    const rows = tr.rows.slice(0, PLAN_LIMIT);
    await decryptRows('tickets', rows);
    const statuses = await deps.statusMap(pool);
    const tickets = rows.map((t) => {
      const s = statuses.get(t.internal_status);
      return {
        id: t.id, ref: t.internal_ref, title: t.title,
        status: t.internal_status, priority: t.effective_priority,
        complete: deps.isComplete(s),
        assigned_to: t.assigned_to, assignee_name: t.assignee_name || null,
        estimate_value: t.estimate_value == null ? null : Number(t.estimate_value),
        estimate_unit: t.estimate_unit || null,
        workstream_id: t.workstream_id || null,
        start_at: t.start_at, due_at: t.due_at, created_at: t.created_at, resolved_at: t.resolved_at,
      };
    });
    const ids = tickets.map((t) => t.id);
    const er = ids.length
      ? await pool.query(
        `SELECT id, blocker_id, blocked_id FROM ticket_dependencies
          WHERE blocker_id = ANY($1::int[]) OR blocked_id = ANY($1::int[])`,
        [ids]
      )
      : { rows: [] };
    // The far end of an edge that isn't on the plan: ref + complete only.
    const shown = new Set(ids);
    const otherIds = [...new Set(er.rows.flatMap((e) => [e.blocker_id, e.blocked_id]))].filter((x) => !shown.has(x));
    const lr = otherIds.length
      ? await pool.query('SELECT id, internal_ref, internal_status FROM tickets WHERE id = ANY($1::int[])', [otherIds])
      : { rows: [] };
    const linked = lr.rows.map((t) => ({
      id: t.id, ref: t.internal_ref, anonymized: true,
      complete: deps.isComplete(statuses.get(t.internal_status)),
    }));
    // Statuses the project turned off drop out unless a ticket is still in one.
    const off = await projectStatuses.disabledFor(pool, req.params.id);
    const inUse = new Set(tickets.map((t) => t.status));
    const statusList = [...statuses.values()]
      .filter((s) => !off.internal.has(s.name) || inUse.has(s.name))
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
      .map((s) => ({
        name: s.name, color: s.color, is_initial: !!s.is_initial,
        is_terminal: !!s.is_terminal, complete: deps.isComplete(s),
      }));
    res.json({
      project,
      tickets,
      linked,
      dependencies: er.rows,
      statuses: statusList,
      workstreams: await workstreams.list(pool, id),
      can_manage: canManage,
      own_items_only: !canManage,
      truncated,
    });
  } catch (err) {
    console.error('Project plan error:', err);
    res.status(500).json({ error: 'Failed to load project plan' });
  }
});

// GET /api/projects/:id/purge — what a permanent delete would remove.
router.get('/:id/purge', requireAuth, requireRole('Admin'), async (req, res) => {
  try {
    const r = await pool.query('SELECT id, name, prefix, status FROM projects WHERE id = $1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Project not found' });
    res.json({ project: r.rows[0], counts: await purgeCounts(pool, r.rows[0].id) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/projects/:id/purge { confirm: "<PREFIX>" }
router.post('/:id/purge', requireAuth, requireRole('Admin'), async (req, res) => {
  const client = await pool.connect();
  let files = [];
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT id, name, prefix, status FROM projects WHERE id = $1 FOR UPDATE', [req.params.id]);
    const proj = r.rows[0];
    if (!proj) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Project not found' }); }
    if (proj.status !== 'archived') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Archive the project before deleting it' });
    }
    if (String(req.body?.confirm || '').trim().toUpperCase() !== proj.prefix.toUpperCase()) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `Type ${proj.prefix} to confirm` });
    }
    const counts = await purgeCounts(client, proj.id);
    files = (await client.query(
      `SELECT a.filename FROM attachments a JOIN tickets t ON t.id = a.ticket_id WHERE t.project_id = $1`, [proj.id]
    )).rows.map((x) => x.filename).filter(Boolean);
    // Tickets elsewhere that were blocked by one of these lose the link.
    await client.query(
      `UPDATE tickets SET blocked_by_ticket = NULL,
              blocker_type = CASE WHEN blocker_type = 'internal' THEN NULL ELSE blocker_type END
        WHERE blocked_by_ticket IN (SELECT id FROM tickets WHERE project_id = $1)
          AND project_id IS DISTINCT FROM $1`,
      [proj.id]
    );
    await client.query(`UPDATE tickets SET blocked_by_ticket = NULL WHERE project_id = $1`, [proj.id]);
    await client.query('DELETE FROM tickets WHERE project_id = $1', [proj.id]);
    await client.query('DELETE FROM projects WHERE id = $1', [proj.id]);
    await client.query(
      `INSERT INTO audit_log (ticket_id, user_id, action, old_value, note) VALUES (NULL, $1, 'project_deleted', $2, $3)`,
      [req.session.user.id, `${proj.prefix} ${proj.name}`,
        `Deleted project ${proj.prefix} with ${counts.tickets} ticket(s), ${counts.comments} comment(s), ${counts.attachments} attachment(s), ${counts.time_entries} time entr(ies)`]
    );
    await client.query('COMMIT');
    res.json({ ok: true, counts });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    files = [];
    console.error('project purge:', err);
    res.status(500).json({ error: 'Delete failed; nothing was removed' });
  } finally {
    client.release();
    // Files go only after the rows are gone for good.
    if (files.length) {
      const fs = require('fs');
      const path = require('path');
      const dir = process.env.UPLOADS_DIR || '/data/uploads';
      for (const f of files) fs.unlink(path.join(dir, path.basename(f)), () => {});
    }
  }
});

// POST /api/projects/:id/members — Admin only
router.post('/:id/members', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const { user_id, role_override, is_agent } = req.body;
    if (!user_id) return res.status(400).json({ error: 'user_id required' });
    if (role_override && !VALID_ROLES.includes(role_override)) {
      return res.status(400).json({ error: 'Invalid role_override' });
    }
    // Tech role implies agent eligibility unless caller overrides explicitly.
    const agent = typeof is_agent === 'boolean' ? is_agent : role_override === 'Tech';

    const result = await pool.query(`
      INSERT INTO project_members (project_id, user_id, role_override, is_agent, added_by)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (project_id, user_id) DO UPDATE SET
        role_override = EXCLUDED.role_override,
        is_agent = CASE
          WHEN EXCLUDED.role_override = 'Tech' THEN TRUE
          ELSE project_members.is_agent
        END
      RETURNING *
    `, [req.params.id, user_id, role_override || null, agent, req.session.user.id]);

    // Re-fetch with user details
    const member = await pool.query(`
      SELECT pm.id, pm.user_id, pm.role_override, pm.added_at,
        u.display_name, u.email, u.role as global_role
      FROM project_members pm
      JOIN users u ON pm.user_id = u.id
      WHERE pm.id = $1
    `, [result.rows[0].id]);

    res.status(201).json(member.rows[0]);
  } catch (err) {
    if (err.code === '23503') return res.status(404).json({ error: 'User or project not found' });
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/projects/:id/members/bulk — Admin/Manager bulk-add
// Body: { user_ids: [int], role_override?: 'Admin'|'Manager'|'Tech'|'Submitter'|'Viewer', is_agent?: bool }
// Idempotent (ON CONFLICT updates role_override). Returns the count of
// rows added or updated and the full member list. Tech role auto-ticks
// is_agent unless caller passes is_agent explicitly.
router.post('/:id/members/bulk', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const { user_ids, role_override, is_agent } = req.body || {};
    if (!Array.isArray(user_ids) || user_ids.length === 0) {
      return res.status(400).json({ error: 'user_ids array required' });
    }
    if (role_override && !VALID_ROLES.includes(role_override)) {
      return res.status(400).json({ error: 'Invalid role_override' });
    }
    const agent = typeof is_agent === 'boolean' ? is_agent : role_override === 'Tech';
    // Capped to keep one request from chewing the connection.
    const ids = user_ids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0);
    if (ids.length > 500) return res.status(400).json({ error: 'Bulk add limited to 500 users per call' });

    let added = 0;
    for (const uid of ids) {
      const r = await pool.query(`
        INSERT INTO project_members (project_id, user_id, role_override, is_agent, added_by)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (project_id, user_id) DO UPDATE SET
          role_override = EXCLUDED.role_override,
          is_agent = CASE
            WHEN EXCLUDED.role_override = 'Tech' THEN TRUE
            ELSE project_members.is_agent
          END
        RETURNING id, (xmax = 0) AS inserted
      `, [req.params.id, uid, role_override || null, agent, req.session.user.id]);
      if (r.rows[0]?.inserted) added++;
    }

    const members = await pool.query(`
      SELECT pm.id, pm.user_id, pm.role_override, pm.is_agent, pm.added_at,
        u.display_name, u.email, u.role as global_role, u.status,
        adder.display_name as added_by_name
      FROM project_members pm
      JOIN users u ON pm.user_id = u.id
      LEFT JOIN users adder ON pm.added_by = adder.id
      WHERE pm.project_id = $1
      ORDER BY u.display_name ASC
    `, [req.params.id]);

    res.json({ added, total: ids.length, members: members.rows });
  } catch (err) {
    console.error('bulk add members failed:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// PATCH /api/projects/:id/members — Admin/Manager batch edit of existing
// members. Body: { changes: [{ user_id, role_override?, is_agent? }] }.
// role_override null/'' clears the override (the global role applies).
// All rows are checked first and saved in one transaction, so a bad row
// saves nothing. Returns the full member list.
router.patch('/:id/members', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  const changes = req.body?.changes;
  if (!Array.isArray(changes) || changes.length === 0) {
    return res.status(400).json({ error: 'changes array required' });
  }
  if (changes.length > 500) return res.status(400).json({ error: 'Limited to 500 members per save' });
  const rows = [];
  const seen = new Set();
  for (const c of changes) {
    const uid = Number(c?.user_id);
    if (!Number.isInteger(uid) || uid <= 0) return res.status(400).json({ error: 'Each change needs a user_id' });
    if (seen.has(uid)) return res.status(400).json({ error: 'A member appears twice in the changes' });
    seen.add(uid);
    const hasRole = Object.prototype.hasOwnProperty.call(c, 'role_override');
    const hasAgent = Object.prototype.hasOwnProperty.call(c, 'is_agent');
    if (!hasRole && !hasAgent) return res.status(400).json({ error: 'Each change needs role_override or is_agent' });
    if (hasRole && c.role_override && !VALID_ROLES.includes(c.role_override)) {
      return res.status(400).json({ error: `Invalid role_override: ${c.role_override}` });
    }
    if (hasAgent && typeof c.is_agent !== 'boolean') return res.status(400).json({ error: 'is_agent must be boolean' });
    rows.push({ uid, hasRole, role: c.role_override || null, hasAgent, agent: c.is_agent });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      'SELECT user_id FROM project_members WHERE project_id = $1 AND user_id = ANY($2::int[]) FOR UPDATE',
      [req.params.id, rows.map((r) => r.uid)]
    );
    if (existing.rows.length !== rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'One or more users are not members of this project' });
    }
    for (const r of rows) {
      const sets = [];
      const values = [];
      let p = 1;
      if (r.hasRole) { sets.push(`role_override = $${p++}`); values.push(r.role); }
      if (r.hasAgent) { sets.push(`is_agent = $${p++}`); values.push(r.agent); }
      // Same rule as the single-member edit: a Tech override implies agent.
      else if (r.hasRole && r.role === 'Tech') { sets.push(`is_agent = $${p++}`); values.push(true); }
      values.push(req.params.id, r.uid);
      await client.query(
        `UPDATE project_members SET ${sets.join(', ')} WHERE project_id = $${p++} AND user_id = $${p}`,
        values
      );
    }
    await client.query('COMMIT');
    const members = await pool.query(`
      SELECT pm.id, pm.user_id, pm.role_override, pm.is_agent, pm.added_at,
        u.display_name, u.email, u.role as global_role, u.status,
        adder.display_name as added_by_name
      FROM project_members pm
      JOIN users u ON pm.user_id = u.id
      LEFT JOIN users adder ON pm.added_by = adder.id
      WHERE pm.project_id = $1
      ORDER BY u.display_name ASC
    `, [req.params.id]);
    res.json({ updated: rows.length, members: members.rows });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('batch member edit failed:', err);
    res.status(500).json({ error: 'Database error' });
  } finally {
    client.release();
  }
});

// PATCH /api/projects/:id/members/:uid — update role override and/or
// agent flag. Either or both can be patched in one call; omitted fields
// are left untouched.
router.patch('/:id/members/:uid', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const body = req.body || {};
    const sets = [];
    const values = [];
    let p = 1;
    const hasRole = Object.prototype.hasOwnProperty.call(body, 'role_override');
    const hasAgent = Object.prototype.hasOwnProperty.call(body, 'is_agent');
    if (hasRole) {
      if (body.role_override && !VALID_ROLES.includes(body.role_override)) {
        return res.status(400).json({ error: 'Invalid role_override' });
      }
      sets.push(`role_override = $${p++}`);
      values.push(body.role_override || null);
    }
    if (hasAgent) {
      if (typeof body.is_agent !== 'boolean') {
        return res.status(400).json({ error: 'is_agent must be boolean' });
      }
      sets.push(`is_agent = $${p++}`);
      values.push(body.is_agent);
    } else if (hasRole && body.role_override === 'Tech') {
      // Tech role implies agent eligibility. Caller can still uncheck it
      // afterwards by patching { is_agent: false } explicitly.
      sets.push(`is_agent = $${p++}`);
      values.push(true);
    }
    if (!sets.length) return res.status(400).json({ error: 'no updatable fields supplied' });
    values.push(req.params.id, req.params.uid);
    const result = await pool.query(
      `UPDATE project_members SET ${sets.join(', ')} WHERE project_id = $${p++} AND user_id = $${p} RETURNING *`,
      values
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Member not found' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// DELETE /api/projects/:id/members/:uid — remove member
router.delete('/:id/members/:uid', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const result = await pool.query(
      'DELETE FROM project_members WHERE project_id = $1 AND user_id = $2 RETURNING id',
      [req.params.id, req.params.uid]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Member not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

module.exports = router;
