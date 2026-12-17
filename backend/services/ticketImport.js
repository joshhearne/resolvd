// Ticket import (Admin → Import → Tickets).
//
// One CSV row per ticket. Two ways to pick the project:
//   - single: every row goes to the project chosen on the page;
//   - column: the `project` column names it by #TAG (the ticket prefix,
//     with or without the #).
//
// Numbering. Refs keep the usual PREFIX-NNNN shape.
//   - keep:     a row's old_id supplies the number (its last run of
//               digits: "INC-004521" → HELP-4521). Rows without an
//               old_id are numbered from the start number.
//   - renumber: every row is numbered from the start number.
// One start number covers every project (default 1001); a per-project
// start can override it. Generated numbers skip refs already in use.
// The old_id itself is always kept on the ticket (legacy_ref) and is
// searchable, and a ticket already imported with the same old_id in the
// same project is skipped, so re-uploading a file is safe.
//
// Imported tickets are history: no notifications, assignment rules or
// SLA clocks. The project's counter moves past the highest number used,
// so new tickets carry on after the import.

const { getMode, buildWritePatch } = require('./fields');
const blindIndex = require('./blindIndex');

const COLUMNS = ['project', 'old_id', 'title', 'description', 'status', 'priority',
  'submitter', 'assignee', 'created_at', 'resolved_at'];
const SAMPLE = [
  ['#HELP', 'INC-4521', 'Printer offline in accounting', 'HP M404 shows offline for the whole floor.', 'Closed', '3', 'jane.doe@acme.example', 'pat.kim@acme.example', '2025-03-14 09:12', '2025-03-14 11:40'],
  ['#HELP', 'INC-4522', 'New hire laptop', 'Laptop for Sam Lee starting Monday.', 'Open', '2', 'jane.doe@acme.example', '', '2025-03-15', ''],
  ['#WEB', '', 'Update footer address', '', 'Open', '4', '', '', '', ''],
];
const DEFAULT_START = 1001;
const MAX_NUMBER = 2147483647; // projects.ticket_counter is INTEGER

// Errors meant for the person importing (bad options), not server faults.
const userError = (message) => Object.assign(new Error(message), { userFacing: true });
const lc = (v) => String(v || '').trim().toLowerCase();
const formatRef = (prefix, n) => `${prefix}-${String(n).padStart(4, '0')}`;

// Last run of digits in an old system's id, or null.
function numberFromOldId(v) {
  const m = String(v || '').match(/(\d+)(?!.*\d)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_NUMBER ? n : null;
}

function parsePriority(v) {
  const s = lc(v).replace(/^p/, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : undefined;
}

// Dates: ISO, "YYYY-MM-DD HH:MM", or anything Date parses. Returns ISO,
// null for blank, undefined when unreadable or in the future.
function parseDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  const d = new Date(/^\d{4}-\d{2}-\d{2} \d/.test(s) ? s.replace(' ', 'T') : s);
  if (Number.isNaN(d.getTime()) || d.getFullYear() < 1990 || d.getTime() > Date.now() + 86400000) return undefined;
  return d.toISOString();
}

function cleanStart(v) {
  if (v === undefined || v === null || v === '') return DEFAULT_START;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= MAX_NUMBER ? n : undefined;
}

// Pure: give every row its number. `rows` are { projectId, oldNumber }
// (oldNumber null = needs a new one); `taken` maps projectId → Set of
// numbers already in use. Mutates nothing; returns numbers in row order
// (null where a kept number collides — the caller reports it).
function assignNumbers(rows, { numbering, start, startByProject = {}, taken }) {
  const used = new Map();
  const usedFor = (pid) => {
    if (!used.has(pid)) used.set(pid, new Set(taken.get(pid) || []));
    return used.get(pid);
  };
  const out = new Array(rows.length).fill(null);
  const clash = new Array(rows.length).fill(null);
  // Kept numbers first, so generated ones flow around them.
  if (numbering === 'keep') {
    rows.forEach((r, i) => {
      if (r.oldNumber == null) return;
      const u = usedFor(r.projectId);
      if (u.has(r.oldNumber)) { clash[i] = r.oldNumber; return; }
      u.add(r.oldNumber);
      out[i] = r.oldNumber;
    });
  }
  const next = new Map();
  rows.forEach((r, i) => {
    if (out[i] != null || clash[i] != null) return;
    if (numbering === 'keep' && r.oldNumber != null) return;
    const u = usedFor(r.projectId);
    let n = next.get(r.projectId) ?? (startByProject[r.projectId] || start);
    while (u.has(n)) n += 1;
    u.add(n);
    out[i] = n;
    next.set(r.projectId, n + 1);
  });
  return { numbers: out, clashes: clash };
}

// Build the plan. `client` is a pool or a transaction client; when
// `lock` is set the projects involved are locked so nothing else takes a
// number before the insert.
async function planTickets(client, { rows, header }, opts, importer, { lock = false } = {}) {
  const mode = opts.mode === 'column' ? 'column' : 'single';
  const numbering = opts.numbering === 'renumber' ? 'renumber' : 'keep';
  const start = cleanStart(opts.start);
  if (start === undefined) throw userError('Start number must be a whole number of 1 or more');
  const startByProject = {};
  for (const [k, v] of Object.entries(opts.start_by_project || {})) {
    if (v === '' || v == null) continue;
    const n = cleanStart(v);
    if (n === undefined) throw userError('Each project start number must be a whole number of 1 or more');
    startByProject[Number(k)] = n;
  }
  if (!header.has('title')) throw userError('Missing required column: title');
  if (mode === 'column' && !header.has('project')) throw userError('Add a project column (#TAG) or import into one project');

  const projRes = await client.query(
    `SELECT id, name, prefix, status, ticket_counter FROM projects ORDER BY id ${lock ? 'FOR UPDATE' : ''}`
  );
  const byPrefix = new Map(projRes.rows.map((p) => [p.prefix.toUpperCase(), p]));
  let single = null;
  if (mode === 'single') {
    single = projRes.rows.find((p) => p.id === Number(opts.project_id));
    if (!single) throw userError('Choose the project to import into');
    if (single.status !== 'active') throw userError(`${single.prefix} is archived`);
  }

  const statusRes = await client.query(
    `SELECT name, is_initial, is_terminal, semantic_tag FROM statuses WHERE kind = 'internal' ORDER BY sort_order, id`
  );
  const statuses = new Map(statusRes.rows.map((s) => [lc(s.name), s]));
  const initial = statusRes.rows.find((s) => s.is_initial) || statuses.get('open') || statusRes.rows[0];

  const emails = new Set();
  for (const r of rows) for (const c of ['submitter', 'assignee']) if (r.data[c]) emails.add(lc(r.data[c]));
  const userRes = emails.size
    ? await client.query(`SELECT id, LOWER(email) AS email, status FROM users WHERE LOWER(email) = ANY($1)`, [[...emails]])
    : { rows: [] };
  const users = new Map(userRes.rows.map((u) => [u.email, u]));

  const plan = rows.map((r) => ({ line: r.line, data: r.data, action: 'create', messages: [], key: '' }));
  // A row can have several problems; list them all so one pass fixes it.
  const fail = (p, msg) => { p.action = 'error'; p.error = p.error ? `${p.error}; ${msg}` : msg; };

  for (const p of plan) {
    const d = p.data;
    let proj = single;
    if (mode === 'column') {
      const tag = String(d.project || '').trim().replace(/^#/, '').toUpperCase();
      proj = tag ? byPrefix.get(tag) : null;
      if (tag) p.key = `#${tag}`;
      if (!tag) { fail(p, 'project is empty: give the #TAG'); continue; }
      if (!proj) { fail(p, `No project with tag #${tag}`); continue; }
      if (proj.status !== 'active') { fail(p, `#${proj.prefix} is archived`); continue; }
    }
    p.project = proj;
    p.title = String(d.title || '').trim();
    if (!p.title) fail(p, 'title is empty');
    else if (p.title.length > 500) fail(p, 'title is over 500 characters');
    p.description = d.description || null;
    p.legacyRef = String(d.old_id || '').trim() || null;
    if (p.legacyRef && p.legacyRef.length > 100) fail(p, 'old_id is over 100 characters');
    p.oldNumber = numbering === 'keep' && p.legacyRef ? numberFromOldId(p.legacyRef) : null;
    if (numbering === 'keep' && p.legacyRef && p.oldNumber == null) {
      fail(p, `old_id "${p.legacyRef}" has no number to keep. Use "Number everything fresh", or clear it to get a new number`);
    }
    const st = d.status ? statuses.get(lc(d.status)) : initial;
    if (!st) fail(p, `Unknown status "${d.status}". Statuses: ${statusRes.rows.map((s) => s.name).join(', ')}`);
    p.status = st;
    const pr = parsePriority(d.priority);
    if (pr === undefined) fail(p, 'priority must be 1–5 (or P1–P5)');
    p.priority = pr;
    for (const [col, field] of [['submitter', 'submitterId'], ['assignee', 'assigneeId']]) {
      if (!d[col]) { p[field] = null; continue; }
      const u = users.get(lc(d[col]));
      if (!u) fail(p, `${col} ${d[col]} isn't a user here. Import users first, or leave it blank`);
      else if (u.status === 'disabled') p.messages.push(`${col} ${d[col]} is disabled`);
      p[field] = u ? u.id : null;
    }
    if (!d.submitter) p.submitterId = importer.id;
    p.createdAt = parseDate(d.created_at);
    if (p.createdAt === undefined) fail(p, `created_at "${d.created_at}" isn't a date`);
    p.resolvedAt = parseDate(d.resolved_at);
    if (p.resolvedAt === undefined) fail(p, `resolved_at "${d.resolved_at}" isn't a date`);
    if (st && p.resolvedAt === null && (st.is_terminal || st.semantic_tag === 'resolved_pending_close')) {
      p.resolvedAt = p.createdAt || new Date().toISOString();
    }
    if (st && !(st.is_terminal || st.semantic_tag === 'resolved_pending_close') && p.resolvedAt) {
      p.messages.push(`resolved_at ignored: ${st.name} isn't a resolved status`);
      p.resolvedAt = null;
    }
  }

  // Already imported (same old_id in the same project) → skip.
  const legacy = plan.filter((p) => p.action !== 'error' && p.legacyRef);
  if (legacy.length) {
    const r = await client.query(
      `SELECT project_id, legacy_ref, internal_ref FROM tickets
        WHERE legacy_ref = ANY($1) AND project_id = ANY($2)`,
      [[...new Set(legacy.map((p) => p.legacyRef))], [...new Set(legacy.map((p) => p.project.id))]]
    );
    const done = new Map(r.rows.map((t) => [`${t.project_id}|${t.legacy_ref}`, t.internal_ref]));
    for (const p of legacy) {
      const ref = done.get(`${p.project.id}|${p.legacyRef}`);
      if (ref) { p.action = 'unchanged'; p.key = ref; p.messages.push(`Already imported as ${ref}`); }
    }
  }
  const seen = new Map();
  for (const p of plan) {
    if (p.action !== 'create' || !p.legacyRef) continue;
    const k = `${p.project.id}|${lc(p.legacyRef)}`;
    if (seen.has(k)) fail(p, `old_id ${p.legacyRef} is also on line ${seen.get(k)}`);
    else seen.set(k, p.line);
  }

  // Numbers already used by each prefix (refs are unique across projects).
  const live = plan.filter((p) => p.action === 'create');
  const projects = [...new Map(live.map((p) => [p.project.id, p.project])).values()];
  const taken = new Map();
  for (const proj of projects) {
    const r = await client.query(
      `SELECT internal_ref FROM tickets WHERE internal_ref LIKE $1`,
      [`${proj.prefix.replace(/[\\%_]/g, '\\$&')}-%`]
    );
    const set = new Set();
    const re = new RegExp(`^${proj.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`);
    for (const t of r.rows) {
      const m = t.internal_ref.match(re);
      if (m) set.add(Number(m[1]));
    }
    taken.set(proj.id, set);
  }
  const { numbers, clashes } = assignNumbers(
    live.map((p) => ({ projectId: p.project.id, oldNumber: p.oldNumber })),
    { numbering, start, startByProject, taken }
  );
  live.forEach((p, i) => {
    if (clashes[i] != null) {
      const ref = formatRef(p.project.prefix, clashes[i]);
      const inFile = live.some((q, j) => j < i && numbers[j] === clashes[i] && q.project.id === p.project.id);
      fail(p, inFile ? `${ref} is used by another row (old IDs with the same number)` : `${ref} already exists`);
      p.key = ref;
      return;
    }
    if (numbers[i] > MAX_NUMBER) { fail(p, 'ran out of ticket numbers'); return; }
    p.number = numbers[i];
    p.ref = formatRef(p.project.prefix, p.number);
    p.key = p.ref;
    if (p.legacyRef) p.messages.unshift(`Old ID ${p.legacyRef}`);
  });
  for (const p of plan) {
    if (!p.key) p.key = p.project ? `#${p.project.prefix}` : '';
    if (p.title) p.messages.push(p.title.length > 80 ? `${p.title.slice(0, 79)}…` : p.title);
  }

  // Per-project summary for the page (start overrides, ranges).
  const projectSummary = projects.map((proj) => {
    const mine = plan.filter((p) => p.action === 'create' && p.project.id === proj.id && p.number);
    const nums = mine.map((p) => p.number);
    return {
      id: proj.id, prefix: proj.prefix, name: proj.name,
      tickets: mine.length,
      first: nums.length ? formatRef(proj.prefix, Math.min(...nums)) : null,
      last: nums.length ? formatRef(proj.prefix, Math.max(...nums)) : null,
      next_number: Number(proj.ticket_counter) + 1,
      start: startByProject[proj.id] || null,
    };
  });
  return { plan, projects: projectSummary, options: { mode, numbering, start } };
}

async function applyTickets(client, plan, importer) {
  const mode = await getMode(client);
  const maxByProject = new Map();
  let created = 0;
  for (const p of plan) {
    if (p.action !== 'create') continue;
    const prio = p.priority || 3;
    const patch = await buildWritePatch(client, 'tickets', { title: p.title, description: p.description });
    const cols = ['project_id', 'internal_ref', 'legacy_ref', 'submitted_by', 'assigned_to', 'created_by',
      'impact', 'urgency', 'computed_priority', 'priority_override', 'effective_priority',
      'internal_status', 'resolved_at', 'title_blind_idx', 'source', 'created_at', 'updated_at',
      ...patch.cols];
    const when = p.createdAt || new Date().toISOString();
    const vals = [p.project.id, p.ref, p.legacyRef, p.submitterId, p.assigneeId, importer.id,
      2, 2, 3, p.priority || null, prio,
      p.status.name, p.resolvedAt, mode === 'standard' ? blindIndex.buildIndex(p.title) : null,
      'import', when, p.resolvedAt || when,
      ...patch.values];
    const r = await client.query(
      `INSERT INTO tickets (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      vals
    );
    const id = r.rows[0].id;
    if (p.submitterId && p.submitterId !== importer.id) {
      await client.query('INSERT INTO ticket_followers (ticket_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, p.submitterId]);
    }
    await client.query(
      `INSERT INTO audit_log (ticket_id, user_id, action, new_value, note) VALUES ($1, $2, 'ticket_created', $3, $4)`,
      [id, importer.id, p.ref, p.legacyRef ? `Imported from ${p.legacyRef}` : 'Imported']
    );
    maxByProject.set(p.project.id, Math.max(maxByProject.get(p.project.id) || 0, p.number));
    created++;
  }
  for (const [pid, max] of maxByProject) {
    await client.query('UPDATE projects SET ticket_counter = GREATEST(ticket_counter, $1) WHERE id = $2', [max, pid]);
  }
  await client.query(
    `INSERT INTO audit_log (ticket_id, user_id, action, note) VALUES (NULL, $1, 'tickets_imported', $2)`,
    [importer.id, `Tickets CSV: ${created} added`]
  );
  return created;
}

module.exports = {
  COLUMNS, SAMPLE, DEFAULT_START,
  planTickets, applyTickets,
  assignNumbers, numberFromOldId, parsePriority, parseDate, formatRef,
};
