const { buildWritePatch } = require('./fields');

// Insert a row into audit_log. Caller passes the pg client so writes
// participate in their transaction. `note` is sensitive (encrypted under
// standard mode); `old_value`/`new_value` likewise — done via
// buildWritePatch which handles per-field encryption transparently.
async function auditLog(client, { ticketId, userId, action, oldValue, newValue, note }) {
  const patch = await buildWritePatch(client, 'audit_log', {
    old_value: oldValue ?? null,
    new_value: newValue ?? null,
    note: note ?? null,
  });
  const cols = ['ticket_id', 'user_id', 'action', ...patch.cols];
  const values = [ticketId || null, userId || null, action, ...patch.values];
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
  await client.query(
    `INSERT INTO audit_log (${cols.join(', ')}) VALUES (${placeholders})`,
    values
  );
}

// System comment: internal-only, no user_id (system actor). Body encrypts
// under standard mode via buildWritePatch.
async function systemComment(client, ticketId, body) {
  const patch = await buildWritePatch(client, 'comments', { body });
  const cols = ['ticket_id', 'user_id', 'is_internal', 'is_system', ...patch.cols];
  const values = [ticketId, null, true, true, ...patch.values];
  const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
  await client.query(
    `INSERT INTO comments (${cols.join(', ')}) VALUES (${placeholders})`,
    values
  );
}

const GLOBAL_HANDLER_ROLES = new Set(['Admin', 'Manager', 'Tech']);

// "Handler" on a ticket = anyone the notes middleware would let through:
// global Admin/Manager/Tech, or a project_members row with a handler
// role_override, or is_agent=TRUE. Centralised so other routes that
// gate the same capability (vendor-visible comments, etc.) match the
// notes endpoint exactly.
async function isProjectHandler(client, { userId, role, projectId }) {
  if (GLOBAL_HANDLER_ROLES.has(role)) return true;
  if (!projectId || !userId) return false;
  const m = await client.query(
    'SELECT role_override, is_agent FROM project_members WHERE project_id = $1 AND user_id = $2',
    [projectId, userId]
  );
  const row = m.rows[0];
  if (!row) return false;
  return row.is_agent === true || GLOBAL_HANDLER_ROLES.has(row.role_override);
}

// "Manager" of a project = global Admin/Manager, or a member given an
// Admin/Manager role override there. They pick submitters and assignees
// when filing, and edit dependency chains.
async function isProjectManager(client, { userId, role, projectId }) {
  if (role === 'Admin' || role === 'Manager') return true;
  if (!projectId || !userId) return false;
  const m = await client.query(
    'SELECT role_override FROM project_members WHERE project_id = $1 AND user_id = $2',
    [projectId, userId]
  );
  return ['Admin', 'Manager'].includes(m.rows[0]?.role_override);
}

// Who may be assigned tickets in a project: active project agents, plus
// global Admin/Manager/Tech (same list as GET /api/agents/eligible).
async function isAssignable(client, { userId, projectId }) {
  const r = await client.query(
    `SELECT 1 FROM users u
      WHERE u.id = $1 AND u.status = 'active'
        AND (u.role IN ('Admin', 'Manager', 'Tech')
             OR EXISTS (SELECT 1 FROM project_members pm
                         WHERE pm.user_id = u.id AND pm.project_id = $2 AND pm.is_agent = TRUE))`,
    [userId, projectId]
  );
  return r.rows.length > 0;
}

module.exports = { auditLog, systemComment, isProjectHandler, isProjectManager, isAssignable, GLOBAL_HANDLER_ROLES };
