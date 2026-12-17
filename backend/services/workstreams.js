// Workstreams: lettered sub-series of a project-management project's
// ticket numbers. A workstream has a code of 1–2 letters and a title
// ("A · Site prep"). Tickets in it are numbered from its own counter and
// the part after the dash stays four characters: one letter leaves three
// digits (PLAN-A001 … PLAN-A999), two letters leave two (PLAN-AA01 …
// PLAN-AA99). Tickets created without one (email, alerts, schedules) keep
// the project's plain series (PLAN-0001).
const { pool } = require('../db/pool');

const CODE_RE = /^[A-Z]{1,2}$/;
const TITLE_MAX = 80;

function httpError(status, message) {
  return Object.assign(new Error(message), { httpStatus: status, status });
}

const normCode = (c) => String(c ?? '').trim().toUpperCase();
const capacity = (code) => 10 ** (4 - code.length) - 1;
const formatRef = (prefix, code, n) => `${prefix}-${code}${String(n).padStart(4 - code.length, '0')}`;

function cleanTitle(t) {
  const s = String(t ?? '').trim();
  if (!s) throw httpError(400, 'Give the workstream a title');
  if (s.length > TITLE_MAX) throw httpError(400, `Workstream titles are at most ${TITLE_MAX} characters`);
  return s;
}

async function list(db, projectId) {
  const r = await (db || pool).query(
    `SELECT w.id, w.code, w.title, w.counter,
            (SELECT COUNT(*)::int FROM tickets t WHERE t.workstream_id = w.id) AS ticket_count,
            p.prefix
       FROM project_workstreams w JOIN projects p ON p.id = w.project_id
      WHERE w.project_id = $1
      ORDER BY length(w.code), w.code`,
    [projectId]
  );
  return r.rows.map(({ prefix, counter, ...w }) => ({
    ...w,
    capacity: capacity(w.code),
    next_ref: counter < capacity(w.code) ? formatRef(prefix, w.code, counter + 1) : null,
  }));
}

async function create(db, projectId, { code, title }, userId) {
  const c = normCode(code);
  if (!CODE_RE.test(c)) throw httpError(400, 'The workstream code is 1 or 2 letters (A–Z)');
  const t = cleanTitle(title);
  try {
    const r = await (db || pool).query(
      `INSERT INTO project_workstreams (project_id, code, title, created_by)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [projectId, c, t, userId || null]
    );
    return (await list(db, projectId)).find((w) => w.id === r.rows[0].id);
  } catch (e) {
    if (e.code === '23505') throw httpError(409, `Workstream ${c} already exists in this project`);
    if (e.code === '23503') throw httpError(404, 'Project not found');
    throw e;
  }
}

async function rename(db, projectId, id, title) {
  const r = await (db || pool).query(
    'UPDATE project_workstreams SET title = $1 WHERE id = $2 AND project_id = $3 RETURNING id',
    [cleanTitle(title), id, projectId]
  );
  if (!r.rows[0]) throw httpError(404, 'Workstream not found');
}

// Only an empty workstream can go: its letter is part of ticket numbers.
async function remove(db, projectId, id) {
  const n = await (db || pool).query('SELECT COUNT(*)::int AS n FROM tickets WHERE workstream_id = $1', [id]);
  if (n.rows[0].n > 0) throw httpError(409, 'Only an empty workstream can be deleted; move its tickets to another workstream first');
  const r = await (db || pool).query('DELETE FROM project_workstreams WHERE id = $1 AND project_id = $2 RETURNING id', [id, projectId]);
  if (!r.rows[0]) throw httpError(404, 'Workstream not found');
}

// The workstream a new or moved ticket uses, checked against its project.
async function resolve(db, projectId, workstreamId) {
  const id = Number(workstreamId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'workstream_id must be a workstream id');
  const r = await (db || pool).query(
    'SELECT id, code, title FROM project_workstreams WHERE id = $1 AND project_id = $2',
    [id, projectId]
  );
  if (!r.rows[0]) throw httpError(400, 'That workstream is not part of this project');
  return r.rows[0];
}

// Next free ref in a workstream (inside the caller's transaction). Skips a
// number already taken (e.g. by an imported ticket); refuses when full.
async function nextRef(client, workstreamId) {
  for (;;) {
    const r = await client.query(
      `UPDATE project_workstreams w SET counter = counter + 1
         FROM projects p
        WHERE w.id = $1 AND p.id = w.project_id
        RETURNING w.counter, w.code, p.prefix`,
      [workstreamId]
    );
    const row = r.rows[0];
    if (!row) throw httpError(400, 'Workstream not found');
    if (row.counter > capacity(row.code)) {
      throw httpError(409, `Workstream ${row.code} is full (${capacity(row.code)} tickets)`);
    }
    const ref = formatRef(row.prefix, row.code, row.counter);
    const taken = await client.query('SELECT 1 FROM tickets WHERE internal_ref = $1', [ref]);
    if (!taken.rows[0]) return ref;
  }
}

// Whether new tickets in this project must pick a workstream.
async function requiredFor(db, projectId) {
  const r = await (db || pool).query(
    'SELECT project_management, workstreams_enabled FROM projects WHERE id = $1',
    [projectId]
  );
  return !!(r.rows[0]?.project_management && r.rows[0]?.workstreams_enabled);
}

module.exports = { CODE_RE, capacity, formatRef, normCode, list, create, rename, remove, resolve, nextRef, requiredFor };
