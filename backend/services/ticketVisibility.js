// Ticket visibility scope — single source of truth for "which tickets
// can this user see?" across the ticket grid, ticket detail, dashboard
// and follow endpoints.
//
// Rules:
//   - Admin / Manager (global role): every ticket.
//   - Everyone else: tickets in projects where they have *full* project
//     visibility, PLUS tickets they submitted, PLUS tickets they follow.
//   - Full project visibility = a project_members row whose effective
//     role is not 'Submitter'. Effective role resolves as:
//       is_agent=TRUE → handler (full), else role_override, else the
//       user's global role.
//     So a global Submitter only sees the whole board of a project when
//     an Admin explicitly elevates them there (role_override Tech/etc. or
//     is_agent), and a global Tech/Viewer downgraded to Submitter on a
//     project is restricted on that project only.
//
// Submitter-scoped users therefore see their own submissions + tickets
// they were added to as a follower, never the rest of the project board
// (issues #101 / #102).
//
// Private projects (projects.private_tickets): agents see only the
// tickets assigned to them (plus their own submissions and tickets they
// follow), not the rest of the board. Global Admin/Manager, and members
// given an Admin/Manager role override on that project, still see every
// ticket in it.

const { pool } = require('../db/pool');

const UNRESTRICTED_ROLES = new Set(['Admin', 'Manager']);
const RESTRICTED_EFFECTIVE_ROLE = 'Submitter';

// Pure: split membership rows into projects the user sees in full and
// private projects where they see only tickets assigned to them.
// Exported for unit tests.
function projectAccessFromMemberships(globalRole, memberships) {
  const fullProjectIds = [];
  const assignedOnlyProjectIds = [];
  for (const m of memberships || []) {
    const effective = m.role_override || globalRole;
    const handler = m.is_agent === true || effective !== RESTRICTED_EFFECTIVE_ROLE;
    if (!handler) continue;
    if (m.private_tickets === true && !UNRESTRICTED_ROLES.has(m.role_override)) {
      assignedOnlyProjectIds.push(m.project_id);
    } else {
      fullProjectIds.push(m.project_id);
    }
  }
  return { fullProjectIds, assignedOnlyProjectIds };
}

function fullProjectIdsFromMemberships(globalRole, memberships) {
  return projectAccessFromMemberships(globalRole, memberships).fullProjectIds;
}

async function membershipRows(userId, client = pool) {
  const r = await client.query(
    `SELECT pm.project_id, pm.role_override, pm.is_agent,
            COALESCE(p.private_tickets, FALSE) AS private_tickets
       FROM project_members pm
       LEFT JOIN projects p ON p.id = pm.project_id
      WHERE pm.user_id = $1`,
    [userId]
  );
  return r.rows;
}

// Returns { unrestricted: true } or
//         { unrestricted: false, userId, fullProjectIds: int[],
//           assignedOnlyProjectIds: int[] }.
async function getTicketScope(user, client = pool) {
  if (!user) return { unrestricted: false, userId: null, fullProjectIds: [], assignedOnlyProjectIds: [] };
  if (UNRESTRICTED_ROLES.has(user.role)) return { unrestricted: true };
  const rows = await membershipRows(user.id, client);
  return {
    unrestricted: false,
    userId: user.id,
    ...projectAccessFromMemberships(user.role, rows),
  };
}

// Projects whose whole board (and board-wide data such as SLA lists and
// recurring schedules) the user may see: null = every project
// (Admin/Manager), else the ids of projects they're a member of, minus
// private projects where they only see their own assignments.
async function boardProjectIds(user, client = pool) {
  if (UNRESTRICTED_ROLES.has(user?.role)) return null;
  if (!user) return [];
  const rows = await membershipRows(user.id, client);
  return rows
    .filter((m) => !(m.private_tickets === true && !UNRESTRICTED_ROLES.has(m.role_override)))
    .map((m) => m.project_id);
}

// Build a SQL predicate restricting `${alias}` (a tickets alias) to the
// scope. `startIndex` is the next free $n placeholder. Returns
// { sql, params } — sql is 'TRUE' for unrestricted scopes.
function scopeClause(scope, alias = 't', startIndex = 1) {
  if (scope.unrestricted) return { sql: 'TRUE', params: [] };
  const a = startIndex;
  const b = startIndex + 1;
  const c = startIndex + 2;
  return {
    sql: `(${alias}.project_id = ANY($${a}::int[])
       OR (${alias}.project_id = ANY($${c}::int[]) AND ${alias}.assigned_to = $${b})
       OR ${alias}.submitted_by = $${b}
       OR EXISTS (SELECT 1 FROM ticket_followers tf_scope
                   WHERE tf_scope.ticket_id = ${alias}.id AND tf_scope.user_id = $${b}))`,
    params: [scope.fullProjectIds, scope.userId, scope.assignedOnlyProjectIds || []],
  };
}

// Can `user` view a single ticket? Accepts either a ticket id or a row
// with { id, project_id, submitted_by[, assigned_to] }.
async function canViewTicket(user, ticketOrId, client = pool) {
  const scope = await getTicketScope(user, client);
  if (scope.unrestricted) return true;
  let t = ticketOrId;
  const fetchRow = async (id) => {
    const r = await client.query(
      'SELECT id, project_id, submitted_by, assigned_to FROM tickets WHERE id = $1',
      [Number(id)]
    );
    return r.rows[0];
  };
  if (typeof ticketOrId !== 'object' || ticketOrId === null) {
    t = await fetchRow(ticketOrId);
    if (!t) return false;
  }
  if (scope.fullProjectIds.includes(t.project_id)) return true;
  if (scope.assignedOnlyProjectIds.includes(t.project_id)) {
    if (t.assigned_to === undefined) t = (await fetchRow(t.id)) || t;
    if (t.assigned_to != null && t.assigned_to === scope.userId) return true;
  }
  if (t.submitted_by === scope.userId) return true;
  const f = await client.query(
    'SELECT 1 FROM ticket_followers WHERE ticket_id = $1 AND user_id = $2',
    [t.id, scope.userId]
  );
  return f.rows.length > 0;
}

// A user whose global role is Submitter gets the curated "my tickets"
// dashboard rather than the team dashboard, independent of any project
// elevation (issue #102).
function isSubmitterRole(user) {
  return user?.role === RESTRICTED_EFFECTIVE_ROLE;
}

// Express middleware: 404 when the caller can't see the ticket named by
// req.params[param]. 404 (not 403) so ticket ids can't be probed.
// Non-numeric params pass through so literal sub-routes (/bulk, /counts)
// keep working when this is mounted on a param pattern.
function requireTicketVisible(param = 'id') {
  return async (req, res, next) => {
    // Unauthenticated: let the route's own requireAuth answer 401.
    if (!req.session?.user) return next();
    const raw = req.params[param];
    if (!/^\d+$/.test(String(raw || ''))) return next();
    try {
      const ok = await canViewTicket(req.session.user, Number(raw));
      if (!ok) return res.status(404).json({ error: 'Ticket not found' });
      next();
    } catch (err) {
      console.error('ticket visibility check:', err);
      res.status(500).json({ error: 'Database error' });
    }
  };
}

module.exports = {
  getTicketScope,
  boardProjectIds,
  scopeClause,
  canViewTicket,
  isSubmitterRole,
  requireTicketVisible,
  fullProjectIdsFromMemberships,
  projectAccessFromMemberships,
};
