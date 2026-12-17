// Scheduling for project-management projects: time needed in business
// time, finish dates, aligning linked tickets, and pushing work back when
// a ticket it depends on slips.
//
// Time runs on the project's business hours (businessHours.policyFor:
// the project's own window, else the org default). With no policy at
// all, Mon–Fri 09:00–17:00 in the org time zone. A "day" of time needed
// is one business-day window (8h on the default calendar), so 10 days
// starting on a Monday morning finish at close of business the Friday
// after next.
//
// A ticket's duration is its time needed when set; otherwise the business
// time between its start and due dates. Moving the start keeps the
// duration, so a task that slips 3 days also finishes 3 days later.
//
// Cascade: for every link blocker → blocked, the blocked ticket may not
// start before the blocker is due. When it would, it moves to the next
// business moment after the blocker's due date, keeping its duration,
// and the tickets waiting on it are checked the same way. Work is only
// ever pushed later, never pulled earlier. Complete tickets don't move.

const businessHours = require('./businessHours');
const deps = require('./dependencies');
const { auditLog } = require('./ticketHelpers');

const UNITS = ['minutes', 'hours', 'days'];
const MIN = 60_000;

// ---------------------------------------------------------------- calendar

function defaultCalendar(tz) {
  return {
    tz: tz || 'UTC', days: [1, 2, 3, 4, 5], start_time: '09:00', end_time: '17:00',
    enabled: true, holidays: [],
  };
}

async function orgTimezone() {
  try {
    const b = await require('./branding').getBranding();
    return b?.timezone || b?.default_timezone || 'UTC';
  } catch {
    return 'UTC';
  }
}

async function calendarFor(db, projectId) {
  const bh = await businessHours.policyFor(db, projectId).catch(() => null);
  if (bh && bh.enabled && (bh.days || []).length) return bh;
  return defaultCalendar(await orgTimezone());
}

function parseTime(str) {
  const [h, m] = String(str || '00:00').split(':').map(Number);
  return { hour: h || 0, minute: m || 0 };
}

function dayMinutes(bh) {
  const s = parseTime(bh.start_time);
  const e = parseTime(bh.end_time);
  const n = (e.hour * 60 + e.minute) - (s.hour * 60 + s.minute);
  return n > 0 ? n : 480;
}

// Business-minute value of a "time needed" amount.
function estimateMinutes(value, unit, bh) {
  const v = Number(value);
  if (!Number.isFinite(v) || v <= 0) return null;
  if (unit === 'minutes') return Math.round(v);
  if (unit === 'hours') return Math.round(v * 60);
  if (unit === 'days') return Math.round(v * dayMinutes(bh));
  return null;
}

const add = (date, minutes, bh) => businessHours.addBusinessMinutes(new Date(date), minutes, bh);

// Earliest business moment at or after `date` (itself, if it's inside a
// business window).
function nextWorkStart(date, bh) {
  return new Date(add(date, 1, bh).getTime() - MIN);
}

// Business time (minutes) between two instants; 0 when b <= a.
function businessMinutesBetween(a, b, bh) {
  const from = new Date(a);
  const to = new Date(b);
  if (!(to > from)) return 0;
  // Walk in day-sized jumps, then refine; bounded by the add() cap.
  let lo = 0;
  let hi = Math.max(1, Math.ceil((to - from) / MIN));
  if (add(from, hi, bh) <= to) return hi; // wall-clock bound already fits
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (add(from, mid, bh) <= to) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Latest business moment at or before `date`: the end of the business
// window it's in, or the close of the previous business day.
function lastWorkEndBefore(date, bh) {
  const target = new Date(date);
  // Step back a day at a time until there's business time before target.
  for (let back = 1; back <= 400; back++) {
    const probe = new Date(target.getTime() - back * 24 * 60 * MIN);
    const mins = businessMinutesBetween(probe, target, bh);
    if (mins > 0) return add(probe, mins, bh);
  }
  return target;
}

// Start that finishes exactly at `end` given `minutes` of work.
function startForFinish(end, minutes, bh) {
  const finish = new Date(end);
  for (let back = 1; back <= 2000; back++) {
    const probe = new Date(finish.getTime() - back * 24 * 60 * MIN);
    if (businessMinutesBetween(probe, finish, bh) >= minutes) {
      // Binary-search the latest start inside [probe, probe + 1 day].
      let lo = probe.getTime();
      let hi = probe.getTime() + 24 * 60 * MIN;
      while (hi - lo > MIN) {
        const mid = lo + Math.floor((hi - lo) / 2 / MIN) * MIN;
        if (businessMinutesBetween(new Date(mid), finish, bh) >= minutes) lo = mid;
        else hi = mid;
      }
      return nextWorkStart(new Date(lo), bh);
    }
  }
  return finish;
}

// Duration of a ticket row in business minutes, or null when unknown.
function durationOf(t, bh) {
  const est = estimateMinutes(t.estimate_value, t.estimate_unit, bh);
  if (est != null) return est;
  if (t.start_at && t.due_at) return businessMinutesBetween(t.start_at, t.due_at, bh);
  return null;
}

// New { start_at, due_at } when a ticket must start no earlier than
// `earliest`. Returns null when it doesn't need to move.
function pushTo(t, earliest, bh) {
  const start = t.start_at ? new Date(t.start_at) : null;
  const due = t.due_at ? new Date(t.due_at) : null;
  if (start && start >= earliest) return null;
  if (!start && (!due || due > earliest) && t.estimate_value == null) return null;
  const dur = durationOf(t, bh);
  const newStart = nextWorkStart(earliest, bh);
  let newDue;
  if (dur != null && dur > 0) newDue = add(newStart, dur, bh);
  else if (due && due > newStart) newDue = due;
  else newDue = add(newStart, dayMinutes(bh), bh);
  return { start_at: newStart, due_at: newDue };
}

// -------------------------------------------------------------- db helpers

const COLS = 'id, internal_ref, project_id, internal_status, start_at, due_at, estimate_value, estimate_unit';

async function load(client, id) {
  const r = await client.query(`SELECT ${COLS} FROM tickets WHERE id = $1`, [id]);
  return r.rows[0] || null;
}

const iso = (d) => (d ? new Date(d).toISOString() : null);

async function writeDates(client, t, next, userId, note) {
  const sets = [];
  const vals = [];
  if (iso(next.start_at) !== iso(t.start_at)) {
    vals.push(next.start_at);
    sets.push(`start_at = $${vals.length}`);
    await auditLog(client, { ticketId: t.id, userId, action: 'start_date_change', oldValue: iso(t.start_at), newValue: iso(next.start_at), note });
  }
  if (iso(next.due_at) !== iso(t.due_at)) {
    vals.push(next.due_at);
    sets.push(`due_at = $${vals.length}`);
    await auditLog(client, { ticketId: t.id, userId, action: 'due_date_change', oldValue: iso(t.due_at), newValue: iso(next.due_at), note });
  }
  if (!sets.length) return false;
  vals.push(t.id);
  await client.query(`UPDATE tickets SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${vals.length}`, vals);
  return true;
}

// Push everything downstream of `ticketId` that would start before its
// blocker is due. Returns [{ id, ref, start_at, due_at }] for what moved.
async function cascadeFrom(client, ticketId, userId) {
  const moved = [];
  const statuses = await deps.statusMap(client);
  const queue = [ticketId];
  const cal = new Map();
  const calendar = async (pid) => {
    if (!cal.has(pid)) cal.set(pid, await calendarFor(client, pid));
    return cal.get(pid);
  };
  for (let guard = 0; queue.length && guard < 1000; guard++) {
    const blocker = await load(client, queue.shift());
    if (!blocker?.due_at) continue;
    const r = await client.query(
      `SELECT ${COLS.split(', ').map((c) => `t.${c}`).join(', ')}
         FROM ticket_dependencies d JOIN tickets t ON t.id = d.blocked_id
        WHERE d.blocker_id = $1`,
      [blocker.id]
    );
    for (const t of r.rows) {
      if (deps.isComplete(statuses.get(t.internal_status))) continue;
      const bh = await calendar(t.project_id);
      const earliest = nextWorkStart(blocker.due_at, bh);
      const next = pushTo(t, earliest, bh);
      if (!next) continue;
      if (await writeDates(client, t, next, userId, `Moved after ${blocker.internal_ref} slipped`)) {
        moved.push({ id: t.id, ref: t.internal_ref, start_at: iso(next.start_at), due_at: iso(next.due_at) });
        queue.push(t.id);
      }
    }
  }
  return moved;
}

// The two ways to line up a link blocker (A) → blocked (B):
//   follower: B starts at the next business moment after A is due.
//   leader:   A is due at the close of business before B starts.
// Each keeps the moved ticket's duration. Returns null for an option
// that can't be worked out (missing dates) or wouldn't change anything.
async function alignmentOptions(client, a, b) {
  const bhB = await calendarFor(client, b.project_id);
  const bhA = bhB; // same project
  const out = {};
  if (a.due_at) {
    const start = nextWorkStart(a.due_at, bhB);
    if (iso(start) !== iso(b.start_at)) {
      const dur = durationOf(b, bhB);
      const due = dur != null && dur > 0 ? add(start, dur, bhB)
        : (b.due_at && new Date(b.due_at) > start ? new Date(b.due_at) : add(start, dayMinutes(bhB), bhB));
      out.follower = { ticket_id: b.id, ref: b.internal_ref, start_at: iso(start), due_at: iso(due) };
    }
  }
  if (b.start_at) {
    const due = lastWorkEndBefore(b.start_at, bhA);
    if (iso(due) !== iso(a.due_at)) {
      const dur = durationOf(a, bhA);
      let start = a.start_at ? new Date(a.start_at) : null;
      if (dur != null && dur > 0) start = startForFinish(due, dur, bhA);
      else if (start && start > due) start = startForFinish(due, dayMinutes(bhA), bhA);
      out.leader = { ticket_id: a.id, ref: a.internal_ref, start_at: iso(start), due_at: iso(due) };
    }
  }
  return out;
}

module.exports = {
  UNITS, defaultCalendar, calendarFor, dayMinutes, estimateMinutes,
  nextWorkStart, businessMinutesBetween, lastWorkEndBefore, startForFinish,
  durationOf, pushTo, add, load, writeDates, cascadeFrom, alignmentOptions,
};
