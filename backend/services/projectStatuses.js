// Per-project status toggles. A project can turn off statuses it doesn't
// use (projects.disabled_status_ids, by status id so renames carry over).
// Turned-off statuses are hidden from pickers and refused when someone
// picks one; tickets already in one keep it until moved. Rules that move
// tickets on their own (reply handling, auto-close) are not affected.
const { pool } = require('../db/pool');

function httpError(status, message) {
  return Object.assign(new Error(message), { httpStatus: status, status });
}

// { internal: Set<name>, external: Set<name> } of statuses turned off.
async function disabledFor(db, projectId) {
  const out = { internal: new Set(), external: new Set() };
  if (!projectId) return out;
  const r = await (db || pool).query(
    `SELECT s.kind, s.name
       FROM projects p
       JOIN statuses s ON s.id = ANY(p.disabled_status_ids)
      WHERE p.id = $1`,
    [projectId]
  );
  for (const row of r.rows) out[row.kind]?.add(row.name);
  return out;
}

async function isAllowed(db, projectId, kind, name) {
  if (!name) return true;
  const off = await disabledFor(db, projectId);
  return !off[kind].has(name);
}

async function assertAllowed(db, projectId, kind, name) {
  if (!(await isAllowed(db, projectId, kind, name))) {
    throw httpError(400, `"${name}" is turned off for this project`);
  }
}

// Validate a new list of turned-off status ids. Starting statuses can't
// be turned off (new tickets land in them), and each kind keeps at least
// one closing status so work can still finish. Returns the cleaned ids.
async function cleanDisabledIds(db, ids) {
  if (!Array.isArray(ids)) throw httpError(400, 'disabled_status_ids must be an array of status ids');
  const clean = [...new Set(ids.map(Number))];
  if (clean.some((n) => !Number.isInteger(n) || n <= 0)) {
    throw httpError(400, 'disabled_status_ids must be an array of status ids');
  }
  const all = (await (db || pool).query(
    'SELECT id, kind, name, is_initial, is_terminal FROM statuses'
  )).rows;
  const byId = new Map(all.map((s) => [s.id, s]));
  for (const id of clean) {
    const s = byId.get(id);
    if (!s) throw httpError(400, `Unknown status id ${id}`);
    if (s.is_initial) throw httpError(400, `"${s.name}" is a starting status and can't be turned off`);
  }
  const off = new Set(clean);
  for (const kind of ['internal', 'external']) {
    const terminals = all.filter((s) => s.kind === kind && s.is_terminal);
    if (terminals.length && terminals.every((s) => off.has(s.id))) {
      throw httpError(400, `Keep at least one closing ${kind} status on`);
    }
  }
  return clean;
}

module.exports = { disabledFor, isAllowed, assertAllowed, cleanDisabledIds };
