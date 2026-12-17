// Ticket dependencies (project management mode).
//
// An edge (blocker → blocked) means the blocked ticket's work can't start
// until the blocker is complete. Complete = a terminal status or one
// tagged resolved_pending_close. While any blocker is incomplete the
// blocked ticket may only sit in its starting status (is_initial) or be
// closed out (terminal); any other status counts as starting work.
//
// The other side is the "trailing" view: a ticket shows the tickets that
// are waiting on it, and when it completes, their assignees are told
// they can start.
//
// Edges stay within one project, can't loop, and only the project's
// Admins / Managers (global role or project role override) edit them.

const { decryptRows } = require('./fields');

const isComplete = (s) => !!s && (s.is_terminal === true || s.semantic_tag === 'resolved_pending_close');
const startsWork = (s) => !!s && !s.is_initial && !isComplete(s);

// Pure: would adding blocker → blocked close a loop? `edges` is a list of
// [blocker, blocked] pairs already in place.
function wouldCreateCycle(edges, blocker, blocked) {
  if (blocker === blocked) return true;
  const next = new Map();
  for (const [a, b] of edges) {
    if (!next.has(a)) next.set(a, []);
    next.get(a).push(b);
  }
  // A loop exists if `blocker` is reachable from `blocked`.
  const seen = new Set([blocked]);
  const stack = [blocked];
  while (stack.length) {
    const cur = stack.pop();
    for (const n of next.get(cur) || []) {
      if (n === blocker) return true;
      if (!seen.has(n)) { seen.add(n); stack.push(n); }
    }
  }
  return false;
}

async function statusMap(client) {
  const r = await client.query(
    `SELECT name, color, is_initial, is_terminal, semantic_tag, sort_order FROM statuses WHERE kind = 'internal'`
  );
  return new Map(r.rows.map((s) => [s.name, s]));
}

const TICKET_COLS = `t.id, t.internal_ref, t.title, t.title_enc, t.internal_status, t.assigned_to,
  t.start_at, t.due_at, t.project_id, u.display_name AS assignee_name`;

async function rowsWithStatus(client, rows) {
  await decryptRows('tickets', rows);
  const statuses = await statusMap(client);
  return rows.map((t) => {
    const s = statuses.get(t.internal_status);
    return {
      dependency_id: t.dependency_id,
      id: t.id, ref: t.internal_ref, title: t.title,
      status: t.internal_status, status_color: s?.color || null,
      complete: isComplete(s),
      assigned_to: t.assigned_to, assignee_name: t.assignee_name || null,
      start_at: t.start_at, due_at: t.due_at,
    };
  });
}

// { blocked_by: [...], blocking: [...] } for one ticket.
async function listFor(client, ticketId) {
  const by = await client.query(
    `SELECT d.id AS dependency_id, ${TICKET_COLS}
       FROM ticket_dependencies d JOIN tickets t ON t.id = d.blocker_id
       LEFT JOIN users u ON u.id = t.assigned_to
      WHERE d.blocked_id = $1 ORDER BY t.internal_ref`,
    [ticketId]
  );
  const ing = await client.query(
    `SELECT d.id AS dependency_id, ${TICKET_COLS}
       FROM ticket_dependencies d JOIN tickets t ON t.id = d.blocked_id
       LEFT JOIN users u ON u.id = t.assigned_to
      WHERE d.blocker_id = $1 ORDER BY t.internal_ref`,
    [ticketId]
  );
  return { blocked_by: await rowsWithStatus(client, by.rows), blocking: await rowsWithStatus(client, ing.rows) };
}

// Blockers of `ticketId` that aren't complete yet (refs, for messages).
async function unfinishedBlockers(client, ticketId) {
  const r = await client.query(
    `SELECT t.internal_ref, t.internal_status, s.is_terminal, s.semantic_tag
       FROM ticket_dependencies d
       JOIN tickets t ON t.id = d.blocker_id
       LEFT JOIN statuses s ON s.kind = 'internal' AND s.name = t.internal_status
      WHERE d.blocked_id = $1`,
    [ticketId]
  );
  return r.rows.filter((x) => !isComplete(x)).map((x) => x.internal_ref);
}

// Throws { httpStatus: 409 } when moving `ticketId` to `nextStatus`
// would start work while blockers are open.
async function assertCanStart(client, ticketId, nextStatus) {
  const statuses = await statusMap(client);
  if (!startsWork(statuses.get(nextStatus))) return;
  const open = await unfinishedBlockers(client, ticketId);
  if (open.length) {
    throw Object.assign(
      new Error(`Blocked by ${open.join(', ')}: work can't start until ${open.length === 1 ? 'it is' : 'they are'} complete`),
      { httpStatus: 409, blockers: open }
    );
  }
}

// Find a ticket by id or internal ref.
async function findTicket(client, ref) {
  const s = String(ref ?? '').trim();
  if (!s) return null;
  const r = /^\d+$/.test(s)
    ? await client.query('SELECT id, project_id, internal_ref FROM tickets WHERE id = $1', [Number(s)])
    : await client.query('SELECT id, project_id, internal_ref FROM tickets WHERE UPPER(internal_ref) = UPPER($1)', [s]);
  return r.rows[0] || null;
}

async function addDependency(client, { blocker, blocked, userId }) {
  if (blocker.project_id !== blocked.project_id) {
    throw Object.assign(new Error('Both tickets must be in the same project'), { httpStatus: 400 });
  }
  const edges = (await client.query(
    `SELECT d.blocker_id, d.blocked_id FROM ticket_dependencies d
       JOIN tickets t ON t.id = d.blocker_id WHERE t.project_id = $1`,
    [blocker.project_id]
  )).rows.map((e) => [e.blocker_id, e.blocked_id]);
  if (edges.some(([a, b]) => a === blocker.id && b === blocked.id)) {
    throw Object.assign(new Error(`${blocker.internal_ref} already blocks ${blocked.internal_ref}`), { httpStatus: 409 });
  }
  if (wouldCreateCycle(edges, blocker.id, blocked.id)) {
    throw Object.assign(
      new Error(blocker.id === blocked.id
        ? 'A ticket can\'t block itself'
        : `${blocked.internal_ref} already leads to ${blocker.internal_ref}, so this would make a loop`),
      { httpStatus: 400 }
    );
  }
  const r = await client.query(
    `INSERT INTO ticket_dependencies (blocker_id, blocked_id, created_by) VALUES ($1, $2, $3) RETURNING id`,
    [blocker.id, blocked.id, userId]
  );
  for (const [tid, note] of [[blocked.id, `Blocked by ${blocker.internal_ref}`], [blocker.id, `Blocks ${blocked.internal_ref}`]]) {
    await client.query(
      `INSERT INTO audit_log (ticket_id, user_id, action, new_value, note) VALUES ($1, $2, 'dependency_added', $3, $4)`,
      [tid, userId, tid === blocked.id ? blocker.internal_ref : blocked.internal_ref, note]
    );
  }
  return r.rows[0].id;
}

async function removeDependency(client, { dependencyId, ticketId, userId }) {
  const r = await client.query(
    `DELETE FROM ticket_dependencies WHERE id = $1 AND (blocker_id = $2 OR blocked_id = $2)
     RETURNING blocker_id, blocked_id`,
    [dependencyId, ticketId]
  );
  const row = r.rows[0];
  if (!row) return false;
  const refs = await client.query('SELECT id, internal_ref FROM tickets WHERE id = ANY($1)', [[row.blocker_id, row.blocked_id]]);
  const ref = new Map(refs.rows.map((x) => [x.id, x.internal_ref]));
  for (const [tid, other, note] of [
    [row.blocked_id, row.blocker_id, `No longer blocked by ${ref.get(row.blocker_id)}`],
    [row.blocker_id, row.blocked_id, `No longer blocks ${ref.get(row.blocked_id)}`],
  ]) {
    await client.query(
      `INSERT INTO audit_log (ticket_id, user_id, action, old_value, note) VALUES ($1, $2, 'dependency_removed', $3, $4)`,
      [tid, userId, ref.get(other), note]
    );
  }
  return true;
}

// Dependents of a ticket that just completed whose last open blocker it
// was: they can start now. Returns [{ id, ref, title, assigned_to }].
async function newlyUnblocked(client, ticketId) {
  const r = await client.query(
    `SELECT t.id, t.internal_ref, t.title, t.title_enc, t.assigned_to
       FROM ticket_dependencies d JOIN tickets t ON t.id = d.blocked_id
      WHERE d.blocker_id = $1`,
    [ticketId]
  );
  const out = [];
  for (const t of r.rows) {
    if ((await unfinishedBlockers(client, t.id)).length === 0) out.push(t);
  }
  await decryptRows('tickets', out);
  return out.map((t) => ({ id: t.id, ref: t.internal_ref, title: t.title, assigned_to: t.assigned_to }));
}

module.exports = {
  isComplete, startsWork, wouldCreateCycle,
  listFor, unfinishedBlockers, assertCanStart, findTicket,
  addDependency, removeDependency, newlyUnblocked, statusMap,
};
