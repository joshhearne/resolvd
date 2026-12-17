import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import toast from "react-hot-toast";
import { api } from "../utils/api";
import { useAuth } from "../context/AuthContext";
import PageShell from "../components/PageShell";
import { formatEstimate } from "../components/PrioritySliders";

// Project plan: a board (Kanban by internal status) and a timeline
// (Gantt bars from start to due date, with dependency arrows) for a
// project run in project-management mode. Visibility follows the ticket
// grid; the server enforces dependency rules, so a drag that would start
// blocked work bounces back with the reason.
//
// People who don't manage the project see only their own items. A
// blocking or waiting ticket that isn't theirs comes back anonymized
// (`linked`): the ref and whether it's complete, no other details.

const DAY = 86400000;
const RECENT_DONE_DAYS = 14;
const ZOOMS = { day: 36, week: 14, month: 5 };

function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
function fmtDate(d) {
  return d ? new Date(d).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
}

export default function ProjectPlan() {
  const { id } = useParams();
  const { user } = useAuth();
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState("");
  const [view, setView] = useState(() => {
    try { return localStorage.getItem("plan.view") || "board"; } catch { return "board"; }
  });
  const [showDone, setShowDone] = useState(false);
  // Workstream filter: "" = all, a workstream id, or "none". Remembered per project.
  const wsKey = `plan.workstream.${id}`;
  const [wsFilter, setWsFilter] = useState(() => {
    try { return localStorage.getItem(`plan.workstream.${id}`) || ""; } catch { return ""; }
  });
  function pickWorkstream(v) {
    setWsFilter(v);
    try { if (v) localStorage.setItem(wsKey, v); else localStorage.removeItem(wsKey); } catch { /* private mode */ }
  }

  const load = useCallback(async () => {
    try {
      setPlan(await api.get(`/api/projects/${id}/plan`));
      setError("");
    } catch (e) {
      setError(e.message);
    }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  function pickView(v) {
    setView(v);
    try { localStorage.setItem("plan.view", v); } catch { /* private mode */ }
  }

  // Derived: which tickets are blocked (an incomplete blocker) and how
  // many open tickets wait on each.
  const derived = useMemo(() => {
    if (!plan) return null;
    const linked = plan.linked || [];
    const byId = new Map([...plan.tickets, ...linked].map((t) => [t.id, t]));
    const blockedBy = new Map();
    const waiting = new Map();
    // For anonymized tickets: how each one relates to the viewer's tickets.
    const relations = new Map(linked.map((t) => [t.id, { blocks: [], waitsOn: [] }]));
    for (const e of plan.dependencies) {
      const blocker = byId.get(e.blocker_id);
      const blocked = byId.get(e.blocked_id);
      if (!blocker || !blocked) continue;
      if (relations.has(blocker.id)) relations.get(blocker.id).blocks.push(blocked.ref);
      if (relations.has(blocked.id)) relations.get(blocked.id).waitsOn.push(blocker.ref);
      if (blocker.complete) continue;
      if (!blockedBy.has(blocked.id)) blockedBy.set(blocked.id, []);
      blockedBy.get(blocked.id).push(blocker.ref);
      if (!blocked.complete) waiting.set(blocker.id, (waiting.get(blocker.id) || 0) + 1);
    }
    const cutoff = Date.now() - RECENT_DONE_DAYS * DAY;
    const wsOn = plan.project.workstreams_enabled && (plan.workstreams || []).length > 0;
    const wsCode = new Map((plan.workstreams || []).map((w) => [w.id, w.code]));
    // A remembered workstream that no longer exists shows everything.
    const filterOn = wsOn && wsFilter && (wsFilter === "none" || wsCode.has(Number(wsFilter)));
    const inWorkstream = (t) => !filterOn
      || (wsFilter === "none" ? !t.workstream_id : String(t.workstream_id) === wsFilter);
    const visible = plan.tickets.filter(
      (t) => (showDone || !t.complete || (t.resolved_at && new Date(t.resolved_at).getTime() >= cutoff)) && inWorkstream(t),
    );
    // Birds-eye view: keep each workstream's work together (A before B).
    if (wsOn) {
      const key = (t) => wsCode.get(t.workstream_id) || "~";
      visible.sort((a, b) => key(a).length - key(b).length || key(a).localeCompare(key(b)));
    }
    const linkedVisible = linked
      .filter((t) => showDone || !t.complete)
      .map((t) => ({ ...t, ...relations.get(t.id) }));
    return { byId, blockedBy, waiting, visible, linked: linkedVisible };
  }, [plan, showDone, wsFilter]);

  const canMove = ["Admin", "Manager", "Tech"].includes(user?.role);

  async function moveTicket(ticket, status) {
    if (ticket.status === status) return;
    const prev = plan;
    setPlan((p) => ({
      ...p,
      tickets: p.tickets.map((t) => (t.id === ticket.id
        ? { ...t, status, complete: !!p.statuses.find((s) => s.name === status)?.complete }
        : t)),
    }));
    try {
      await api.patch(`/api/tickets/${ticket.id}`, { internal_status: status });
      load();
    } catch (e) {
      setPlan(prev);
      toast.error(e.message);
    }
  }

  if (error) {
    return (
      <PageShell variant="wide">
        <p className="text-sm text-red-600">{error}</p>
      </PageShell>
    );
  }
  if (!plan || !derived) {
    return (
      <PageShell variant="wide">
        <p className="text-sm text-fg-muted">Loading…</p>
      </PageShell>
    );
  }

  const { project } = plan;
  return (
    <PageShell variant="wide" className="space-y-4">
      <div className="text-xs text-fg-muted">
        <Link to="/projects" className="hover:text-brand">Projects</Link>
        <span className="mx-1">/</span>
        {["Admin", "Manager"].includes(user?.role) ? (
          <Link to={`/projects/${project.id}`} className="hover:text-brand">{project.name}</Link>
        ) : (
          <span>{project.name}</span>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <span className="font-mono text-sm bg-surface-2 px-2 py-0.5 rounded">{project.prefix}</span>
            <h1 className="text-lg font-semibold text-fg">{project.name} plan</h1>
          </div>
          <p className="text-xs text-fg-muted mt-0.5">
            {derived.visible.length} ticket{derived.visible.length === 1 ? "" : "s"}
            {plan.own_items_only && " assigned to or submitted by you"}
            {plan.truncated && " (showing the first 2,000)"}
            {!project.project_management && " · project-management mode is off for this project"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {project.workstreams_enabled && (plan.workstreams || []).length > 0 && (
            <label className="flex items-center gap-2 text-xs text-fg">
              Workstream
              <select
                value={wsFilter}
                onChange={(e) => pickWorkstream(e.target.value)}
                className="border border-border-strong rounded-md px-2 py-1 text-xs bg-surface"
              >
                <option value="">All workstreams</option>
                {plan.workstreams.map((w) => (
                  <option key={w.id} value={String(w.id)}>{w.code} · {w.title}</option>
                ))}
                {plan.tickets.some((t) => !t.workstream_id) && <option value="none">No workstream</option>}
              </select>
            </label>
          )}
          <label className="flex items-center gap-2 text-xs text-fg">
            <input
              type="checkbox"
              checked={showDone}
              onChange={(e) => setShowDone(e.target.checked)}
              className="h-4 w-4 rounded border-border-strong"
            />
            Show all completed
          </label>
          <div className="inline-flex rounded-md border border-border-strong overflow-hidden" role="tablist">
            {[["board", "Board"], ["timeline", "Timeline"]].map(([k, label]) => (
              <button
                key={k}
                role="tab"
                aria-selected={view === k}
                onClick={() => pickView(k)}
                className={`px-3 py-1.5 text-xs font-medium ${view === k ? "bg-brand text-white" : "bg-surface text-fg hover:bg-surface-2"}`}
              >
                {label}
              </button>
            ))}
          </div>
          <Link to={`/tickets/new?project_id=${project.id}`} className="btn-primary btn btn-sm">New ticket</Link>
        </div>
      </div>

      {view === "board" ? (
        <>
          <LinkedList items={derived.linked} />
          <Board plan={plan} derived={derived} canMove={canMove} onMove={moveTicket} />
        </>
      ) : (
        <>
          <Timeline plan={plan} derived={derived} canEdit={!!plan.can_manage} onChanged={load} />
          <LinkedList items={derived.linked} />
        </>
      )}
    </PageShell>
  );
}

function TicketCard({ t, derived, draggable, onDragStart }) {
  const blockers = derived.blockedBy.get(t.id) || [];
  const waiting = derived.waiting.get(t.id) || 0;
  const overdue = t.due_at && !t.complete && new Date(t.due_at) < new Date();
  return (
    <div
      draggable={draggable}
      onDragStart={onDragStart}
      className={`rounded-md border bg-surface p-2.5 shadow-sm ${draggable ? "cursor-grab active:cursor-grabbing" : ""} ${blockers.length ? "border-amber-400/70" : "border-border"} ${t.complete ? "opacity-70" : ""}`}
    >
      <div className="flex items-center justify-between gap-2">
        <Link to={`/tickets/${t.id}`} className="font-mono text-[11px] text-brand hover:underline">{t.ref}</Link>
        {t.assignee_name && (
          <span className="truncate text-[11px] text-fg-muted" title={t.assignee_name}>{t.assignee_name}</span>
        )}
      </div>
      <p className="mt-1 text-sm text-fg line-clamp-2" title={t.title || ""}>{t.title}</p>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
        {blockers.length > 0 && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-800 dark:text-amber-300" title={`Blocked by ${blockers.join(", ")}`}>
            Blocked by {blockers.join(", ")}
          </span>
        )}
        {waiting > 0 && (
          <span className="rounded bg-brand/10 px-1.5 py-0.5 text-fg" title="Open tickets that can't start until this one is complete">
            {waiting} waiting
          </span>
        )}
        {(t.start_at || t.due_at) && (
          <span className={overdue ? "text-red-600 dark:text-red-400" : "text-fg-muted"}>
            {t.start_at ? fmtDate(t.start_at) : ""}{t.start_at && t.due_at ? " – " : ""}{t.due_at ? `${t.start_at ? "" : "Due "}${fmtDate(t.due_at)}` : ""}
          </span>
        )}
      </div>
    </div>
  );
}

function Board({ plan, derived, canMove, onMove }) {
  const [dragId, setDragId] = useState(null);
  const [over, setOver] = useState(null);
  const columns = plan.statuses.filter(
    (s) => !s.is_terminal || derived.visible.some((t) => t.status === s.name),
  );
  // Tickets in a status no longer configured still need a column.
  const known = new Set(plan.statuses.map((s) => s.name));
  const orphan = [...new Set(derived.visible.filter((t) => !known.has(t.status)).map((t) => t.status))];
  const all = [...columns, ...orphan.map((name) => ({ name, color: "#888888" }))];

  return (
    <div className="flex gap-3 overflow-x-auto pb-3">
      {all.map((s) => {
        const items = derived.visible.filter((t) => t.status === s.name);
        return (
          <div
            key={s.name}
            onDragOver={(e) => { if (canMove && dragId) { e.preventDefault(); setOver(s.name); } }}
            onDragLeave={() => setOver((o) => (o === s.name ? null : o))}
            onDrop={(e) => {
              e.preventDefault();
              setOver(null);
              const t = derived.byId.get(dragId);
              setDragId(null);
              if (t) onMove(t, s.name);
            }}
            className={`flex w-72 shrink-0 flex-col rounded-lg border bg-surface-2/60 ${over === s.name ? "border-brand" : "border-border"}`}
          >
            <div className="flex items-center gap-2 px-3 py-2 border-b border-border">
              <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: s.color || "#888" }} />
              <span className="text-xs font-semibold text-fg">{s.name}</span>
              <span className="ml-auto text-[11px] text-fg-muted">{items.length}</span>
            </div>
            <div className="flex min-h-24 flex-col gap-2 p-2">
              {items.map((t) => (
                <TicketCard
                  key={t.id}
                  t={t}
                  derived={derived}
                  draggable={canMove}
                  onDragStart={(e) => { setDragId(t.id); e.dataTransfer.effectAllowed = "move"; }}
                />
              ))}
              {items.length === 0 && <p className="px-1 py-2 text-[11px] text-fg-dim">No tickets</p>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// An anonymized ticket: ref, done or not, and how it links to yours.
function LinkedCard({ t }) {
  return (
    <div className="rounded-md border border-border bg-surface p-2.5">
      <div className="flex items-center gap-2">
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${t.complete ? "bg-green-500" : "bg-amber-500"}`}
          title={t.complete ? "Complete" : "Not complete"}
        />
        <span className="font-mono text-[11px] text-fg">{t.ref}</span>
        <span className="ml-auto text-[11px] text-fg-dim">{t.complete ? "Complete" : "Not complete"}</span>
      </div>
      <p className="mt-1 text-xs italic text-fg-dim">Details hidden</p>
      <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px]">
        {t.blocks.length > 0 && (
          <span className={`rounded px-1.5 py-0.5 ${t.complete ? "bg-surface-2 text-fg-muted" : "bg-amber-500/15 text-amber-800 dark:text-amber-300"}`}>
            Blocks {t.blocks.join(", ")}
          </span>
        )}
        {t.waitsOn.length > 0 && (
          <span className="rounded bg-brand/10 px-1.5 py-0.5 text-fg">
            Waiting on {t.waitsOn.join(", ")}
          </span>
        )}
      </div>
    </div>
  );
}

function LinkedList({ items, className = "" }) {
  if (!items.length) return null;
  return (
    <div className={`rounded-lg border border-dashed border-border-strong bg-surface-2/30 p-3 ${className}`}>
      <h3 className="text-xs font-semibold uppercase tracking-wide text-fg-dim">
        Linked tickets ({items.length}) · details hidden
      </h3>
      <p className="mt-0.5 text-[11px] text-fg-muted">
        Other people&apos;s work that yours depends on, or that waits on yours.
      </p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {items.map((t) => <LinkedCard key={t.id} t={t} />)}
      </div>
    </div>
  );
}

const ROW_H = 34;
const LABEL_W = 240;
const HEADER_H = 40;

function shiftDays(iso, days) {
  return new Date(new Date(iso).getTime() + days * DAY).toISOString();
}

function Timeline({ plan, derived, canEdit, onChanged }) {
  const navigate = useNavigate();
  const [zoom, setZoom] = useState("week");
  // Bar being dragged: mode "move" shifts the dates, "end" moves the due date.
  const [drag, setDrag] = useState(null); // { id, mode, x0, dx }
  const [busyId, setBusyId] = useState(null);
  const dayW = ZOOMS[zoom];
  const statusColor = useMemo(() => new Map(plan.statuses.map((s) => [s.name, s.color])), [plan.statuses]);

  // A bar runs from the start date (or creation) to the due date. Tickets
  // with neither a start nor a due date aren't scheduled yet.
  const scheduled = [];
  const unscheduled = [];
  for (const t of derived.visible) {
    if (!t.start_at && !t.due_at) { unscheduled.push(t); continue; }
    const s = startOfDay(t.start_at || t.created_at);
    let e = startOfDay(t.due_at || t.start_at);
    if (e < s) e = s;
    scheduled.push({ t, s, e });
  }
  // Grouped by workstream (A, B, … then none) when the project uses them.
  const wsOrder = new Map((plan.project.workstreams_enabled ? plan.workstreams || [] : []).map((w, i) => [w.id, i]));
  const grp = (t) => (wsOrder.size ? wsOrder.get(t.workstream_id) ?? wsOrder.size : 0);
  scheduled.sort((a, b) => grp(a.t) - grp(b.t) || a.s - b.s || a.e - b.e);

  if (scheduled.length === 0) {
    return (
      <div className="rounded-lg border border-border bg-surface p-6 text-sm text-fg-muted">
        Nothing is scheduled yet. Give tickets a start or due date and they appear here.
        <UnscheduledList items={unscheduled} />
      </div>
    );
  }

  const today = startOfDay(new Date());
  let min = Math.min(...scheduled.map((x) => x.s.getTime()), today.getTime());
  let max = Math.max(...scheduled.map((x) => x.e.getTime()), today.getTime());
  min -= 3 * DAY;
  max += 7 * DAY;
  // Show at least ~1000px of chart so short plans still fill the panel.
  max = Math.max(max, min + Math.ceil(1000 / dayW) * DAY);
  const days = Math.round((max - min) / DAY) + 1;
  const width = days * dayW;
  const x = (d) => Math.round((startOfDay(d).getTime() - min) / DAY) * dayW;
  const rowOf = new Map(scheduled.map((r, i) => [r.t.id, i]));
  const height = scheduled.length * ROW_H;

  // Header ticks: every day at day zoom, Mondays at week zoom, the 1st at month zoom.
  const ticks = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(min + i * DAY);
    const show = zoom === "day" || (zoom === "week" && d.getDay() === 1) || (zoom === "month" && d.getDate() === 1);
    if (show) ticks.push({ d, left: i * dayW });
  }
  const tickLabel = (d) => (zoom === "month"
    ? d.toLocaleDateString(undefined, { month: "short", year: "2-digit" })
    : zoom === "week" ? fmtDate(d) : String(d.getDate()));

  const arrows = plan.dependencies
    .filter((e) => rowOf.has(e.blocker_id) && rowOf.has(e.blocked_id))
    .map((e) => {
      const a = scheduled[rowOf.get(e.blocker_id)];
      const b = scheduled[rowOf.get(e.blocked_id)];
      const x1 = x(a.e) + dayW;
      const y1 = rowOf.get(e.blocker_id) * ROW_H + ROW_H / 2;
      const x2 = x(b.s);
      const y2 = rowOf.get(e.blocked_id) * ROW_H + ROW_H / 2;
      const late = x2 < x1; // blocked work is planned to start before its blocker ends
      const d = `M${x1},${y1} H${x1 + 8} V${y2} H${x2}`;
      return { id: e.id, d, late };
    });

  // Save a date change. Moving shifts the start (the server keeps the
  // time needed, so the due date follows); "end" moves only the due date.
  // Tickets waiting on this one are pushed back if they'd now start early.
  async function commit(t, mode, days) {
    if (!days) return;
    let body;
    if (mode === "move") {
      body = t.start_at ? { start_at: shiftDays(t.start_at, days) } : { due_at: shiftDays(t.due_at, days) };
    } else {
      const due = shiftDays(t.due_at || t.start_at, days);
      if (t.start_at && new Date(due) < startOfDay(t.start_at)) {
        toast.error("The due date can't be before the start");
        return;
      }
      body = { due_at: due };
    }
    setBusyId(t.id);
    try {
      const r = await api.patch(`/api/tickets/${t.id}`, body);
      const moved = r.schedule_moved || [];
      toast.success(
        `${t.ref}: ${r.start_at ? `starts ${fmtDate(r.start_at)}, ` : ""}due ${fmtDate(r.due_at)}` +
          (moved.length ? `. Pushed back ${moved.map((m) => m.ref).join(", ")}` : ""),
        { duration: moved.length ? 6000 : 3000 },
      );
      await onChanged();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusyId(null);
    }
  }

  const editable = (t) => canEdit && !t.complete && busyId !== t.id;
  function onPointerDown(e, t, mode) {
    if (!editable(t) || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDrag({ id: t.id, mode, x0: e.clientX, dx: 0 });
  }
  function onPointerMove(e) {
    if (!drag) return;
    const dx = e.clientX - drag.x0;
    setDrag((d) => (d ? { ...d, dx } : d));
  }
  function onPointerUp(e, t) {
    if (!drag || drag.id !== t.id) return;
    e.stopPropagation();
    const { mode, dx } = drag;
    setDrag(null);
    if (mode === "move" && Math.abs(dx) < 4) { navigate(`/tickets/${t.id}`); return; }
    commit(t, mode, Math.round(dx / dayW));
  }
  function onKeyDown(e, t) {
    if (e.key === "Enter") { navigate(`/tickets/${t.id}`); return; }
    if (!editable(t) || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault();
    commit(t, e.shiftKey ? "end" : "move", e.key === "ArrowRight" ? 1 : -1);
  }

  return (
    <div className="space-y-3">
      {canEdit && (
        <p className="text-[11px] text-fg-muted">
          Drag a bar to move its dates, or drag its right edge to change the due date (keyboard: arrow keys move a
          day, Shift+arrow moves the due date). Moving keeps the time needed, and work waiting on it is pushed back.
        </p>
      )}
      <div className="flex items-center gap-2 text-xs">
        <span className="text-fg-muted">Zoom</span>
        {Object.keys(ZOOMS).map((z) => (
          <button
            key={z}
            onClick={() => setZoom(z)}
            className={`rounded px-2 py-1 capitalize ${zoom === z ? "bg-brand text-white" : "bg-surface-2 text-fg hover:bg-surface-2/70"}`}
          >
            {z}
          </button>
        ))}
        <span className="ml-auto flex items-center gap-3 text-fg-muted">
          <span className="flex items-center gap-1"><span className="inline-block h-px w-5 bg-fg-muted" /> depends on</span>
          <span className="flex items-center gap-1"><span className="inline-block h-px w-5 bg-red-500" /> starts before blocker ends</span>
        </span>
      </div>
      <div className="flex rounded-lg border border-border bg-surface overflow-hidden">
        {/* Labels */}
        <div className="shrink-0 border-r border-border" style={{ width: LABEL_W }}>
          <div className="border-b border-border px-3 text-[11px] font-semibold uppercase tracking-wide text-fg-dim flex items-center" style={{ height: HEADER_H }}>
            Ticket
          </div>
          {scheduled.map(({ t }) => (
            <div key={t.id} className="flex items-center gap-2 border-b border-border/60 px-3" style={{ height: ROW_H }}>
              <Link to={`/tickets/${t.id}`} className="shrink-0 font-mono text-[11px] text-brand hover:underline">{t.ref}</Link>
              <span className="truncate text-xs text-fg" title={t.title || ""}>{t.title}</span>
            </div>
          ))}
        </div>
        {/* Chart */}
        <div className="min-w-0 flex-1 overflow-x-auto">
          <div className="relative" style={{ width, height: HEADER_H + height }}>
            <div className="sticky top-0 border-b border-border bg-surface" style={{ height: HEADER_H }}>
              {ticks.map(({ d, left }) => (
                <span key={left} className="absolute top-3 text-[10px] text-fg-muted whitespace-nowrap" style={{ left: left + 2 }}>
                  {tickLabel(d)}
                </span>
              ))}
            </div>
            <div className="absolute left-0 right-0" style={{ top: HEADER_H, height }}>
              {ticks.map(({ left }) => (
                <div key={left} className="absolute top-0 bottom-0 border-l border-border/50" style={{ left }} />
              ))}
              {scheduled.map((_, i) => (
                <div key={i} className="absolute left-0 right-0 border-b border-border/40" style={{ top: (i + 1) * ROW_H - 1 }} />
              ))}
              <div className="absolute top-0 bottom-0 w-px bg-red-500/70" style={{ left: x(today) + dayW / 2 }} title="Today" />
              {scheduled.map(({ t, s, e }, i) => {
                const blocked = (derived.blockedBy.get(t.id) || []).length > 0;
                const color = statusColor.get(t.status) || "#888888";
                const est = formatEstimate(t.estimate_value, t.estimate_unit || "days");
                const snap = drag && drag.id === t.id ? Math.round(drag.dx / dayW) : 0;
                const left = x(s) + (drag?.mode === "move" ? snap * dayW : 0);
                const w = Math.max(dayW, x(e) - x(s) + dayW + (drag?.mode === "end" ? snap * dayW : 0));
                const tip = `${t.ref} · ${t.status}${t.start_at ? ` · starts ${fmtDate(t.start_at)}` : ""}${t.due_at ? ` · due ${fmtDate(t.due_at)}` : ""}${est ? ` · needs ${est}` : ""}${blocked ? ` · blocked by ${derived.blockedBy.get(t.id).join(", ")}` : ""}`;
                const cls = `absolute flex items-center overflow-hidden rounded px-1.5 text-[10px] font-medium text-white ${t.complete ? "opacity-50" : ""} ${blocked ? "ring-2 ring-amber-400" : ""}`;
                const style = { left, width: w, top: i * ROW_H + 7, height: ROW_H - 14, backgroundColor: color };
                const label = w > 60 && (
                  <span className="truncate">
                    {t.assignee_name || t.status}
                    {est && w > 120 && <span className="opacity-80"> · {est.replace(" business", "")}</span>}
                  </span>
                );
                if (!editable(t) && busyId !== t.id) {
                  return (
                    <Link key={t.id} to={`/tickets/${t.id}`} title={tip} className={cls} style={style}>
                      {label}
                    </Link>
                  );
                }
                return (
                  <div
                    key={t.id}
                    role="button"
                    tabIndex={0}
                    title={tip}
                    aria-label={`${tip}. Arrow keys move it a day, Shift+arrow moves the due date, Enter opens it.`}
                    className={`${cls} touch-none select-none ${busyId === t.id ? "opacity-60" : "cursor-grab"} ${snap ? "ring-2 ring-brand" : ""} focus:outline-none focus-visible:ring-2 focus-visible:ring-brand`}
                    style={style}
                    onPointerDown={(ev) => onPointerDown(ev, t, "move")}
                    onPointerMove={onPointerMove}
                    onPointerUp={(ev) => onPointerUp(ev, t)}
                    onPointerCancel={() => setDrag(null)}
                    onKeyDown={(ev) => onKeyDown(ev, t)}
                  >
                    {label}
                    <span
                      aria-hidden="true"
                      className="absolute right-0 top-0 h-full w-2 cursor-ew-resize bg-white/30"
                      onPointerDown={(ev) => onPointerDown(ev, t, "end")}
                      onPointerMove={onPointerMove}
                      onPointerUp={(ev) => onPointerUp(ev, t)}
                    />
                  </div>
                );
              })}
              <svg className="pointer-events-none absolute inset-0" width={width} height={height} aria-hidden="true">
                <defs>
                  <marker id="plan-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                    <path d="M0,0 L8,4 L0,8 z" fill="currentColor" />
                  </marker>
                </defs>
                {arrows.map((a) => (
                  <path
                    key={a.id}
                    d={a.d}
                    fill="none"
                    strokeWidth="1.5"
                    className={a.late ? "text-red-500" : "text-fg-muted"}
                    stroke="currentColor"
                    markerEnd="url(#plan-arrow)"
                  />
                ))}
              </svg>
            </div>
          </div>
        </div>
      </div>
      <UnscheduledList items={unscheduled} />
    </div>
  );
}

function UnscheduledList({ items }) {
  if (!items.length) return null;
  return (
    <div className="rounded-lg border border-border bg-surface p-3">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-fg-dim">
        Not scheduled ({items.length})
      </h3>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
        {items.map((t) => (
          <li key={t.id} className="text-xs">
            <Link to={`/tickets/${t.id}`} className="font-mono text-brand hover:underline">{t.ref}</Link>{" "}
            <span className="text-fg">{t.title}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
