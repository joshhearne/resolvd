import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from "react";
import { createPortal } from "react-dom";
import { Link, useParams, useNavigate, useLocation } from "react-router-dom";
import toast from "react-hot-toast";
import { api } from "../utils/api";
import { pushRecentTicket } from "../utils/recentTickets";
import { useAuth } from "../context/AuthContext";
import {
  computePriority,
  priorityClass,
  IMPACT_LABELS,
  URGENCY_LABELS,
} from "../utils/helpers";
import HybridTime from "../components/HybridTime";
import SlaTimer from "../components/SlaTimer";
import TimeTracker from "../components/TimeTracker";
import AiUsageBadge from "../components/AiUsageBadge";
import AiRewriteButton from "../components/AiRewriteButton";
import CustomFieldsCard from "../components/CustomFieldsCard";
import ApplyFormDialog from "../components/ApplyFormDialog";
import MentionTextarea from "../components/MentionTextarea";
import {
  useStatuses,
  nextAllowedStatusIds,
  statusByName,
  suggestedExternalForInternal,
  DEFAULT_INTERNAL_STATUSES,
  DEFAULT_EXTERNAL_STATUSES,
} from "../context/StatusesContext";
import PriorityBadge from "../components/PriorityBadge";
import TicketLinkPicker from "../components/TicketLinkPicker";
import WorkstreamPicker from "../components/WorkstreamPicker";
import PrioritySliders, { EstimateInput, formatEstimate, legacyToLevel } from "../components/PrioritySliders";
import StatusBadge from "../components/StatusBadge";
import MarkdownEditor from "../components/MarkdownEditor";
import MarkdownContent from "../components/MarkdownContent";
import SourceEmailReveal from "../components/SourceEmailReveal";
import ConfirmDialog from "../components/ConfirmDialog";
import PhoneticPopover from "../components/PhoneticPopover";
import MergePicker from "../components/MergePicker";
import { vendorPillStyle, VENDOR_PILL_CLASSES } from "../utils/vendorColor";
import { isUrlLike, truncateRef } from "../utils/externalRef";
import PageShell from "../components/PageShell";
import CannedPicker from "../components/CannedPicker";
import RunbookPanel from "../components/RunbookPanel";
import TroveKbKnowledge from "../components/TroveKbKnowledge";
import AssistBriefModal from "../components/AssistBriefModal";
import KbLinkInserter from "../components/KbLinkInserter";
import TargetLinksDialog from "../components/TargetLinksDialog";
import { hasKbLink } from "../utils/kbLinks";
import TroveKbRunbookPanel from "../components/TroveKbRunbookPanel";
import NumberInput from "../components/NumberInput";
import TicketPeople from "../components/TicketPeople";
import TicketVendorSupport from "../components/TicketVendorSupport";

// External ticket refs may hold multiple vendor IDs separated by comma
// or semicolon (e.g. "VND-1234, VND-5678" or "VND-1234;VND-5678").
// Each token gets its own phonetic-readback popover; original separators
// are preserved between tokens.
function ExternalRefList({ value }) {
  const parts = String(value).split(/([,;])/);
  return (
    <>
      {parts.map((p, i) => {
        if (p === "," || p === ";") return <span key={i}>{p} </span>;
        const trimmed = p.trim();
        if (!trimmed) return null;
        const shown = truncateRef(trimmed, 36);
        // URL refs (alert payloads) stay reachable: wrap the truncated
        // text in an anchor with the full URL. Non-URL refs keep their
        // phonetic-readback popover so vendors-on-phones can be dictated.
        if (isUrlLike(trimmed)) {
          return (
            <a
              key={i}
              href={trimmed}
              target="_blank"
              rel="noopener noreferrer"
              title={trimmed}
              className="text-brand hover:underline break-all"
            >
              {shown}
            </a>
          );
        }
        return (
          <PhoneticPopover key={i} value={trimmed}>
            <span title={trimmed.length > shown.length ? trimmed : undefined}>{shown}</span>
          </PhoneticPopover>
        );
      })}
    </>
  );
}

// Pick the "primary advance" target for the next-step button. Skips
// blocker statuses (Awaiting Input, On Hold) and the reopened tag.
// From a blocker/reopened state, resume to the in_progress-tagged
// status. Returns null when current is terminal or unknown.
function nextInternalStatus(current, list) {
  if (!current) return null;
  if (current.is_terminal) return null;
  const SIDE_TAGS = new Set([
    "reopened",
    "on_hold",
    "awaiting_input",
  ]);
  if (current.is_blocker || SIDE_TAGS.has(current.semantic_tag)) {
    return list.find((s) => s.semantic_tag === "in_progress") || null;
  }
  const sorted = [...list].sort((a, b) => a.sort_order - b.sort_order);
  const idx = sorted.findIndex((s) => s.id === current.id);
  if (idx < 0) return null;
  for (let i = idx + 1; i < sorted.length; i++) {
    const s = sorted[i];
    if (s.is_blocker) continue;
    if (SIDE_TAGS.has(s.semantic_tag)) continue;
    return s;
  }
  return null;
}

function FollowupControl({ ticketId, followupAt, onChange }) {
  const [days, setDays] = React.useState(3);
  const [busy, setBusy] = React.useState(false);

  async function schedule() {
    setBusy(true);
    try {
      await api.post(`/api/tickets/${ticketId}/followup`, { days });
      toast.success(`Follow-up set for ${days} day${days === 1 ? "" : "s"}`);
      onChange?.();
    } catch (e) {
      toast.error(e.message || "Failed");
    } finally {
      setBusy(false);
    }
  }
  async function cancel() {
    setBusy(true);
    try {
      await api.delete(`/api/tickets/${ticketId}/followup`);
      toast.success("Follow-up cancelled");
      onChange?.();
    } catch (e) {
      toast.error(e.message || "Failed");
    } finally {
      setBusy(false);
    }
  }

  if (followupAt) {
    return (
      <div className="flex items-center justify-between gap-2 text-xs bg-surface-2 border border-border rounded px-2 py-1.5">
        <span className="text-fg">
          Follow-up: <HybridTime dt={followupAt} />
        </span>
        <button
          onClick={cancel}
          disabled={busy}
          className="text-red-600 dark:text-red-400 hover:underline"
        >
          Cancel
        </button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <NumberInput
        min="1"
        max="90"
        value={days}
        onChange={(n) => setDays(Math.max(1, Math.floor(n) || 1))}
        className="w-16 border border-border-strong rounded-md px-2 py-1 text-sm"
      />
      <span className="text-xs text-fg-muted">day{days === 1 ? "" : "s"}</span>
      <button
        onClick={schedule}
        disabled={busy}
        className="btn-secondary btn btn-sm flex-1"
      >
        Schedule follow-up
      </button>
    </div>
  );
}

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileIcon(name, mime) {
  const ext = (name || "").split(".").pop().toLowerCase();
  if (["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp"].includes(ext))
    return "🖼️";
  if (["pdf"].includes(ext)) return "📄";
  if (["html", "htm"].includes(ext)) return "🌐";
  if (["txt", "log", "md", "csv"].includes(ext)) return "📝";
  if (["zip", "gz", "tar", "7z", "rar"].includes(ext)) return "🗜️";
  if (
    [
      "js",
      "ts",
      "jsx",
      "tsx",
      "json",
      "yml",
      "yaml",
      "py",
      "rb",
      "sh",
      "sql",
    ].includes(ext)
  )
    return "💾";
  if ((mime || "").startsWith("image/")) return "🖼️";
  return "📎";
}

function isImageAttachment(a) {
  if (!a) return false;
  const mime = (a.mimetype || "").toLowerCase();
  if (mime.startsWith("image/")) return true;
  const ext = (a.original_name || "").split(".").pop().toLowerCase();
  return ["jpg", "jpeg", "png", "gif", "webp", "bmp", "svg"].includes(ext);
}

function Lightbox({ attachment, onClose }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);
  if (!attachment) return null;
  return createPortal(
    <div
      className="fixed inset-0 z-[200] bg-black/85 flex items-center justify-center p-6 cursor-zoom-out"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={attachment.original_name || "Image preview"}
    >
      <img
        src={`/api/attachments/${attachment.id}/view`}
        alt={attachment.original_name || ""}
        className="max-h-full max-w-full object-contain shadow-2xl cursor-default"
        onClick={(e) => e.stopPropagation()}
      />
      <div className="absolute top-4 left-4 right-16 truncate text-xs text-white/80">
        {attachment.original_name}
      </div>
      <a
        href={`/api/attachments/${attachment.id}`}
        download={attachment.original_name}
        onClick={(e) => e.stopPropagation()}
        className="absolute bottom-4 right-4 text-xs px-3 py-1.5 rounded bg-white/10 text-white/90 hover:bg-white/20"
      >
        Download
      </a>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close preview"
        className="absolute top-3 right-4 text-white/80 hover:text-white text-3xl leading-none"
      >
        ×
      </button>
    </div>,
    document.body,
  );
}

// Dynamic "Post & …" menu. Pulls every status the ticket can legally
// transition to from its current status (per status_transitions),
// including admin-defined custom statuses (e.g. "Escalated"). Caller
// supplies a single onPostAndStatus(name); confirm-before-close UX is
// owned by the parent.
function CommentActionDropdown({ disabled, statuses, currentStatus, onPostAndStatus, verb = "Post" }) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState({ left: 0, top: 0, maxHeight: undefined, openUp: false });
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const items = (statuses || []).filter((s) => s.name !== currentStatus);
  // Terminal statuses (Closed / Resolved equivalents) render in fg
  // colour; "Reopened" / non-terminal renders accent so the admin can
  // visually distinguish destructive-ish actions from forward motion.
  function rowClass(s) {
    if (s.is_terminal) return "text-fg hover:bg-surface-2";
    if (s.semantic_tag === "reopened") return "text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 dark:bg-red-950/40";
    return "text-fg hover:bg-surface-2";
  }

  const PANEL_WIDTH = 208; // matches w-52
  const EDGE_PAD = 8;

  const recompute = React.useCallback(() => {
    const trig = triggerRef.current;
    if (!trig) return;
    const r = trig.getBoundingClientRect();
    const panelH = panelRef.current?.offsetHeight || 0;
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    let left = r.left;
    if (left + PANEL_WIDTH > vw - EDGE_PAD) left = vw - PANEL_WIDTH - EDGE_PAD;
    if (left < EDGE_PAD) left = EDGE_PAD;
    const spaceBelow = vh - r.bottom - EDGE_PAD;
    const spaceAbove = r.top - EDGE_PAD;
    // Composer sits near the page bottom — flip up when below is too
    // tight OR above has materially more room. Cap max-height to the
    // chosen side so unusually long status lists scroll internally
    // instead of forcing page scroll.
    const openUp = spaceBelow < Math.min(240, panelH || 240) && spaceAbove > spaceBelow;
    const maxHeight = openUp ? spaceAbove : spaceBelow;
    const top = openUp
      ? Math.max(EDGE_PAD, r.top - (panelRef.current?.offsetHeight || 0) - 4)
      : r.bottom + 4;
    setCoords({ left, top, maxHeight, openUp });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    recompute();
    const raf = requestAnimationFrame(recompute);
    const onScroll = () => recompute();
    const onResize = () => recompute();
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open, recompute]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e) => {
      if (triggerRef.current?.contains(e.target)) return;
      if (panelRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // After the hooks: returning before them changes the hook count when
  // the list empties and React unmounts the page.
  if (!items.length) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        className="btn-secondary btn btn-sm disabled:opacity-50 flex items-center gap-1"
      >
        {verb} &amp; …
        <svg
          className="w-3 h-3"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M19 9l-7 7-7-7"
          />
        </svg>
      </button>
      {open && createPortal(
        <div
          ref={panelRef}
          style={{
            position: "fixed",
            left: coords.left,
            top: coords.top,
            width: PANEL_WIDTH,
            maxHeight: coords.maxHeight ? `${coords.maxHeight}px` : undefined,
          }}
          className="z-[9999] bg-surface rounded-md shadow-lg border border-border py-1 overflow-auto"
          onClick={(e) => e.stopPropagation()}
        >
          {items.map((s) => (
            <button
              key={s.id ?? s.name}
              type="button"
              onClick={() => {
                setOpen(false);
                onPostAndStatus(s.name);
              }}
              className={`w-full text-left px-4 py-2 text-sm ${rowClass(s)}`}
            >
              {verb} &amp; {s.name}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
}

function Field({ label, children }) {
  return (
    <div>
      <dt className="text-xs font-semibold uppercase tracking-wide text-fg-dim mb-1">
        {label}
      </dt>
      <dd>{children}</dd>
    </div>
  );
}

// Ticket site. Staff pick from every active location; the submitter's
// company location is filled in on create. Per-location business hours
// key off this for escalation delays.
function LocationField({ ticket, canEdit, saving, onSave }) {
  const [editing, setEditing] = useState(false);
  const [locations, setLocations] = useState(null);
  const [value, setValue] = useState("");

  async function startEdit() {
    setValue(ticket.location_id ? String(ticket.location_id) : "");
    setEditing(true);
    if (!locations) {
      try {
        setLocations(await api.get("/api/companies/locations"));
      } catch (err) {
        toast.error(err.message);
        setLocations([]);
      }
    }
  }

  if (editing) {
    return (
      <div className="flex gap-2">
        <select
          value={value}
          onChange={(e) => setValue(e.target.value)}
          disabled={!locations}
          className="border border-border-strong rounded-md px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-brand/40 flex-1 min-w-0"
        >
          <option value="">— none —</option>
          {(locations || []).map((l) => (
            <option key={l.id} value={l.id}>
              {l.company_name ? `${l.company_name} · ` : ""}{l.name}
            </option>
          ))}
        </select>
        <button
          onClick={async () => {
            await onSave({ location_id: value ? Number(value) : null });
            setEditing(false);
          }}
          disabled={saving || !locations}
          className="btn-primary btn btn-sm"
        >
          Save
        </button>
        <button onClick={() => setEditing(false)} className="btn-secondary btn btn-sm">
          ×
        </button>
      </div>
    );
  }
  return (
    <div className="flex items-center justify-between">
      <span className="text-sm text-fg">
        {ticket.location_name || <span className="text-fg-dim">—</span>}
      </span>
      {canEdit && (
        <button onClick={startEdit} className="text-xs text-brand hover:underline">
          Edit
        </button>
      )}
    </div>
  );
}

// Optional hand-set due date (date + time, local). With the SLA rule
// "drop the resolve SLA when a ticket has a due date" on, it replaces
// the resolve SLA; the server re-applies that on save.
function pad2(n) { return String(n).padStart(2, "0"); }
function localParts(iso) {
  const d = new Date(iso);
  return { date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`, time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}` };
}

function DueDateField({ ticket, canEdit, saving, onSave }) {
  const [editing, setEditing] = useState(false);
  const [date, setDate] = useState("");
  const [time, setTime] = useState("17:00");

  function startEdit() {
    const p = ticket.due_at ? localParts(ticket.due_at) : { date: "", time: "17:00" };
    setDate(p.date);
    setTime(p.time);
    setEditing(true);
  }

  if (editing) {
    return (
      <div className="flex flex-wrap gap-2">
        <input type="date" aria-label="Due date" value={date} onChange={(e) => setDate(e.target.value)}
          className="border border-border-strong rounded-md px-2 py-1 text-sm min-w-0 flex-1" />
        <input type="time" aria-label="Due time" value={time} disabled={!date} onChange={(e) => setTime(e.target.value)}
          className="border border-border-strong rounded-md px-2 py-1 text-sm w-24 disabled:opacity-50" />
        <button
          onClick={async () => {
            await onSave({ due_at: date ? new Date(`${date}T${time || "17:00"}`).toISOString() : null });
            setEditing(false);
          }}
          disabled={saving}
          className="btn-primary btn btn-sm"
        >
          Save
        </button>
        <button onClick={() => setEditing(false)} className="btn-secondary btn btn-sm">×</button>
      </div>
    );
  }
  const overdue = ticket.due_at && !ticket.resolved_at && new Date(ticket.due_at) < new Date();
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-sm text-fg">
        {ticket.due_at ? (
          <>
            <HybridTime value={ticket.due_at} />
            {overdue && <span className="ml-2 rounded px-1.5 py-0.5 text-[11px] font-medium bg-red-500/15 text-red-700 dark:text-red-300">overdue</span>}
          </>
        ) : <span className="text-fg-dim">—</span>}
      </span>
      {canEdit && (
        <span className="flex gap-2">
          {ticket.due_at && (
            <button onClick={() => onSave({ due_at: null })} disabled={saving} className="text-xs text-fg-muted hover:text-fg hover:underline">Clear</button>
          )}
          <button onClick={startEdit} className="text-xs text-brand hover:underline">{ticket.due_at ? "Edit" : "Set"}</button>
        </span>
      )}
    </div>
  );
}

// Planned start (project-management projects). Date only: the timeline
// works in days.
function StartDateField({ ticket, canEdit, saving, onSave }) {
  const [editing, setEditing] = useState(false);
  const [date, setDate] = useState("");
  const dueDate = ticket.due_at ? localParts(ticket.due_at).date : undefined;
  if (editing) {
    return (
      <div className="flex flex-wrap gap-2">
        <input type="date" aria-label="Start date" value={date} max={dueDate} onChange={(e) => setDate(e.target.value)}
          className="border border-border-strong rounded-md px-2 py-1 text-sm min-w-0 flex-1" />
        <button
          onClick={async () => {
            await onSave({ start_at: date ? new Date(`${date}T09:00`).toISOString() : null });
            setEditing(false);
          }}
          disabled={saving}
          className="btn-primary btn btn-sm"
        >
          Save
        </button>
        <button onClick={() => setEditing(false)} className="btn-secondary btn btn-sm">×</button>
      </div>
    );
  }
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-sm text-fg">
        {ticket.start_at
          ? new Date(ticket.start_at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })
          : <span className="text-fg-dim">—</span>}
      </span>
      {canEdit && (
        <span className="flex gap-2">
          {ticket.start_at && (
            <button onClick={() => onSave({ start_at: null })} disabled={saving} className="text-xs text-fg-muted hover:text-fg hover:underline">Clear</button>
          )}
          <button
            onClick={() => { setDate(ticket.start_at ? localParts(ticket.start_at).date : ""); setEditing(true); }}
            className="text-xs text-brand hover:underline"
          >
            {ticket.start_at ? "Edit" : "Set"}
          </button>
        </span>
      )}
    </div>
  );
}

// Blocking / trailing tickets. "Blocked by": this ticket's work can't
// start until those are complete. "Waiting on this": tickets that can't
// start until this one is complete. Project Admins / Managers edit the
// chain; everyone else sees it.
function DependencyRow({ d, canEdit, onRemove }) {
  return (
    <li className="flex items-center gap-2 text-sm">
      <span
        className={`h-2 w-2 shrink-0 rounded-full ${d.complete ? "bg-green-500" : "bg-amber-500"}`}
        title={d.complete ? "Complete" : "Not complete"}
      />
      {d.hidden ? (
        <span className="font-mono text-xs text-fg-muted">{d.ref}</span>
      ) : (
        <Link to={`/tickets/${d.id}`} className="font-mono text-xs text-brand hover:underline">{d.ref}</Link>
      )}
      <span className="min-w-0 flex-1 truncate text-fg" title={d.title || ""}>
        {d.hidden ? <span className="text-fg-dim">Not visible to you</span> : d.title}
      </span>
      <span className="shrink-0 text-[11px] text-fg-muted">{d.status}</span>
      {canEdit && (
        <button
          onClick={() => onRemove(d)}
          className="shrink-0 text-fg-dim hover:text-red-600"
          title="Remove link"
          aria-label={`Remove link to ${d.ref}`}
        >
          ×
        </button>
      )}
    </li>
  );
}

function DependenciesCard({ ticketId, projectId, onChange }) {
  const [data, setData] = useState(null);
  const [adding, setAdding] = useState(null); // 'blocked_by' | 'blocking' | null
  const [busy, setBusy] = useState(false);
  const [align, setAlign] = useState(null); // date line-up offer after linking

  const load = useCallback(async () => {
    try {
      setData(await api.get(`/api/tickets/${ticketId}/dependencies`));
    } catch {
      setData({ blocked_by: [], blocking: [], can_edit: false });
    }
  }, [ticketId]);
  useEffect(() => { load(); }, [load]);

  if (!data) return null;
  const openBlockers = data.blocked_by.filter((d) => !d.complete);

  async function add(target) {
    setBusy(true);
    try {
      const r = await api.post(`/api/tickets/${ticketId}/dependencies`, { [adding]: target.id ?? target.ref });
      setAdding(null);
      setAlign(r?.alignment || null);
      await load();
      onChange?.();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  }
  async function lineUp(move) {
    setBusy(true);
    try {
      const r = await api.post(`/api/tickets/${ticketId}/dependencies/${align.dependency_id}/align`, { move });
      const refs = (r.moved || []).map((m) => m.ref);
      toast.success(`Dates moved: ${refs.join(", ")}`);
      setAlign(null);
      await load();
      onChange?.();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusy(false);
    }
  }
  const day = (d) => (d ? new Date(d).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) : "—");
  async function remove(d) {
    try {
      await api.delete(`/api/tickets/${ticketId}/dependencies/${d.dependency_id}`);
      await load();
      onChange?.();
    } catch (err) {
      toast.error(err.message);
    }
  }

  const section = (key, title, hint, list) => (
    <div>
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-fg-dim" title={hint}>{title}</h3>
        {data.can_edit && adding !== key && (
          <button onClick={() => { setAdding(key); setAlign(null); }} className="text-xs text-brand hover:underline">Add</button>
        )}
      </div>
      {list.length > 0 ? (
        <ul className="mt-1.5 space-y-1.5">
          {list.map((d) => <DependencyRow key={d.dependency_id} d={d} canEdit={data.can_edit} onRemove={remove} />)}
        </ul>
      ) : adding !== key && (
        <p className="mt-1 text-xs text-fg-dim">None</p>
      )}
      {adding === key && (
        <TicketLinkPicker
          ticketId={ticketId}
          label={`${title}: find a ticket`}
          busy={busy}
          onPick={add}
          onCancel={() => setAdding(null)}
        />
      )}
    </div>
  );

  return (
    <div className="bg-surface rounded-lg border border-border shadow-sm p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-fg">Dependencies</h2>
        {projectId && (
          <Link to={`/projects/${projectId}/plan`} className="text-xs text-brand hover:underline">Project plan</Link>
        )}
      </div>
      {openBlockers.length > 0 && (
        <p className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          Work can&apos;t start until {openBlockers.map((d) => d.ref).join(", ")} {openBlockers.length === 1 ? "is" : "are"} complete.
        </p>
      )}
      {data.blocking.some((d) => !d.complete) && (
        <p className="rounded-md bg-brand/10 px-3 py-2 text-xs text-fg">
          {data.blocking.filter((d) => !d.complete).length} ticket{data.blocking.filter((d) => !d.complete).length === 1 ? " is" : "s are"} waiting on this one.
        </p>
      )}
      {align && (
        <div className="rounded-md border border-brand/40 bg-brand/5 p-3 text-xs space-y-2" role="region" aria-label="Line up the dates">
          <p className="font-medium text-fg">Line up the dates?</p>
          {align.follower && (
            <button
              onClick={() => lineUp("follower")}
              disabled={busy}
              className="block w-full rounded-md border border-border bg-surface px-2.5 py-2 text-left hover:border-brand"
            >
              <span className="font-mono">{align.follower.ref}</span> starts {day(align.follower.start_at)} and is due {day(align.follower.due_at)}
              <span className="block text-fg-muted">Starts once the ticket it waits on is due, keeping its time needed.</span>
            </button>
          )}
          {align.leader && (
            <button
              onClick={() => lineUp("leader")}
              disabled={busy}
              className="block w-full rounded-md border border-border bg-surface px-2.5 py-2 text-left hover:border-brand"
            >
              <span className="font-mono">{align.leader.ref}</span> is due {day(align.leader.due_at)}
              {align.leader.start_at && <> and starts {day(align.leader.start_at)}</>}
              <span className="block text-fg-muted">Finishes before the ticket waiting on it starts.</span>
            </button>
          )}
          <button onClick={() => setAlign(null)} className="text-fg-muted hover:underline">Keep the dates as they are</button>
        </div>
      )}
      {section("blocked_by", "Blocked by", "This ticket can't start until these are complete", data.blocked_by)}
      {section("blocking", "Waiting on this", "These can't start until this ticket is complete", data.blocking)}
    </div>
  );
}

// Time needed (project-management projects): business-time amount + unit.
function EstimateField({ ticket, canEdit, saving, onSave, defaultUnit }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [unit, setUnit] = useState(defaultUnit || "days");
  if (editing) {
    return (
      <div className="space-y-2">
        <EstimateInput
          idPrefix={`est-${ticket.id}`}
          value={value}
          unit={unit}
          onChange={(v) => { setValue(v.value); setUnit(v.unit); }}
        />
        <div className="flex gap-2">
          <button
            onClick={async () => {
              await onSave(Number(value) > 0
                ? { estimate_value: Number(value), estimate_unit: unit }
                : { estimate_value: null });
              setEditing(false);
            }}
            disabled={saving}
            className="btn-primary btn btn-sm"
          >
            Save
          </button>
          <button onClick={() => setEditing(false)} className="btn-secondary btn btn-sm">×</button>
        </div>
        <p className="text-[11px] text-fg-dim">Saving moves the due date to match, counted from the start.</p>
      </div>
    );
  }
  const label = formatEstimate(ticket.estimate_value, ticket.estimate_unit);
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-sm text-fg">{label || <span className="text-fg-dim">—</span>}</span>
      {canEdit && (
        <button
          onClick={() => {
            setValue(ticket.estimate_value != null ? String(Number(ticket.estimate_value)) : "");
            setUnit(ticket.estimate_unit || defaultUnit || "days");
            setEditing(true);
          }}
          className="text-xs text-brand hover:underline"
        >
          {label ? "Edit" : "Set"}
        </button>
      )}
    </div>
  );
}

// Priority & Scheduling (project-management projects): impact / urgency /
// priority sliders, then the start date, due date and time needed.
// Workstream of a ticket in a project that numbers work by workstream.
// Changing it renumbers the ticket from the new workstream's series.
function WorkstreamField({ ticket, project, canChange, saving, onSave, onWorkstreamAdded }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(null);
  const list = project?.workstreams || [];
  const label = ticket.workstream_code ? `${ticket.workstream_code} · ${ticket.workstream_title}` : null;
  if (editing) {
    const target = list.find((w) => w.id === draft);
    return (
      <div className="space-y-2">
        <WorkstreamPicker
          idPrefix={`ws-${ticket.id}`}
          projectId={ticket.project_id}
          workstreams={list}
          value={draft}
          onChange={setDraft}
          onCreated={onWorkstreamAdded}
          canCreate
        />
        <div className="flex gap-2">
          <button
            type="button"
            disabled={saving || !target || target.id === ticket.workstream_id}
            onClick={async () => {
              if (!window.confirm(`Move ${ticket.internal_ref} to workstream ${target.code}? It will be renumbered ${target.next_ref}.`)) return;
              await onSave({ workstream_id: target.id });
              setEditing(false);
            }}
            className="btn-primary btn btn-sm disabled:opacity-50"
          >
            Move and renumber
          </button>
          <button type="button" onClick={() => setEditing(false)} className="btn-secondary btn btn-sm">Cancel</button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-sm text-fg">{label || <span className="text-fg-dim">None (numbered before workstreams)</span>}</span>
      {canChange && (
        <button type="button" onClick={() => { setDraft(ticket.workstream_id || null); setEditing(true); }} className="text-xs text-brand hover:underline">
          {label ? "Change" : "Set"}
        </button>
      )}
    </div>
  );
}

function PriorityScheduleCard({ ticket, canEdit, canPrioritize, saving, onSave, defaultUnit, project, onWorkstreamAdded }) {
  const canOverride = canPrioritize;
  const fromTicket = () => ({
    impact_level: ticket.impact_level ?? legacyToLevel(ticket.impact),
    urgency_level: ticket.urgency_level ?? legacyToLevel(ticket.urgency),
    priority_override: ticket.priority_override ?? null,
  });
  const [draft, setDraft] = useState(fromTicket);
  useEffect(() => {
    setDraft(fromTicket());
  }, [ticket.impact_level, ticket.urgency_level, ticket.impact, ticket.urgency, ticket.priority_override]); // eslint-disable-line react-hooks/exhaustive-deps
  const base = fromTicket();
  const dirty = draft.impact_level !== base.impact_level
    || draft.urgency_level !== base.urgency_level
    || (draft.priority_override ?? null) !== (base.priority_override ?? null);

  return (
    <div className="bg-surface rounded-lg border border-border shadow-sm p-4 space-y-4">
      <h2 className="text-sm font-semibold text-fg">Priority &amp; Scheduling</h2>
      <PrioritySliders
        idPrefix={`prio-${ticket.id}`}
        impact={draft.impact_level}
        urgency={draft.urgency_level}
        override={draft.priority_override}
        canOverride={canOverride}
        disabled={!canPrioritize}
        onChange={(v) => setDraft((d) => ({ ...d, ...v }))}
      />
      {!canPrioritize && (
        <p className="text-[11px] text-fg-dim">Priority is set by the project&apos;s Admins and Managers.</p>
      )}
      {dirty && (
        <div className="flex justify-end gap-2">
          <button onClick={() => setDraft(base)} className="btn-secondary btn btn-sm">Reset</button>
          <button
            onClick={() => onSave({
              impact_level: draft.impact_level,
              urgency_level: draft.urgency_level,
              ...(canOverride ? { priority_override: draft.priority_override } : {}),
            })}
            disabled={saving}
            className="btn-primary btn btn-sm"
          >
            Save priority
          </button>
        </div>
      )}
      <dl className="space-y-3 border-t border-border pt-3">
        {ticket.project_workstreams_enabled && (
          <Field label="Workstream">
            <WorkstreamField
              ticket={ticket}
              project={project}
              canChange={canPrioritize && !!project}
              saving={saving}
              onSave={onSave}
              onWorkstreamAdded={onWorkstreamAdded}
            />
          </Field>
        )}
        <Field label="Start date">
          <StartDateField ticket={ticket} canEdit={canEdit} saving={saving} onSave={onSave} />
        </Field>
        <Field label="Due date">
          <DueDateField ticket={ticket} canEdit={canEdit} saving={saving} onSave={onSave} />
        </Field>
        <Field label="Time needed">
          <EstimateField ticket={ticket} canEdit={canEdit} saving={saving} onSave={onSave} defaultUnit={defaultUnit} />
        </Field>
      </dl>
      <p className="text-[11px] text-fg-dim">
        Moving the start keeps the time needed, so the due date moves with it. Tickets waiting on this one are
        pushed back if they would start before it&apos;s due.
      </p>
    </div>
  );
}

// Where the ticket came from. Set automatically for email, alerts and
// schedules; agents can correct it.
function SourceField({ ticket, canEdit, saving, onSave }) {
  const [sources, setSources] = useState(null);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    api.get("/api/tickets/sources").then(setSources).catch(() => setSources([]));
  }, []);
  const label = (sources || []).find((x) => x.key === ticket.source)?.label || ticket.source || "—";
  if (editing) {
    return (
      <select
        autoFocus
        value={ticket.source || "web"}
        disabled={saving}
        onBlur={() => setEditing(false)}
        onChange={async (e) => { await onSave({ source: e.target.value }); setEditing(false); }}
        className="w-full border border-border-strong rounded-md px-2 py-1 text-sm bg-surface"
      >
        {(sources || []).map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
      </select>
    );
  }
  return (
    <div className="flex items-center justify-between">
      <span className="text-sm text-fg">
        {label}
        {ticket.legacy_ref && (
          <span className="text-fg-muted" title="This ticket's ID in the system it was imported from">
            {" "}· was <span className="font-mono">{ticket.legacy_ref}</span>
          </span>
        )}
      </span>
      {canEdit && sources && (
        <button onClick={() => setEditing(true)} className="text-xs text-brand hover:underline">Edit</button>
      )}
    </div>
  );
}

export default function TicketDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const [highlightedComment, setHighlightedComment] = useState(
    // In-app nav passes highlightComment via router state; an emailed deep
    // link (mention notification) can't carry state, so fall back to the
    // ?comment= query param. Both feed the same scroll/flash effect below.
    location.state?.highlightComment ??
      new URLSearchParams(location.search).get("comment") ??
      null
  );
  const statusCfgAll = useStatuses();
  // "isAdmin" here = elevated ticket handler. Tech is in this group
  // (internal IT staff). Variable name kept for blast-radius reasons.
  const isAdmin = ["Admin", "Manager", "Tech"].includes(user?.role);
  const isSubmitter = user?.role === "Submitter";
  const canEdit = isAdmin || isSubmitter;

  const [ticket, setTicket] = useState(null);
  // Project settings from the ticket GET (saves return the ticket without
  // them): statuses the project turned off, and whether you manage it.
  const [projectCfg, setProjectCfg] = useState(null);
  // Status lists for pickers: the project's turned-off statuses drop out,
  // except the one the ticket is in now.
  const statusCfg = useMemo(() => {
    const off = projectCfg?.disabled;
    if (!off) return statusCfgAll;
    const keep = (kind, current) => (s) => !(off[kind] || []).includes(s.name) || s.name === current;
    return {
      ...statusCfgAll,
      internal: statusCfgAll.internal.filter(keep("internal", ticket?.internal_status)),
      external: statusCfgAll.external.filter(keep("external", ticket?.external_status)),
    };
  }, [statusCfgAll, projectCfg, ticket?.internal_status, ticket?.external_status]);
  const [comments, setComments] = useState([]);
  const [auditLog, setAuditLog] = useState([]);
  const [attachments, setAttachments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [commentBody, setCommentBody] = useState("");
  // Inline comment edit — only one open at a time. editCommentDraft holds
  // the in-progress text so the textarea stays controlled.
  const [editingCommentId, setEditingCommentId] = useState(null);
  const [editCommentDraft, setEditCommentDraft] = useState("");
  const [savingCommentEdit, setSavingCommentEdit] = useState(false);
  // Captured when the AI modal applies a rewrite to commentBody. Sent
  // up with the next comment POST + cleared. One-shot — discarded if
  // the user edits the body further before submitting.
  const [commentAiLogId, setCommentAiLogId] = useState(null);
  // Trove KB knowledge brief (scope a response before rewriting it).
  const [troveKbStatus, setTroveKbStatus] = useState(null);
  const [briefOpen, setBriefOpen] = useState(false);
  const [kbLinkOpen, setKbLinkOpen] = useState(false);
  const [targetLinksOpen, setTargetLinksOpen] = useState(false);
  const commentInsertRef = useRef(null);
  useEffect(() => {
    api.get("/api/trove-kb/status").then(setTroveKbStatus).catch(() => setTroveKbStatus({ enabled: false }));
  }, []);
  const [commentFiles, setCommentFiles] = useState([]);
  const [submittingComment, setSubmittingComment] = useState(false);
  const [shareWithVendor, setShareWithVendor] = useState(false);
  const [sendAsModal, setSendAsModal] = useState(null); // { action: 'comment'|'notify', andStatus, mode: 'has-submitter'|'no-submitter' }
  const [projectMembers, setProjectMembers] = useState([]);
  const [restrictFollowers, setRestrictFollowers] = useState(true);
  const [sendAsPick, setSendAsPick] = useState("");
  const [submitAsPick, setSubmitAsPick] = useState("");
  const [showMuted, setShowMuted] = useState(false);
  const [activeTab, setActiveTab] = useState("comments");
  const [vendorContacts, setVendorContacts] = useState([]);
  const [allContacts, setAllContacts] = useState([]);
  const [addContactId, setAddContactId] = useState("");
  const [confirm, setConfirm] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [followers, setFollowers] = useState([]);
  const [followLoading, setFollowLoading] = useState(false);
  // DOM node in the header's right column that hosts the time tracker bar
  // on desktop (a callback ref so TimeTracker re-renders once it exists).
  const [timerSlot, setTimerSlot] = useState(null);
  const [allUsers, setAllUsers] = useState([]);
  const [editingSubmitter, setEditingSubmitter] = useState(false);
  const [submitterDraft, setSubmitterDraft] = useState("");
  const [editingAssignee, setEditingAssignee] = useState(false);
  const [assigneeDraft, setAssigneeDraft] = useState("");
  const [eligibleAssignees, setEligibleAssignees] = useState([]);
  const [showFollowerMgr, setShowFollowerMgr] = useState(false);
  const [addFollowerId, setAddFollowerId] = useState("");
  const [showMobileActions, setShowMobileActions] = useState(false);
  const [labelModal, setLabelModal] = useState(null);
  // labelModal shape: { loading, resolved: {requestor, location, ticket_ref, graph_available},
  //                     consumables: [{id, part_no, title, on_hand}], consumableId, requestor, location, printing }

  // Internal notes are open to handlers — global Admin/Manager/Tech OR
  // project members with a handler role_override / is_agent. Server
  // gate is authoritative; canHandleNotes is set when the notes GET
  // returns 2xx so the tab and composer only render for users the
  // server lets through.
  const [notes, setNotes] = useState([]);
  const [canHandleNotes, setCanHandleNotes] = useState(false);
  const [lightboxAttachment, setLightboxAttachment] = useState(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [editingNoteId, setEditingNoteId] = useState(null);
  const [editNoteDraft, setEditNoteDraft] = useState("");
  const [savingNoteEdit, setSavingNoteEdit] = useState(false);
  const [savingNote, setSavingNote] = useState(false);
  const [commentFilter, setCommentFilter] = useState("all"); // all | vendor | internal

  // Auto-surface a high-confidence KB suggestion on ticket open. The
  // Resolution tab also lists suggestions but only after the user clicks
  // in — banner gets eyeballs without an extra click. Dismissal is
  // session-scoped per ticket so it doesn't re-pop on every refresh.
  const KB_HINT_THRESHOLD = 0.45;
  const [topKbHit, setTopKbHit] = useState(null);
  const [kbHintDismissed, setKbHintDismissed] = useState(false);

  useEffect(() => {
    if (!isAdmin) return;
    api.get("/api/users").then(setAllUsers).catch(() => setAllUsers([]));
  }, [isAdmin]);

  useEffect(() => {
    if (!ticket?.id) return;
    // Don't bother if the ticket already has linked KB articles or a
    // resolution summary — operator either already knows or already
    // handled it.
    if (ticket.resolution_summary) return;
    const dismissKey = `kb_hint_dismissed_${ticket.id}`;
    if (sessionStorage.getItem(dismissKey)) { setKbHintDismissed(true); return; }
    let cancelled = false;
    (async () => {
      try {
        const [s, links] = await Promise.all([
          api.get(`/api/kb/tickets/${ticket.id}/suggestions?limit=1`),
          api.get(`/api/kb/tickets/${ticket.id}/links`).catch(() => []),
        ]);
        if (cancelled) return;
        if (links && links.length > 0) return;
        const top = Array.isArray(s) && s[0];
        if (top && Number(top.sim) >= KB_HINT_THRESHOLD) setTopKbHit(top);
      } catch { /* silent — banner is a nice-to-have */ }
    })();
    return () => { cancelled = true; };
  }, [ticket?.id, ticket?.resolution_summary]);

  function dismissKbHint() {
    if (ticket?.id) sessionStorage.setItem(`kb_hint_dismissed_${ticket.id}`, '1');
    setKbHintDismissed(true);
  }
  async function linkSuggestedKb() {
    if (!topKbHit) return;
    try {
      await api.post(`/api/kb/tickets/${ticket.id}/links`, {
        article_id: topKbHit.article_id,
        kind: 'suggested_accepted',
      });
      toast.success('Article linked to ticket');
      setTopKbHit(null);
    } catch (e) { toast.error(e.message); }
  }

  // Eligible assignees on this project — Admin/Manager/Tech globally
  // OR is_agent project members. Server union endpoint, scoped to the
  // current project so the picker matches the assignment-policy pool.
  useEffect(() => {
    if (!canEdit || !ticket?.project_id) return;
    api
      .get(`/api/agents/eligible?project_id=${ticket.project_id}`)
      .then((rows) => setEligibleAssignees(rows || []))
      .catch(() => setEligibleAssignees([]));
  }, [canEdit, ticket?.project_id]);

  async function saveAssignee(nextId) {
    try {
      const updated = await api.patch(`/api/tickets/${id}`, {
        assigned_to: nextId == null ? null : Number(nextId),
      });
      setTicket(updated);
      setEditingAssignee(false);
      toast.success(nextId ? "Assigned" : "Unassigned");
    } catch (err) {
      toast.error(err.message || "Failed");
    }
  }

  const [project, setProject] = useState(null);
  const [depsVersion, setDepsVersion] = useState(0);
  useEffect(() => {
    if (!isAdmin || !ticket?.project_id) return;
    api.get(`/api/projects/${ticket.project_id}`)
      .then((p) => {
        setProject(p);
        setProjectMembers(p?.members || []);
        // Effective flag is computed server-side and combines per-project
        // override with the org default. Falls back to "restricted" if the
        // field is absent on older API responses.
        setRestrictFollowers(p?.effective_restrict_followers !== false);
      })
      .catch(() => setProjectMembers([]));
  }, [isAdmin, ticket?.project_id]);

  // Inline edit state
  const [editing, setEditing] = useState({});
  const [editValues, setEditValues] = useState({});
  const [saving, setSaving] = useState(false);
  const [blockingSearch, setBlockingSearch] = useState("");
  const [blockingResults, setBlockingResults] = useState([]);

  const loadTicket = useCallback(() => {
    return Promise.all([
      api.get(`/api/tickets/${id}`),
      api.get(`/api/tickets/${id}/comments`),
    ]).then(([t, c]) => {
      setTicket(t);
      setProjectCfg({ disabled: t.project_disabled_statuses || null, canManage: !!t.can_manage_project });
      setComments(c);
      // Push into the TicketList "Recently opened" rail. Done here so
      // direct deep-links + ticket-detail nav populate history, not
      // just clicks from the list page.
      pushRecentTicket({ id: t.id, ref: t.internal_ref, title: t.title });
    });
  }, [id]);

  useEffect(() => {
    Promise.all([
      loadTicket(),
      api.get(`/api/tickets/${id}/audit`).catch(() => []),
      api.get(`/api/tickets/${id}/attachments`).catch(() => []),
      api.get(`/api/tickets/${id}/followers`).catch(() => []),
      api.get(`/api/tickets/${id}/contacts`).catch(() => []),
      // Notes route is gated server-side. Attempt unconditionally — a
      // 403 just means the user isn't a handler on this project; we
      // hide the tab in that case. { granted, notes } shape lets the
      // .then() distinguish "no access" from "access but empty".
      api.get(`/api/tickets/${id}/notes`)
        .then((n) => ({ granted: true, notes: Array.isArray(n) ? n : [] }))
        .catch(() => ({ granted: false, notes: [] })),
    ])
      .then(([, audit, atts, fols, vcs, nts]) => {
        setAuditLog(audit);
        setAttachments(atts);
        setFollowers(fols);
        setVendorContacts(vcs);
        setNotes(nts.notes);
        setCanHandleNotes(nts.granted);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, [id, loadTicket]);

  // Vendor support channels for this ticket (agents only). Reloaded when
  // the priority changes, since that changes which ones are recommended,
  // and with the notes (the server may have added a vendor note).
  const [vendorSupport, setVendorSupport] = useState(null);
  const ticketPriority = ticket?.effective_priority;
  useEffect(() => {
    if (!isAdmin || !id) return;
    let alive = true;
    api.get(`/api/tickets/${id}/vendor-support`)
      .then((r) => { if (alive) setVendorSupport(r); })
      .catch(() => { if (alive) setVendorSupport({ priority: null, vendors: [] }); });
    if (ticketPriority != null) {
      api.get(`/api/tickets/${id}/notes`).then((n) => { if (alive && Array.isArray(n)) setNotes(n); }).catch(() => {});
    }
    return () => { alive = false; };
  }, [id, isAdmin, ticketPriority]);

  // A work log lands as a private note or a public comment (plus an
  // audit row), so refresh all three.
  function reloadAfterTimeLog() {
    loadTicket().catch(() => {});
    api.get(`/api/tickets/${id}/notes`).then((n) => setNotes(Array.isArray(n) ? n : [])).catch(() => {});
    api.get(`/api/tickets/${id}/audit`).then(setAuditLog).catch(() => {});
  }

  async function addNote() {
    const body = noteDraft.trim();
    if (!body) return;
    setSavingNote(true);
    try {
      const n = await api.post(`/api/tickets/${id}/notes`, { body });
      setNotes((prev) => [...prev, n]);
      setNoteDraft("");
    } catch (e) {
      toast.error(e.message);
    } finally {
      setSavingNote(false);
    }
  }

  async function deleteNote(noteId) {
    try {
      await api.delete(`/api/tickets/${id}/notes/${noteId}`);
      setNotes((prev) => prev.filter((n) => n.id !== noteId));
    } catch (e) { toast.error(e.message); }
  }

  function startEditNote(n) {
    setEditingNoteId(n.id);
    setEditNoteDraft(n.body || "");
  }

  function cancelEditNote() {
    setEditingNoteId(null);
    setEditNoteDraft("");
  }

  async function saveNoteEdit(noteId) {
    const body = editNoteDraft.trim();
    if (!body) { toast.error("Note body cannot be empty"); return; }
    setSavingNoteEdit(true);
    try {
      const r = await api.patch(`/api/tickets/${id}/notes/${noteId}`, { body });
      setNotes(prev => prev.map(n => n.id === noteId ? { ...n, body, edited_at: r.edited_at } : n));
      setEditingNoteId(null);
      setEditNoteDraft("");
      toast.success("Note updated");
    } catch (e) {
      toast.error(e.message);
    } finally {
      setSavingNoteEdit(false);
    }
  }

  // Mode-switch helpers — let an agent flip a draft from one composer
  // to the other without copy/paste. Comment->Note posts immediately
  // (notes have no extra knobs). Note->Comment transfers text into the
  // comment composer and jumps to that tab so the agent can still
  // choose vendor-share / canned response / etc. before posting.
  async function commentDraftToNote() {
    const body = commentBody.trim();
    if (!body) return;
    if (commentFiles.length > 0) {
      toast.error("Remove attached files before saving as a note (notes don't support attachments).");
      return;
    }
    setSavingNote(true);
    try {
      const n = await api.post(`/api/tickets/${id}/notes`, { body });
      setNotes((prev) => [...prev, n]);
      setCommentBody("");
      setCommentAiLogId(null);
      setActiveTab("notes");
      toast.success("Saved as internal note");
    } catch (e) {
      toast.error(e.message);
    } finally {
      setSavingNote(false);
    }
  }

  function noteDraftToComment() {
    const body = noteDraft.trim();
    if (!body) return;
    setCommentBody((cur) => cur && cur.trim() ? `${cur}\n\n${body}` : body);
    setNoteDraft("");
    setActiveTab("comments");
  }

  // Scroll to and flash a highlighted comment (e.g. from a mention notification).
  useEffect(() => {
    if (!highlightedComment || comments.length === 0) return;
    const el = document.getElementById(`comment-${highlightedComment}`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.add("ring-2", "ring-brand", "!bg-brand/15");
    const t = setTimeout(() => {
      el.classList.remove("ring-2", "ring-brand", "!bg-brand/15");
      setHighlightedComment(null);
    }, 2500);
    return () => clearTimeout(t);
  }, [highlightedComment, comments]);

  // Lazy-load every active contact for the project (only when admin/manager
  // is on the page) so the "Add contact to ticket" picker has options.
  // Global Escape handler — close whichever overlay is on top. A native
  // <select> dropdown inside the followers popover consumes Esc itself
  // (browser-native), so the user gets the natural "1-2 punch": first
  // Esc collapses the user-picker dropdown, second Esc lands here and
  // closes the popover. Same hook covers the mobile actions sheet and
  // the confirm dialog so every transient overlay obeys Esc.
  useEffect(() => {
    function onKey(e) {
      if (e.key !== "Escape") return;
      if (showFollowerMgr) { setShowFollowerMgr(false); return; }
      if (showMobileActions) { setShowMobileActions(false); return; }
      if (confirm) { setConfirm(null); return; }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showFollowerMgr, showMobileActions, confirm]);

  useEffect(() => {
    if (!isAdmin || !ticket?.project_id) return;
    let cancelled = false;
    (async () => {
      try {
        const companies = await api.get(`/api/companies?project_id=${ticket.project_id}`);
        const all = [];
        for (const co of companies) {
          const cs = await api.get(`/api/companies/${co.id}/contacts`);
          for (const c of cs) all.push({ ...c, company_name: co.name });
        }
        if (!cancelled) setAllContacts(all);
      } catch { /* silent — feature degrades to "no picker" */ }
    })();
    return () => { cancelled = true; };
  }, [isAdmin, ticket?.project_id]);

  async function reloadContactsList() {
    try { setVendorContacts(await api.get(`/api/tickets/${id}/contacts`)); } catch {}
  }
  async function attachContact() {
    if (!addContactId) return;
    try {
      await api.post(`/api/tickets/${id}/contacts`, { contact_id: Number(addContactId) });
      setAddContactId("");
      await reloadContactsList();
    } catch (e) { toast.error(e.message); }
  }
  async function detachContact(cid) {
    try {
      await api.delete(`/api/tickets/${id}/contacts/${cid}`);
      await reloadContactsList();
    } catch (e) { toast.error(e.message); }
  }
  async function toggleAutoMute() {
    try {
      const updated = await api.patch(`/api/tickets/${id}`, {
        auto_mute_vendor_replies: !ticket.auto_mute_vendor_replies,
      });
      setTicket(updated);
    } catch (e) { toast.error(e.message); }
  }
  async function notifyVendor(send_as = null) {
    // Intercept: admin/manager firing vendor email needs to pick a sender
    // identity. Two prompt variants:
    //   - has-submitter:  current user differs from submitter → me / submitter
    //   - no-submitter:   ticket has no submitter (e.g. imported) → pick anyone,
    //                     optionally backfill ticket.submitted_by
    if (send_as === null && isAdmin) {
      if (ticket?.submitted_by && user?.id !== ticket.submitted_by) {
        setSendAsModal({ action: 'notify', mode: 'has-submitter' });
        return;
      }
      if (!ticket?.submitted_by) {
        setSendAsPick("");
        setSubmitAsPick("");
        setSendAsModal({ action: 'notify', mode: 'no-submitter' });
        return;
      }
    }
    try {
      const r = await api.post(`/api/tickets/${id}/notify-vendor`, send_as ? { send_as } : {});
      toast.success(r.sent > 0 ? `Vendor notified (${r.sent} recipient${r.sent !== 1 ? "s" : ""})` : "No active contacts to notify");
    } catch (err) {
      toast.error(err.message);
    }
  }

  async function deleteComment(commentId) {
    if (!window.confirm("Delete this comment? This cannot be undone.")) return;
    try {
      await api.delete(`/api/comments/${commentId}`);
      setComments(prev => prev.filter(c => c.id !== commentId));
    } catch (err) {
      toast.error(err.message);
    }
  }

  function startEditComment(c) {
    setEditingCommentId(c.id);
    setEditCommentDraft(c.body || "");
  }

  function cancelEditComment() {
    setEditingCommentId(null);
    setEditCommentDraft("");
  }

  async function saveCommentEdit(commentId) {
    const body = editCommentDraft.trim();
    if (!body) {
      toast.error("Comment body cannot be empty");
      return;
    }
    setSavingCommentEdit(true);
    try {
      const r = await api.patch(`/api/comments/${commentId}`, { body });
      setComments(prev => prev.map(c => c.id === commentId
        ? { ...c, body, edited_at: r.edited_at,
            ai_provider: null, ai_model: null, ai_input_tokens: null,
            ai_output_tokens: null, ai_tone: null, ai_verbosity: null,
            ai_eli5: null, ai_publish_consent: null, ai_project_context_used: null }
        : c));
      setEditingCommentId(null);
      setEditCommentDraft("");
      toast.success("Comment updated");
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSavingCommentEdit(false);
    }
  }

  async function setCommentMuted(commentId, value) {
    try {
      const r = await api.post(`/api/comments/${commentId}/${value ? "mute" : "unmute"}`, {});
      setComments(prev => prev.map(c => c.id === commentId ? { ...c, is_muted: r.is_muted } : c));
    } catch (e) { toast.error(e.message); }
  }

  async function uploadFiles(files) {
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      const formData = new FormData();
      Array.from(files).forEach((f) => formData.append("files", f));
      const res = await fetch(`/api/tickets/${id}/attachments`, {
        method: "POST",
        credentials: "include",
        body: formData,
      });
      if (!res.ok) {
        const e = await res.json().catch(() => ({}));
        throw new Error(e.error || "Upload failed");
      }
      const inserted = await res.json();
      setAttachments((prev) => [...prev, ...inserted]);
      toast.success(
        `${inserted.length} file${inserted.length > 1 ? "s" : ""} uploaded`,
      );
    } catch (err) {
      toast.error(err.message);
    } finally {
      setUploading(false);
    }
  }

  async function deleteAttachment(attId) {
    try {
      await api.delete(`/api/attachments/${attId}`);
      setAttachments((prev) => prev.filter((a) => a.id !== attId));
      toast.success("Attachment deleted");
    } catch (err) {
      toast.error(err.message);
    }
  }

  async function patch(fields) {
    setSaving(true);
    try {
      const updated = await api.patch(`/api/tickets/${id}`, fields);
      setTicket(updated);
      const audit = await api.get(`/api/tickets/${id}/audit`);
      setAuditLog(audit);
      const cmts = await api.get(`/api/tickets/${id}/comments`);
      setComments(cmts);
      const moved = updated.schedule_moved || [];
      if (moved.length) {
        toast.success(`Saved. Pushed back ${moved.length} linked ticket${moved.length === 1 ? "" : "s"}: ${moved.map((m) => m.ref).join(", ")}`, { duration: 6000 });
        setDepsVersion((v) => v + 1);
      } else {
        toast.success("Saved");
      }
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
      setEditing({});
    }
  }

  function sendAsPromptMode() {
    if (!isAdmin || !shareWithVendor) return null;
    if (ticket?.submitted_by && user?.id !== ticket.submitted_by) return 'has-submitter';
    if (!ticket?.submitted_by) return 'no-submitter';
    return null;
  }

  // Statuses offered by the "Post & …" / "Log & …" menus: every status the
  // ticket can move to from here (custom ones included). An empty
  // transition graph for the current status means unrestricted — mirrors
  // the Internal Status edit dropdown.
  function postActionStatuses() {
    const cur = statusByName(statusCfg.internal, ticket.internal_status);
    const allowedIds = cur
      ? new Set(nextAllowedStatusIds(statusCfg.transitions, cur.id))
      : null;
    const restrict = allowedIds && allowedIds.size > 0;
    return statusCfg.internal.length
      ? statusCfg.internal.filter((s) =>
          s.show_in_post_actions !== false &&
          (!restrict || allowedIds.has(s.id))
        )
      : DEFAULT_INTERNAL_STATUSES.map((n) => ({ name: n }));
  }

  // Honours the "confirm before close" preference for terminal statuses.
  function confirmStatusMove(name, what) {
    const def = statusByName(statusCfg.internal, name);
    return !(def?.is_terminal &&
      user?.preferences?.confirm_before_close &&
      !window.confirm(`${what} and move ${ticket.internal_ref} to "${name}"?`));
  }

  // After time is logged with "Log & <status>".
  async function setStatusAfterLog(name) {
    try {
      const updated = await api.patch(`/api/tickets/${id}`, {
        internal_status: name,
        ...(name === "Closed" ? { flagged_for_review: false } : {}),
      });
      setTicket(updated);
      api.get(`/api/tickets/${id}/audit`).then(setAuditLog).catch(() => {});
      toast.success(`Ticket ${name.toLowerCase()}`);
    } catch (err) {
      toast.error(err.message || "Time logged, but the status didn't change");
    }
  }

  async function submitComment(e, andStatus = null, send_as = null) {
    if (e) e.preventDefault();
    if (!commentBody.trim() && commentFiles.length === 0) return;
    // Intercept: admin/manager sending vendor-visible comment needs sender choice
    if (send_as === null) {
      const mode = sendAsPromptMode();
      if (mode) {
        if (mode === 'no-submitter') {
          setSendAsPick("");
          setSubmitAsPick("");
        }
        setSendAsModal({ action: 'comment', andStatus, mode });
        return;
      }
    }
    setSubmittingComment(true);
    try {
      let c = null;
      // Defer the vendor outbound when files are queued — the comment
      // POST and the attachment POST are separate round trips, and the
      // race used to fire vendor email before files were linked. With
      // defer_vendor_email=true the comment row stashes the resolved
      // send_as actor; the attachments POST then fires sendVendorEmail
      // once the files are persisted (notify_vendor flag below).
      const hasFiles = commentFiles.length > 0;
      const deferVendorEmail = shareWithVendor && hasFiles;
      // Optional per-user signature append. Scope rules: 'vendor_only'
      // only when this is a vendor-visible comment; 'all' always.
      // Single blank line separator. Empty signature is a no-op even
      // if the toggle is on (matches the AccountPreferences hint).
      const sigEnabled = !!user?.preferences?.append_signature;
      const sigScope = user?.preferences?.append_signature_scope || 'vendor_only';
      const sigText = (user?.preferences?.signature || '').trim();
      const wantSig = sigEnabled && sigText &&
        (sigScope === 'all' || (sigScope === 'vendor_only' && shareWithVendor));
      // Signatures are written line-per-line ("Josh Hearne\nSystems
      // Admin\n..."). Markdown collapses single newlines into spaces, so
      // the signature renders on one line in the comment view. Force a
      // hard break on every non-blank intra-signature newline by
      // suffixing it with two spaces — markdown's literal "line break"
      // marker. Blank lines (paragraph breaks) pass through untouched.
      const sigForPost = wantSig
        ? sigText.replace(/([^\n])\n(?!\n)/g, '$1  \n')
        : '';
      const bodyForPost = wantSig
        ? `${commentBody.trim()}\n\n${sigForPost}`
        : commentBody.trim();
      if (bodyForPost) {
        c = await api.post(`/api/tickets/${id}/comments`, {
          body: bodyForPost,
          is_external_visible: shareWithVendor,
          ...(shareWithVendor && send_as ? { send_as } : {}),
          ...(commentAiLogId ? { ai_rewrite_log_id: commentAiLogId } : {}),
          ...(deferVendorEmail ? { defer_vendor_email: true } : {}),
        });
        setComments((prev) => [...prev, c]);
      }
      if (hasFiles) {
        const fd = new FormData();
        commentFiles.forEach((f) => fd.append("files", f));
        if (c?.id) fd.append("comment_id", String(c.id));
        if (deferVendorEmail && c?.id) fd.append("notify_vendor", "true");
        const res = await fetch(`/api/tickets/${id}/attachments`, {
          method: "POST",
          credentials: "include",
          body: fd,
        });
        if (!res.ok) {
          const e = await res.json().catch(() => ({}));
          throw new Error(e.error || "Attachment upload failed");
        }
        const newAtts = await res.json();
        setAttachments((prev) => [...prev, ...newAtts]);
      }
      setCommentBody("");
      setCommentAiLogId(null);
      setCommentFiles([]);
      setShareWithVendor(false);
      if (andStatus) {
        const updated = await api.patch(`/api/tickets/${id}`, {
          internal_status: andStatus,
          ...(andStatus === "Closed" ? { flagged_for_review: false } : {}),
        });
        setTicket(updated);
        const audit = await api.get(`/api/tickets/${id}/audit`);
        setAuditLog(audit);
        toast.success(`Comment posted — ticket ${andStatus.toLowerCase()}`);
      } else {
        toast.success("Comment posted");
      }
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSubmittingComment(false);
    }
  }

  async function deleteTicket() {
    try {
      await api.delete(`/api/tickets/${id}`);
      toast.success("Ticket deleted");
      navigate("/tickets");
    } catch (err) {
      toast.error(err.message);
    }
    setConfirm(null);
  }

  async function searchBlocking(q) {
    if (!q || q.length < 2) {
      setBlockingResults([]);
      return;
    }
    const data = await api.get(
      `/api/tickets?sort_by=internal_ref&sort_dir=asc&limit=10`,
    );
    const filtered = data.tickets.filter(
      (t) =>
        t.id !== ticket.id &&
        (t.internal_ref.includes(q.toUpperCase()) ||
          t.title.toLowerCase().includes(q.toLowerCase())),
    );
    setBlockingResults(filtered);
  }

  if (loading)
    return <div className="text-fg-dim py-12 text-center">Loading...</div>;
  if (!ticket)
    return (
      <div className="text-fg-muted py-12 text-center">Ticket not found</div>
    );

  const liveComputed = computePriority(
    editValues.impact ?? ticket.impact,
    editValues.urgency ?? ticket.urgency,
  );

  const isFollowing = followers.some((f) => f.id === user?.id);

  async function addFollower(userId) {
    try {
      await api.post(`/api/tickets/${id}/followers`, { user_id: userId });
      const u = allUsers.find((x) => x.id === userId);
      if (u) {
        setFollowers((prev) =>
          prev.some((f) => f.id === u.id)
            ? prev
            : [...prev, { id: u.id, display_name: u.display_name, email: u.email }],
        );
      }
      setAddFollowerId("");
      toast.success("Follower added");
    } catch (e) {
      toast.error(e.message || "Failed");
    }
  }
  async function removeFollower(userId) {
    try {
      await api.delete(`/api/tickets/${id}/followers/${userId}`);
      setFollowers((prev) => prev.filter((f) => f.id !== userId));
      toast.success("Follower removed");
    } catch (e) {
      toast.error(e.message || "Failed");
    }
  }

  async function toggleFollow() {
    setFollowLoading(true);
    try {
      if (isFollowing) {
        await fetch(`/api/tickets/${id}/follow`, {
          method: "DELETE",
          credentials: "include",
        });
        setFollowers((prev) => prev.filter((f) => f.id !== user.id));
        toast.success("Unfollowed");
      } else {
        await fetch(`/api/tickets/${id}/follow`, {
          method: "POST",
          credentials: "include",
        });
        setFollowers((prev) => [
          ...prev,
          { id: user.id, display_name: user.displayName, email: user.email },
        ]);
        toast.success("Following — you'll get email updates");
      }
    } catch {
      toast.error("Failed to update follow status");
    } finally {
      setFollowLoading(false);
    }
  }

  async function openLabelModal() {
    setLabelModal({ loading: true });
    try {
      const [resolved, consList] = await Promise.all([
        api.get(`/api/tickets/${id}/print-label-resolve`),
        api.get(`/api/consumables`),
      ]);
      const consumables = (Array.isArray(consList) ? consList : consList?.items || [])
        .filter((c) => !c.is_archived);
      // Auto-select ONLY the consumable the backend actually matched (alert
      // part.number tag, or a part_no found in the ticket title/description).
      // On no match, leave the picker empty — never silently default to the
      // first row (which is alphabetically the B200 drum and was getting
      // dispatched by accident). The admin must consciously pick or Rescan.
      const suggestedId = resolved.suggested_consumable_id;
      setLabelModal({
        loading: false,
        resolved,
        consumables,
        consumableId: suggestedId ? String(suggestedId) : "",
        suggestedFromTag: resolved.suggested_from_tag || null,
        suggestedFromText: resolved.suggested_from_text || null,
        suggestedSource: resolved.suggested_source || null,
        suggestedHit: !!suggestedId,
        requestor: resolved.requestor || "",
        location: resolved.location || "",
        graphAvailable: resolved.graph_available,
      });
    } catch (e) {
      toast.error(e.message || "Failed to load label data");
      setLabelModal(null);
    }
  }

  // Re-run the consumable match against the CURRENT ticket (alert tag + the
  // latest title/description). Use after correcting a bad description or fixing
  // the Zabbix part.number tag so the label re-picks the right part.
  async function rescanLabel() {
    setLabelModal((m) => (m ? { ...m, rescanning: true } : m));
    try {
      const resolved = await api.get(`/api/tickets/${id}/print-label-resolve`);
      const suggestedId = resolved.suggested_consumable_id;
      setLabelModal((m) => m ? {
        ...m,
        rescanning: false,
        resolved,
        // Adopt the fresh match; if none, clear so nothing prints by accident.
        consumableId: suggestedId ? String(suggestedId) : "",
        suggestedFromTag: resolved.suggested_from_tag || null,
        suggestedFromText: resolved.suggested_from_text || null,
        suggestedSource: resolved.suggested_source || null,
        suggestedHit: !!suggestedId,
      } : m);
      if (suggestedId) {
        const c = (labelModal?.consumables || []).find((x) => String(x.id) === String(suggestedId));
        toast.success(`Matched ${c ? (c.part_no || c.title) : "a consumable"}`);
      } else {
        toast("No consumable matched — pick one manually", { icon: "⚠️" });
      }
    } catch (e) {
      toast.error(e.message || "Rescan failed");
      setLabelModal((m) => (m ? { ...m, rescanning: false } : m));
    }
  }

  async function sendLabelPrint() {
    if (!labelModal?.consumableId) {
      toast.error("Pick a consumable");
      return;
    }
    setLabelModal((m) => ({ ...m, printing: true }));
    try {
      const r = await api.post(`/api/tickets/${id}/print-consumable-label`, {
        consumable_id: Number(labelModal.consumableId),
        requestor_override: labelModal.requestor || "",
        location_override: labelModal.location || "",
      });
      toast.success(r?.reprint ? "Reprint sent (stock not adjusted)" : "Label sent — stock adjusted");
      setLabelModal(null);
      // Refresh comments so the system comment from an OOS / low-stock
      // alert (or just to reflect the allocation) appears immediately.
      api.get(`/api/tickets/${id}/comments`).then(setComments).catch(() => {});
    } catch (e) {
      // 409 = out of stock. Surface the restock CTA inline so the
      // user can copy a canned response or hit the purchase URL
      // without leaving the modal. Server already posted the system
      // comment + paged admins, so we don't fire those client-side.
      if (e?.status === 409 || /out_of_stock/.test(e?.message || "")) {
        const c = e?.body?.consumable || {};
        const cta = c.is_metered
          ? `Metered — contact vendor for restock under service agreement (${c.vendor_part_no || c.part_no || ""}).`
          : (c.purchase_url
              ? `Restock URL: ${c.purchase_url}`
              : `No purchase URL on file. Add one in Admin → Consumables.`);
        toast.error(`Out of stock. ${cta}`, { duration: 8000 });
      } else {
        toast.error(e.message || "Print failed");
      }
      setLabelModal((m) => ({ ...m, printing: false }));
    }
  }

  return (
    <PageShell variant="standard" className="space-y-6">
      {/* Breadcrumb — Tickets > [Project prefix · Name] > REF. The
          project segment only renders once the /api/projects fetch
          lands (loaded right after the ticket itself); falls back to
          just Tickets > REF if project isn't visible yet. */}
      <nav aria-label="Breadcrumb" className="text-xs text-fg-dim">
        <Link to="/tickets" className="hover:text-brand">Tickets</Link>
        {project && (
          <>
            <span className="mx-1.5">›</span>
            <Link
              to={`/tickets?project_id=${project.id}`}
              className="hover:text-brand"
              title={project.name}
            >
              {project.prefix ? <span className="font-mono">{project.prefix}</span> : null}
              {project.prefix && project.name ? <span className="ml-1">· {project.name}</span> : project.name}
            </Link>
          </>
        )}
        <span className="mx-1.5">›</span>
        <span className="font-mono text-fg">{ticket.internal_ref}</span>
      </nav>

      {topKbHit && !kbHintDismissed && (
        <div className="bg-brand/5 border border-brand/30 rounded-lg p-3 flex flex-wrap items-start gap-3">
          <div className="flex-1 min-w-[200px]">
            <div className="text-xs font-semibold text-brand uppercase tracking-wide mb-1">
              Possible KB match
            </div>
            <Link
              to={`/kb/${topKbHit.project_id}/${topKbHit.slug}`}
              className="text-sm font-medium text-fg hover:underline"
            >
              {topKbHit.title}
            </Link>
            <span className="ml-2 text-xs text-fg-dim font-mono">
              {Number(topKbHit.sim).toFixed(2)}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Link
              to={`/kb/${topKbHit.project_id}/${topKbHit.slug}`}
              className="text-xs px-2 py-1 rounded border border-border text-fg hover:bg-surface-2"
            >
              View
            </Link>
            {canEdit && (
              <button
                onClick={linkSuggestedKb}
                className="text-xs px-2 py-1 rounded bg-brand text-white hover:opacity-90"
              >
                Link to ticket
              </button>
            )}
            <button
              onClick={dismissKbHint}
              className="text-xs text-fg-muted hover:text-fg px-2"
              title="Dismiss for this session"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-3 flex-wrap">
            <PhoneticPopover
              value={ticket.internal_ref}
              className="font-mono text-sm font-semibold text-fg-muted"
            >
              {ticket.internal_ref}
            </PhoneticPopover>
            <PriorityBadge
              priority={ticket.effective_priority}
              override={ticket.priority_override}
              computed={ticket.computed_priority}
            />
            <StatusBadge status={ticket.internal_status} />
            {ticket.flagged_for_review ? (
              <span className="text-xs font-semibold text-purple-700 dark:text-purple-300 bg-purple-100 dark:bg-purple-950/40 px-2 py-0.5 rounded-full">
                ★ Flagged for Review
              </span>
            ) : null}
          </div>
          {editing.title ? (
            <div className="mt-2 flex items-center gap-2 flex-wrap">
              <input
                type="text"
                autoFocus
                value={editValues.title ?? ""}
                onChange={(e) =>
                  setEditValues((v) => ({ ...v, title: e.target.value }))
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter" && editValues.title?.trim()) {
                    patch({
                      title: editValues.title.trim(),
                      ...(editValues._ai_log_id ? { ai_rewrite_log_id: editValues._ai_log_id } : {}),
                    });
                  } else if (e.key === "Escape") {
                    setEditing({});
                  }
                }}
                className="flex-1 min-w-[200px] text-xl font-semibold border border-border-strong rounded-md px-2 py-1 focus:outline-none focus:ring-2 focus:ring-brand/40"
              />
              <AiRewriteButton
                value={editValues.title || ""}
                surface="ticket_subject"
                projectId={ticket?.project_id || null}
                size="xs"
                onChange={(t, meta) => {
                  setEditValues((v) => ({
                    ...v,
                    title: t,
                    ...(meta?.logId ? { _ai_log_id: meta.logId } : {}),
                  }));
                }}
              />
              <button
                onClick={() =>
                  editValues.title?.trim() &&
                  patch({
                    title: editValues.title.trim(),
                    ...(editValues._ai_log_id ? { ai_rewrite_log_id: editValues._ai_log_id } : {}),
                  })
                }
                disabled={saving || !editValues.title?.trim()}
                className="btn-primary btn btn-sm"
              >
                Save
              </button>
              <button
                onClick={() => setEditing({})}
                className="btn-secondary btn btn-sm"
              >
                Cancel
              </button>
            </div>
          ) : (
            <h1 className="group text-xl font-semibold text-fg mt-2 flex items-center gap-2">
              {ticket.title}
              {canEdit && (
                <button
                  onClick={() => {
                    setEditing({ title: true });
                    setEditValues({ title: ticket.title });
                  }}
                  className="text-xs text-brand hover:underline opacity-0 group-hover:opacity-100 transition-opacity"
                  title="Edit title"
                >
                  Edit
                </button>
              )}
            </h1>
          )}
          <p className="text-xs text-fg-dim mt-1">
            Submitted by{" "}
            {editingSubmitter ? (
              <span className="inline-flex items-center gap-1 align-middle">
                <select
                  value={submitterDraft}
                  onChange={(e) => setSubmitterDraft(e.target.value)}
                  className="border border-border-strong rounded px-1 py-0.5 text-xs"
                >
                  {allUsers
                    .filter((u) => u.status === "active")
                    .map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.display_name || u.email}
                      </option>
                    ))}
                </select>
                <button
                  onClick={() => {
                    patch({ submitted_by: Number(submitterDraft) });
                    setEditingSubmitter(false);
                  }}
                  className="text-brand hover:underline"
                >
                  Save
                </button>
                <button
                  onClick={() => setEditingSubmitter(false)}
                  className="text-fg-muted hover:underline"
                >
                  Cancel
                </button>
              </span>
            ) : (
              <>
                {ticket.submitted_by_name}
                {isAdmin && (
                  <button
                    onClick={() => {
                      setSubmitterDraft(String(ticket.submitted_by || ""));
                      setEditingSubmitter(true);
                    }}
                    className="ml-1 text-brand hover:underline"
                  >
                    (change)
                  </button>
                )}
              </>
            )}{" "}
            · <HybridTime dt={ticket.created_at} />
            {" · Assigned: "}
            {editingAssignee ? (
              <span className="inline-flex items-center gap-1">
                <select
                  value={assigneeDraft}
                  onChange={(e) => setAssigneeDraft(e.target.value)}
                  className="bg-surface border border-border-strong rounded px-1 py-0.5 text-xs"
                >
                  <option value="">— Unassigned —</option>
                  {eligibleAssignees.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.display_name || u.email}
                    </option>
                  ))}
                </select>
                <button
                  onClick={() => saveAssignee(assigneeDraft || null)}
                  className="text-brand hover:underline text-xs"
                >
                  save
                </button>
                <button
                  onClick={() => setEditingAssignee(false)}
                  className="text-fg-muted hover:text-fg text-xs"
                >
                  ×
                </button>
              </span>
            ) : (
              <>
                <span className={ticket.assigned_to_name ? "" : "text-fg-dim italic"}>
                  {ticket.assigned_to_name || "Unassigned"}
                </span>
                {canEdit && (
                  <>
                    {" "}
                    {ticket.assigned_to !== user?.id && (
                      <button
                        onClick={() => saveAssignee(user?.id)}
                        className="ml-1 text-brand hover:underline"
                        title="Assign this ticket to me"
                      >
                        (assign to me)
                      </button>
                    )}
                    <button
                      onClick={() => {
                        setAssigneeDraft(String(ticket.assigned_to || ""));
                        setEditingAssignee(true);
                      }}
                      className="ml-1 text-brand hover:underline"
                    >
                      (change)
                    </button>
                    {ticket.assigned_to_name && (
                      <button
                        onClick={() => saveAssignee(null)}
                        className="ml-1 text-fg-muted hover:text-red-600"
                        title="Unassign"
                      >
                        (clear)
                      </button>
                    )}
                  </>
                )}
              </>
            )}
          </p>
          {!ticket.project_management && (
            <div className="mt-1.5">
              <SlaTimer ticket={ticket} />
            </div>
          )}
          {canHandleNotes && (
            <TimeTracker
              ticketId={ticket.id}
              ticket={ticket}
              user={user}
              onLogged={reloadAfterTimeLog}
              barSlot={timerSlot}
              aiProjectId={ticket.project_id || null}
              onStatusAfterLog={setStatusAfterLog}
              renderStatusAction={({ disabled, onPick }) => (
                <CommentActionDropdown
                  verb="Log"
                  disabled={disabled}
                  statuses={postActionStatuses()}
                  currentStatus={ticket.internal_status}
                  onPostAndStatus={(name) => {
                    if (!confirmStatusMove(name, "Log this time")) return;
                    onPick(name);
                  }}
                />
              )}
            />
          )}
        </div>
        <div className="flex flex-col items-start sm:items-end gap-2 flex-shrink-0">
        <div className="flex items-center gap-2">
          <button
            onClick={toggleFollow}
            disabled={followLoading}
            title={
              followers.length
                ? `${followers.map((f) => f.display_name).join(", ")} following`
                : "No followers yet"
            }
            className={`btn btn-sm flex items-center gap-1.5 ${isFollowing ? "bg-brand/10 border border-brand/40 text-brand hover:bg-red-50 dark:hover:bg-red-950/40 dark:bg-red-950/40 hover:border-red-300 dark:border-red-900/50 hover:text-red-600 dark:text-red-400" : "btn-secondary"}`}
          >
            <svg
              className="w-3.5 h-3.5"
              fill={isFollowing ? "currentColor" : "none"}
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9"
              />
            </svg>
            {isFollowing ? "Following" : "Follow"}
            {followers.length > 0 && (
              <span className="ml-0.5 text-xs opacity-70">
                · {followers.length}
              </span>
            )}
          </button>
          {isAdmin && project?.prefix === "SR" && (
            <button
              onClick={openLabelModal}
              className="btn-secondary btn btn-sm"
              title="Print a delivery label for a consumable on this ticket"
            >
              Print delivery label
            </button>
          )}
          {isAdmin && (
            <div className="relative">
              <button
                onClick={() => setShowFollowerMgr((v) => !v)}
                className="btn-secondary btn btn-sm"
                title="Manage followers"
              >
                +
              </button>
              {showFollowerMgr && (
                <div className="absolute right-0 top-full mt-1 w-72 bg-surface rounded-md shadow-lg border border-border z-30 p-3 space-y-2">
                  <div className="text-xs font-semibold text-fg uppercase tracking-wide">
                    Followers ({followers.length})
                  </div>
                  <div className="max-h-40 overflow-y-auto space-y-1">
                    {followers.length === 0 && (
                      <div className="text-xs text-fg-muted italic">None</div>
                    )}
                    {followers.map((f) => (
                      <div
                        key={f.id}
                        className="flex items-center justify-between text-sm"
                      >
                        <span className="truncate">
                          {f.display_name || f.email}
                        </span>
                        <button
                          onClick={() => removeFollower(f.id)}
                          className="text-red-600 dark:text-red-400 hover:underline text-xs"
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                  </div>
                  <div className="flex items-center gap-1 pt-2 border-t border-border">
                    <select
                      value={addFollowerId}
                      onChange={(e) => setAddFollowerId(e.target.value)}
                      className="flex-1 border border-border-strong rounded px-2 py-1 text-sm"
                    >
                      <option value="">Add user…</option>
                      {(() => {
                        // Admins ignore the project flag — they can add anyone.
                        // Otherwise, when restrict_followers_to_members is on,
                        // limit the list to project members.
                        const useMembers =
                          user?.role !== "Admin" && restrictFollowers;
                        const source = useMembers
                          ? projectMembers.map((m) => ({
                              id: m.user_id,
                              display_name: m.display_name,
                              email: m.email,
                              status: m.status || "active",
                            }))
                          : allUsers;
                        return source
                          .filter(
                            (u) =>
                              u.status === "active" &&
                              !followers.some((f) => f.id === u.id),
                          )
                          .map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.display_name || u.email}
                            </option>
                          ));
                      })()}
                    </select>
                    <button
                      onClick={() =>
                        addFollowerId && addFollower(Number(addFollowerId))
                      }
                      disabled={!addFollowerId}
                      className="btn-primary btn btn-sm disabled:opacity-50"
                    >
                      Add
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {/* Desktop inline actions */}
          <div className="hidden sm:flex items-center gap-2">
            {["Admin", "Manager"].includes(user?.role) && vendorContacts.length > 0 && (
              <button
                onClick={() => notifyVendor()}
                className="btn-secondary btn btn-sm whitespace-nowrap"
                title="Send new_ticket vendor email now (includes any uploaded attachments)"
              >
                Notify Vendor
              </button>
            )}
            <button
              onClick={() => setConfirm("move")}
              className="btn-secondary btn btn-sm whitespace-nowrap"
              title="Move this ticket to a different project (re-issues ref, detaches vendor contacts)"
            >
              Move…
            </button>
            {isAdmin && (
              <button
                onClick={() => setConfirm("apply-form")}
                className="btn-secondary btn btn-sm whitespace-nowrap"
                title="Convert this ticket to a request type (moves it to the form's project if needed)"
              >
                {ticket.form_id ? "Change form…" : "Apply form…"}
              </button>
            )}
            {isAdmin && (
              <button
                onClick={() => setConfirm("merge")}
                className="btn-secondary btn btn-sm whitespace-nowrap"
                title="Merge this ticket into another (closes this one, reassigns comments/attachments/etc.)"
              >
                Merge…
              </button>
            )}
            {isAdmin && (
              <button
                onClick={() => setConfirm("delete")}
                className="btn-danger btn btn-sm whitespace-nowrap"
              >
                Delete
              </button>
            )}
          </div>
          {/* Mobile kebab menu */}
          <div className="relative sm:hidden">
            <button
              onClick={() => setShowMobileActions((v) => !v)}
              className="btn-secondary btn btn-sm"
              title="More actions"
              aria-label="More actions"
            >
              <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 20 20">
                <path d="M10 4a1.5 1.5 0 110 3 1.5 1.5 0 010-3zm0 4.5a1.5 1.5 0 110 3 1.5 1.5 0 010-3zm0 4.5a1.5 1.5 0 110 3 1.5 1.5 0 010-3z" />
              </svg>
            </button>
            {showMobileActions && (
              <div className="absolute right-0 top-full mt-1 w-48 bg-surface rounded-md shadow-lg border border-border z-30 py-1">
                {["Admin", "Manager"].includes(user?.role) && vendorContacts.length > 0 && (
                  <button
                    onClick={() => { setShowMobileActions(false); notifyVendor(); }}
                    className="w-full text-left px-3 py-2 text-sm hover:bg-surface-2"
                  >
                    Notify Vendor
                  </button>
                )}
                <button
                  onClick={() => { setShowMobileActions(false); setConfirm("move"); }}
                  className="w-full text-left px-3 py-2 text-sm hover:bg-surface-2"
                >
                  Move…
                </button>
                {isAdmin && (
                  <button
                    onClick={() => { setShowMobileActions(false); setConfirm("apply-form"); }}
                    className="w-full text-left px-3 py-2 text-sm hover:bg-surface-2"
                  >
                    {ticket.form_id ? "Change form…" : "Apply form…"}
                  </button>
                )}
                {isAdmin && (
                  <button
                    onClick={() => { setShowMobileActions(false); setConfirm("merge"); }}
                    className="w-full text-left px-3 py-2 text-sm hover:bg-surface-2"
                  >
                    Merge…
                  </button>
                )}
                {isAdmin && (
                  <button
                    onClick={() => { setShowMobileActions(false); setConfirm("delete"); }}
                    className="w-full text-left px-3 py-2 text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40"
                  >
                    Delete
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
        {/* Desktop: the time tracker's bar renders here, under Follow. */}
        <div ref={setTimerSlot} className="hidden sm:flex flex-col items-end empty:hidden" />
        </div>
      </div>

      {/* Vendor contacts strip (only when ticket has attached contacts or admin can attach) */}
      {(vendorContacts.length > 0 || (isAdmin && allContacts.length > 0)) && (
        <div className="bg-surface border border-border rounded-lg p-3 flex flex-wrap items-center gap-2">
          <span className="text-xs uppercase tracking-wider text-fg-dim">Vendor contacts</span>
          {vendorContacts.map(c => (
            <span key={c.id}
              className="inline-flex items-center gap-1.5 text-xs px-2 py-1 rounded-full bg-surface-2 border border-border">
              <strong className="text-fg">{c.name || c.email}</strong>
              {c.company_name && <span className="text-fg-dim">· {c.company_name}</span>}
              {isAdmin && (
                <button onClick={() => detachContact(c.id)}
                  className="text-fg-dim hover:text-red-500 ml-1" title="Detach">×</button>
              )}
            </span>
          ))}
          {isAdmin && (
            <>
              <select value={addContactId}
                onChange={(e) => setAddContactId(e.target.value)}
                className="bg-surface-2 border border-border rounded px-2 py-1 text-xs">
                <option value="">+ Attach contact…</option>
                {allContacts
                  .filter(c => !vendorContacts.some(v => v.id === c.id))
                  .map(c => (
                    <option key={c.id} value={c.id}>
                      {c.name || c.email} {c.company_name ? `(${c.company_name})` : ""}
                    </option>
                  ))}
              </select>
              {addContactId && (
                <button onClick={attachContact}
                  className="text-xs bg-brand text-white rounded px-2 py-1">Attach</button>
              )}
              <label className="ml-auto inline-flex items-center gap-1 text-xs text-fg-muted">
                <input type="checkbox" checked={!!ticket.auto_mute_vendor_replies}
                  onChange={toggleAutoMute} />
                Auto-mute vendor replies
              </label>
            </>
          )}
        </div>
      )}

      {/* Awaiting Input banner */}
      {ticket.blocker_type === "mot_input" && (
        <div className="bg-amber-50 dark:bg-amber-950/40 border-2 border-amber-400 dark:border-amber-900/50 rounded-lg px-4 py-3 flex items-start gap-3">
          <span className="text-amber-500 text-xl mt-0.5">⚠</span>
          <div>
            <div className="font-semibold text-amber-800 dark:text-amber-300">
              Awaiting Team Input
            </div>
            <div className="text-sm text-amber-700 dark:text-amber-300 mt-0.5">
              {ticket.internal_blocker_note ||
                "Action required before the external partner can proceed."}
            </div>
          </div>
        </div>
      )}

      {/* Pending Review banner */}
      {ticket.flagged_for_review &&
        ticket.internal_status === "Pending Review" && (
          <div className="bg-purple-50 dark:bg-purple-950/40 border-2 border-purple-400 dark:border-purple-900/50 rounded-lg px-4 py-3">
            <div className="font-semibold text-purple-800 dark:text-purple-300 mb-2">
              Pending Review — External partner marked this Resolved
            </div>
            <p className="text-sm text-purple-700 dark:text-purple-300 mb-3">
              Verify the fix, then close or reopen this ticket.
            </p>
            {isAdmin && (
              <div className="flex gap-2">
                <button
                  onClick={() =>
                    patch({
                      internal_status: "Closed",
                      flagged_for_review: false,
                    })
                  }
                  className="btn-primary btn btn-sm"
                >
                  Close Ticket
                </button>
                <button
                  onClick={() =>
                    patch({
                      internal_status: "Reopened",
                      flagged_for_review: false,
                    })
                  }
                  className="btn-danger btn btn-sm"
                >
                  Reopen
                </button>
              </div>
            )}
          </div>
        )}

      <div className="grid lg:grid-cols-3 gap-6">
        {/* Left: main details. min-w-0 keeps long descriptions /
            markdown content from forcing the grid track wider than
            the viewport on narrow screens. */}
        <div className="lg:col-span-2 space-y-4 min-w-0">
          {/* Description */}
          <div className="bg-surface rounded-lg border border-border shadow-sm p-4">
            <div className="flex items-center justify-between mb-2 gap-2 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-sm font-semibold text-fg">Description</h2>
                <AiUsageBadge
                  provider={ticket.ai_provider}
                  model={ticket.ai_model}
                  inputTokens={ticket.ai_input_tokens}
                  outputTokens={ticket.ai_output_tokens}
                  tone={ticket.ai_tone}
                  verbosity={ticket.ai_verbosity}
                  eli5={ticket.ai_eli5}
                  projectContextUsed={ticket.ai_project_context_used}
                />
              </div>
              {canEdit && !editing.description && (
                <button
                  onClick={() => {
                    setEditing({ description: true });
                    setEditValues({ description: ticket.description || "" });
                  }}
                  className="text-xs text-brand hover:underline"
                >
                  Edit
                </button>
              )}
            </div>
            {editing.description ? (
              <div className="space-y-2">
                <MarkdownEditor
                  aiSurface="ticket_description"
                  aiProjectId={ticket?.project_id || null}
                  value={editValues.description}
                  onChange={(e) =>
                    setEditValues((v) => ({
                      ...v,
                      description: e.target.value,
                      ...(Object.prototype.hasOwnProperty.call(e.target, "_aiLogId")
                        ? { _ai_log_id: e.target._aiLogId }
                        : {}),
                    }))
                  }
                  rows={5}
                />
                <div className="flex gap-2">
                  <button
                    onClick={() =>
                      patch({
                        description: editValues.description,
                        ...(editValues._ai_log_id ? { ai_rewrite_log_id: editValues._ai_log_id } : {}),
                      })
                    }
                    disabled={saving}
                    className="btn-primary btn btn-sm"
                  >
                    Save
                  </button>
                  <button
                    onClick={() => setEditing({})}
                    className="btn-secondary btn btn-sm"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              ticket.description ? (
                <MarkdownContent>{ticket.description}</MarkdownContent>
              ) : (
                <span className="text-fg-dim text-sm">No description</span>
              )
            )}
            {/* Inbound-created tickets: reveal the raw email (sig/quote/banner
                content stripped from the description) behind a toggle. Handlers
                only — mirrors the role gate on the source-email endpoint. */}
            {isAdmin && !editing.description && ticket.source_inbound_email_id && (
              <SourceEmailReveal ticketId={ticket.id} className="mt-2" />
            )}
          </div>

          {/* Comments + Attachments + Resolution + Audit tabs. Two
              presentations: a real tab strip from sm and up, a
              <select> dropdown on mobile so 4+ tabs don't overflow
              the header and bleed sibling layout. */}
          <div className="bg-surface rounded-lg border border-border shadow-sm min-w-0">
            {(() => {
              const resolutionUrgent = canEdit && !!ticket.resolved_at && !ticket.resolution_summary;
              const tabs = [
                { id: "comments", label: `Comments (${comments.length})`, show: true },
                { id: "people", label: "Contacts", show: isAdmin },
                { id: "vendor", label: "Vendor support", sub: "internal", show: isAdmin && !!vendorSupport?.vendors?.length },
                { id: "notes", label: `Notes${notes.length > 0 ? ` (${notes.length})` : ""}`, sub: "internal", show: canHandleNotes },
                { id: "runbook", label: "Runbook", sub: "internal", show: canHandleNotes },
                { id: "attachments", label: `Attachments${attachments.length > 0 ? ` (${attachments.length})` : ""}`, show: true },
                { id: "resolution", label: "Resolution", show: true, urgent: resolutionUrgent },
                { id: "audit", label: "Audit Log", show: true },
              ].filter((t) => t.show);
              return (
                <>
                  {/* Mobile: compact select. No overflow, no truncation. */}
                  <div className="sm:hidden border-b border-border p-2">
                    <label className="block">
                      <span className="sr-only">Section</span>
                      <select
                        value={activeTab}
                        onChange={(e) => setActiveTab(e.target.value)}
                        className="w-full bg-surface border border-border-strong text-fg rounded-md px-2 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand/40"
                      >
                        {tabs.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.urgent ? "• " : ""}{t.label}{t.sub ? ` — ${t.sub}` : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {/* Tablet+: tab strip. flex-wrap on md and below so a
                      handler ticket with all six tabs wraps onto two
                      rows instead of overflowing. */}
                  <div className="hidden sm:flex flex-wrap border-b border-border">
                    {tabs.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => setActiveTab(t.id)}
                        className={`relative px-4 py-3 text-sm font-medium transition-colors ${activeTab === t.id ? "border-b-2 border-brand text-brand" : "text-fg-muted hover:text-fg"}`}
                        title={t.sub === "internal" ? "Handler-only — hidden from Submitters and Vendors" : undefined}
                      >
                        {t.label}
                        {t.sub && (
                          <span className="ml-1 text-[10px] text-fg-dim normal-case">{t.sub}</span>
                        )}
                        {t.urgent && (
                          <span
                            className="ml-1.5 inline-flex h-2 w-2 rounded-full bg-amber-500 animate-pulse align-middle"
                            aria-label="Fix not yet recorded"
                          />
                        )}
                      </button>
                    ))}
                  </div>
                </>
              );
            })()}

            {activeTab === "comments" && (
              <div className="p-4 space-y-4">
                {comments.length > 0 && (
                  <div className="flex items-center gap-2 text-xs">
                    <label className="text-fg-muted">Show:</label>
                    <select
                      value={commentFilter}
                      onChange={(e) => setCommentFilter(e.target.value)}
                      className="bg-surface-2 border border-border rounded px-2 py-1 text-xs"
                    >
                      <option value="all">All</option>
                      <option value="vendor">From vendor</option>
                      <option value="internal">From us</option>
                    </select>
                  </div>
                )}
                {comments.length === 0 && (
                  <p className="text-sm text-fg-dim text-center py-4">
                    No comments yet
                  </p>
                )}
                {(() => {
                  const matchesFilter = (c) =>
                    commentFilter === "all"
                      ? true
                      : commentFilter === "vendor"
                      ? !!c.vendor_contact_id
                      : !c.vendor_contact_id;
                  const visible = comments.filter(c => !c.is_muted && matchesFilter(c));
                  const muted   = comments.filter(c =>  c.is_muted && matchesFilter(c));
                  // Lock editing after a newer non-system comment lands —
                  // server enforces; frontend mirrors so the action just
                  // disappears instead of erroring on click. System rows
                  // don't lock the thread.
                  const latestCommentId = comments
                    .filter(c => !c.is_system)
                    .reduce((max, c) => c.id > max ? c.id : max, 0);
                  const renderComment = (c) => (
                    <div
                      key={c.id}
                      id={`comment-${c.id}`}
                      className={`rounded-lg p-3 transition-all duration-500 ${c.is_system ? "bg-brand/10 border border-brand/30" : c.is_muted ? "bg-surface-2 border border-dashed border-border opacity-90" : "bg-surface-2"}`}
                    >
                      <div className="flex items-center justify-between mb-1 gap-2 flex-wrap">
                        <span className="text-xs font-semibold text-fg-muted flex items-center gap-1.5 flex-wrap">
                          {c.is_system ? "🤖 System" : (c.vendor_contact_id ? `↩ ${c.vendor_contact_name || c.vendor_company_name || "Vendor"}` : c.user_name)}
                          {c.is_external_visible && !c.vendor_contact_id && (
                            <span className="text-[10px] px-1 py-0.5 rounded bg-brand/15 text-brand uppercase">to vendor</span>
                          )}
                          {c.vendor_contact_id && (
                            <span
                              className={`text-[10px] px-1 py-0.5 rounded uppercase ${VENDOR_PILL_CLASSES}`}
                              style={vendorPillStyle(c.vendor_company_id ?? c.vendor_contact_id)}
                              title={c.vendor_company_name ? `Reply from ${c.vendor_company_name}` : "Reply from vendor"}
                            >
                              from {c.vendor_company_name || "vendor"}
                            </span>
                          )}
                          {c.is_muted && (
                            <span className="text-[10px] px-1 py-0.5 rounded bg-surface text-fg-dim uppercase">muted</span>
                          )}
                        </span>
                        <span className="flex items-center gap-2 flex-wrap">
                          <AiUsageBadge
                            provider={c.ai_provider}
                            model={c.ai_model}
                            inputTokens={c.ai_input_tokens}
                            outputTokens={c.ai_output_tokens}
                            tone={c.ai_tone}
                            verbosity={c.ai_verbosity}
                            eli5={c.ai_eli5}
                            projectContextUsed={c.ai_project_context_used}
                          />
                          {!c.is_system && !c.vendor_contact_id && (c.user_id === user?.id || isAdmin) && editingCommentId !== c.id && c.id === latestCommentId && (
                            <button onClick={() => startEditComment(c)}
                              className="text-[11px] text-fg-dim hover:text-brand transition-colors">
                              Edit
                            </button>
                          )}
                          {isAdmin && !c.is_system && (
                            <>
                              <button onClick={() => setCommentMuted(c.id, !c.is_muted)}
                                className="text-[11px] text-fg-dim hover:text-fg">
                                {c.is_muted ? "Unmute" : "Mute"}
                              </button>
                              <button onClick={() => deleteComment(c.id)}
                                className="text-[11px] text-fg-dim hover:text-red-500 transition-colors">
                                Delete
                              </button>
                            </>
                          )}
                          <HybridTime dt={c.created_at} className="text-xs text-fg-dim" />
                          {c.edited_at && c.distributed_at &&
                            new Date(c.distributed_at) <= new Date(c.edited_at) && (
                            <span className="text-[10px] text-fg-dim italic" title={`Edited ${new Date(c.edited_at).toLocaleString()}`}>
                              (edited)
                            </span>
                          )}
                        </span>
                      </div>
                      {editingCommentId === c.id ? (
                        <div className="space-y-2">
                          <textarea
                            value={editCommentDraft}
                            onChange={(e) => setEditCommentDraft(e.target.value)}
                            rows={Math.max(3, editCommentDraft.split('\n').length)}
                            className="w-full border border-border-strong rounded px-2 py-1.5 text-sm bg-bg focus:outline-none focus:ring-1 focus:ring-brand/40"
                            autoFocus
                          />
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => saveCommentEdit(c.id)}
                              disabled={savingCommentEdit || !editCommentDraft.trim()}
                              className="btn btn-primary btn-xs disabled:opacity-60"
                            >
                              {savingCommentEdit ? "Saving…" : "Save"}
                            </button>
                            <button
                              type="button"
                              onClick={cancelEditComment}
                              disabled={savingCommentEdit}
                              className="text-xs text-fg-muted hover:text-fg"
                            >
                              Cancel
                            </button>
                            <span className="text-[10px] text-fg-dim ml-auto">
                              Edits clear AI provenance · vendor outbound is not re-sent
                            </span>
                          </div>
                        </div>
                      ) : (
                        <MarkdownContent>{c.body}</MarkdownContent>
                      )}
                      {/* Inbound-reply comments: reveal the raw email behind a
                          toggle (handlers only). */}
                      {isAdmin && editingCommentId !== c.id && c.source_inbound_email_id && (
                        <SourceEmailReveal ticketId={ticket.id} commentId={c.id} className="mt-2" />
                      )}
                      {attachments.filter((a) => a.comment_id === c.id).length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {attachments.filter((a) => a.comment_id === c.id).map((a) => {
                            const fromVendor = !!a.vendor_contact_id;
                            const vendorTitle = fromVendor
                              ? `${a.original_name} — from ${a.vendor_company_name || a.vendor_contact_name || "vendor"}`
                              : `${a.original_name}${a.uploaded_by_name ? ` — from ${a.uploaded_by_name}` : ""}`;
                            return isImageAttachment(a) ? (
                              <button
                                key={a.id}
                                type="button"
                                onClick={() => setLightboxAttachment(a)}
                                title={`${vendorTitle} — click to preview`}
                                className={`block rounded overflow-hidden bg-surface focus:outline-none focus:ring-2 focus:ring-brand/40 ${fromVendor ? "border-2" : "border border-border hover:border-border-strong"}`}
                                style={fromVendor ? { ...vendorPillStyle(a.vendor_company_id ?? a.vendor_contact_id), borderColor: "var(--vendor-text)" } : undefined}
                              >
                                <img
                                  src={`/api/attachments/${a.id}/view`}
                                  alt={a.original_name || ""}
                                  loading="lazy"
                                  className="max-h-32 max-w-[200px] object-contain bg-black/5 dark:bg-white/5"
                                />
                              </button>
                            ) : (
                              <a key={a.id} href={`/api/attachments/${a.id}`}
                                title={vendorTitle}
                                className={`inline-flex items-center gap-1.5 text-xs px-2 py-1 rounded transition-colors ${fromVendor ? `${VENDOR_PILL_CLASSES} border border-current/30 hover:opacity-90` : "bg-surface border border-border hover:border-border-strong hover:bg-surface-2 text-fg-muted hover:text-fg"}`}
                                style={fromVendor ? vendorPillStyle(a.vendor_company_id ?? a.vendor_contact_id) : undefined}>
                                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                                    d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 10-5.656-5.656L4.586 11.172a6 6 0 108.486 8.486L19.07 13.7" />
                                </svg>
                                <span className="truncate max-w-[180px]">{a.original_name}</span>
                              </a>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                  return (
                    <>
                      {visible.map(renderComment)}
                      {muted.length > 0 && (
                        <div className="border border-dashed border-border rounded-lg">
                          <button onClick={() => setShowMuted(s => !s)}
                            className="w-full flex items-center justify-between px-3 py-2 text-xs text-fg-muted hover:text-fg">
                            <span>{(() => {
                              const vendorCount = muted.filter(c => c.vendor_contact_id).length;
                              const otherCount = muted.length - vendorCount;
                              const parts = [];
                              if (vendorCount) parts.push(`${vendorCount} muted vendor ${vendorCount === 1 ? "reply" : "replies"}`);
                              if (otherCount) parts.push(`${otherCount} muted ${otherCount === 1 ? "reply" : "replies"}`);
                              return parts.join(" + ");
                            })()} {showMuted ? "(hide)" : "(show)"}</span>
                            <span>{showMuted ? "▾" : "▸"}</span>
                          </button>
                          {showMuted && (
                            <div className="p-3 space-y-3 border-t border-dashed border-border bg-surface/40">
                              {muted.map(renderComment)}
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  );
                })()}
                {canEdit && (
                  <form
                    onSubmit={submitComment}
                    className="space-y-2 pt-2 border-t border-border"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs text-fg-muted">New comment</span>
                      <CannedPicker
                        ticketId={ticket.id}
                        projectId={ticket.project_id}
                        onInsert={(text) =>
                          setCommentBody((cur) =>
                            cur && cur.trim() ? `${cur}\n\n${text}` : text
                          )
                        }
                      />
                    </div>
                    <MarkdownEditor
                      aiSurface={shareWithVendor ? "comment_vendor" : "comment_internal"}
                      aiProjectId={ticket?.project_id || null}
                      insertApiRef={commentInsertRef}
                      value={commentBody}
                      onChange={(e) => {
                        setCommentBody(e.target.value);
                        // _aiLogId rides on the synthetic event emitted by the
                        // AI modal. Capture it; clear when present=null (means
                        // user edited manually) but keep a previously-set id
                        // until next submit.
                        if (Object.prototype.hasOwnProperty.call(e.target, "_aiLogId")) {
                          setCommentAiLogId(e.target._aiLogId);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (
                          user?.preferences?.ctrl_enter_to_post !== false &&
                          (e.ctrlKey || e.metaKey) &&
                          e.key === "Enter" &&
                          !submittingComment &&
                          (commentBody.trim() || commentFiles.length > 0)
                        ) {
                          e.preventDefault();
                          submitComment(e);
                        }
                      }}
                      rows={6}
                      placeholder="Add a comment... (Ctrl+Enter to post)"
                      mentionProjectId={ticket?.project_id}
                    />
                    {(isAdmin || canHandleNotes) && (
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <button
                          type="button"
                          onClick={() => setKbLinkOpen(true)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-border-strong text-fg-muted hover:text-fg hover:bg-surface-2"
                          title="Search Trove KB and local articles, narrow to a PDF page or highlighted phrase, and insert the link"
                        >
                          🔗 Insert KB link
                        </button>
                        <KbLinkInserter
                          open={kbLinkOpen}
                          onClose={() => setKbLinkOpen(false)}
                          projectId={ticket.project_id}
                          onInsert={(md) => {
                            if (commentInsertRef.current) commentInsertRef.current(md);
                            else setCommentBody((cur) => (cur && cur.trim() ? `${cur} ${md}` : md));
                          }}
                        />
                        {hasKbLink(commentBody) && (
                          <button
                            type="button"
                            onClick={() => setTargetLinksOpen(true)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-border-strong text-fg-muted hover:text-fg hover:bg-surface-2"
                            title="AI points the KB links in your reply at the exact PDF page / phrase, optionally as numbered steps"
                          >
                            🎯 Target KB links
                          </button>
                        )}
                        <TargetLinksDialog
                          open={targetLinksOpen}
                          onClose={() => setTargetLinksOpen(false)}
                          ticketId={ticket.id}
                          text={commentBody}
                          onApply={(t, r) => {
                            setCommentBody(t);
                            if (r?.ai?.log_id) setCommentAiLogId(r.ai.log_id);
                          }}
                        />
                      </div>
                    )}
                    {(isAdmin || canHandleNotes) && troveKbStatus?.enabled && (
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <button
                          type="button"
                          onClick={() => setBriefOpen(true)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-border-strong text-fg-muted hover:text-fg hover:bg-surface-2"
                          title="Gather what the user reported, your draft, project context, and matching Trove KB articles. Review, correct, then build a reply and resolution (no AI unless you ask)."
                        >
                          📚 Scope with knowledge
                        </button>
                        <span className="text-fg-dim">
                          {troveKbStatus?.ai?.available ? "AI rewrite optional" : "No AI token: builds from documentation only"}
                        </span>
                        <AssistBriefModal
                          open={briefOpen}
                          onClose={() => setBriefOpen(false)}
                          ticketId={ticket.id}
                          draft={commentBody}
                          aiAvailable={troveKbStatus?.ai?.available === true}
                          aiNote={troveKbStatus?.ai?.note || null}
                          onUseReply={(text, meta) => {
                            setCommentBody(text);
                            setCommentAiLogId(meta?.logId || null);
                          }}
                          onUseResolution={async (md) => {
                            try {
                              await api.patch(`/api/tickets/${ticket.id}`, { resolution_summary: md });
                              const refreshed = await api.get(`/api/tickets/${ticket.id}`);
                              setTicket(refreshed);
                              toast.success("Resolution saved");
                            } catch (e) { toast.error(e.message); }
                          }}
                        />
                      </div>
                    )}
                    {(isAdmin || canHandleNotes) && vendorContacts.length > 0 && (
                      <label className="flex items-center gap-2 text-xs text-fg-muted">
                        <input type="checkbox" checked={shareWithVendor}
                          onChange={(e) => setShareWithVendor(e.target.checked)} />
                        Share with vendor — sends this comment to the {vendorContacts.length} attached contact{vendorContacts.length === 1 ? "" : "s"} via email
                      </label>
                    )}
                    {commentFiles.length > 0 && (
                      <ul className="divide-y divide-border border border-border rounded-md">
                        {commentFiles.map((f, i) => (
                          <li
                            key={i}
                            className="flex items-center justify-between px-3 py-1.5 text-xs"
                          >
                            <span className="truncate text-fg">{f.name}</span>
                            <span className="flex items-center gap-3 flex-shrink-0">
                              <span className="text-fg-dim">
                                {(f.size / 1024).toFixed(0)} KB
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  setCommentFiles((prev) =>
                                    prev.filter((_, idx) => idx !== i),
                                  )
                                }
                                className="text-fg-dim hover:text-red-500 transition-colors"
                              >
                                Remove
                              </button>
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="submit"
                        disabled={
                          submittingComment ||
                          (!commentBody.trim() && commentFiles.length === 0)
                        }
                        className="btn-primary btn btn-sm disabled:opacity-50"
                      >
                        {submittingComment ? "Posting..." : "Post"}
                      </button>
                      <label className="btn-ghost btn btn-sm cursor-pointer">
                        <svg
                          className="w-3.5 h-3.5"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 10-5.656-5.656L4.586 11.172a6 6 0 108.486 8.486L19.07 13.7"
                          />
                        </svg>
                        Attach
                        <input
                          type="file"
                          multiple
                          className="hidden"
                          onChange={(e) => {
                            const files = Array.from(e.target.files || []);
                            if (files.length)
                              setCommentFiles((prev) => [...prev, ...files]);
                            e.target.value = "";
                          }}
                        />
                      </label>
                      {isAdmin && (() => {
                        const items = postActionStatuses();
                        return (
                          <CommentActionDropdown
                            disabled={
                              submittingComment ||
                              (!commentBody.trim() && commentFiles.length === 0)
                            }
                            statuses={items}
                            currentStatus={ticket.internal_status}
                            onPostAndStatus={(name) => {
                              if (!confirmStatusMove(name, "Post this comment")) return;
                              submitComment(null, name);
                            }}
                          />
                        );
                      })()}
                      {canHandleNotes && (
                        <button
                          type="button"
                          onClick={commentDraftToNote}
                          disabled={savingNote || !commentBody.trim()}
                          title="Save what you've typed as an internal note instead"
                          className="ml-auto text-xs text-fg-muted hover:text-amber-600 disabled:opacity-40"
                        >
                          {savingNote ? "Saving…" : "Save as internal note →"}
                        </button>
                      )}
                    </div>
                  </form>
                )}
              </div>
            )}

            {activeTab === "notes" && canHandleNotes && (
              <div className="p-4 space-y-3">
                <div className="text-xs text-fg-muted bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded px-2 py-1.5">
                  Internal notes are visible only to handlers (Admin / Manager / Tech).
                  Submitters and vendors never see this content.
                </div>
                {notes.length === 0 && (
                  <p className="text-sm text-fg-dim text-center py-4">
                    No internal notes yet.
                  </p>
                )}
                {notes.map((n) => {
                  const canEditNote = n.user_id === user?.id || ["Admin","Manager"].includes(user?.role);
                  return (
                  <div key={n.id} className="rounded-lg p-3 bg-amber-50/40 dark:bg-amber-950/20 border border-amber-200/60 dark:border-amber-800/60">
                    <div className="flex items-center justify-between mb-1 gap-2 flex-wrap">
                      <span className="text-xs font-semibold text-fg-muted">
                        {n.user_name || (n.user_id == null ? "Resolvd" : "Unknown")}
                        <span className="ml-1.5 text-[10px] px-1 py-0.5 rounded bg-amber-200/70 dark:bg-amber-800/60 text-amber-900 dark:text-amber-100 uppercase">internal</span>
                      </span>
                      <span className="flex items-center gap-2">
                        {canEditNote && editingNoteId !== n.id && (
                          <button
                            onClick={() => startEditNote(n)}
                            className="text-[11px] text-fg-dim hover:text-brand"
                          >Edit</button>
                        )}
                        {(n.user_id === user?.id || user?.role === "Admin") && (
                          <button
                            onClick={() => deleteNote(n.id)}
                            className="text-[11px] text-fg-dim hover:text-red-500"
                          >Delete</button>
                        )}
                        <HybridTime dt={n.created_at} className="text-xs text-fg-dim" />
                        {n.edited_at && (
                          <span className="text-[10px] text-fg-dim italic" title={`Edited ${new Date(n.edited_at).toLocaleString()}`}>
                            (edited)
                          </span>
                        )}
                      </span>
                    </div>
                    {editingNoteId === n.id ? (
                      <div className="space-y-2">
                        <textarea
                          value={editNoteDraft}
                          onChange={(e) => setEditNoteDraft(e.target.value)}
                          rows={Math.max(3, editNoteDraft.split('\n').length)}
                          className="w-full border border-amber-300 dark:border-amber-700 rounded px-2 py-1.5 text-sm bg-bg focus:outline-none focus:ring-1 focus:ring-amber-400/40"
                          autoFocus
                        />
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => saveNoteEdit(n.id)}
                            disabled={savingNoteEdit || !editNoteDraft.trim()}
                            className="btn btn-primary btn-xs disabled:opacity-60"
                          >
                            {savingNoteEdit ? "Saving…" : "Save"}
                          </button>
                          <button
                            type="button"
                            onClick={cancelEditNote}
                            disabled={savingNoteEdit}
                            className="text-xs text-fg-muted hover:text-fg"
                          >Cancel</button>
                        </div>
                      </div>
                    ) : (
                      <MarkdownContent>{n.body}</MarkdownContent>
                    )}
                  </div>
                  );
                })}
                <div className="border-t border-border pt-3 space-y-2">
                  <MentionTextarea
                    value={noteDraft}
                    onChange={(e) => setNoteDraft(e.target.value)}
                    projectId={ticket?.project_id}
                    agentsOnly={true}
                    placeholder="Add an internal note (markdown ok, @mention project agents). Not visible to submitters or vendors."
                    rows={3}
                    className="w-full bg-surface-2 border border-border rounded px-2 py-1.5 text-sm"
                  />
                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      onClick={addNote}
                      disabled={savingNote || !noteDraft.trim()}
                      className="text-sm px-3 py-1 bg-brand text-white rounded disabled:opacity-50"
                    >
                      {savingNote ? "Saving…" : "Add note"}
                    </button>
                    <button
                      type="button"
                      onClick={noteDraftToComment}
                      disabled={!noteDraft.trim()}
                      title="Move this draft into the Comment composer instead"
                      className="ml-auto text-xs text-fg-muted hover:text-brand disabled:opacity-40"
                    >
                      Send as comment instead →
                    </button>
                  </div>
                </div>
              </div>
            )}

            {activeTab === "runbook" && canHandleNotes && (
              <div className="p-4 space-y-4">
                <TroveKbRunbookPanel
                  ticket={ticket}
                  user={user}
                  onApplyCanned={(rendered) => {
                    setCommentBody(rendered);
                    setActiveTab("comments");
                  }}
                />
                {troveKbStatus?.local_kb_enabled !== false && (
                  <RunbookPanel
                    ticket={ticket}
                    user={user}
                    projectMembers={projectMembers}
                    onApplyCanned={(rendered) => {
                      setCommentBody(rendered);
                      setActiveTab("comments");
                    }}
                  />
                )}
              </div>
            )}

            {activeTab === "attachments" && (
              <div className="p-4 space-y-4">
                {/* Drop zone */}
                {canEdit && (
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragOver(false);
                      uploadFiles(e.dataTransfer.files);
                    }}
                    className={`border-2 border-dashed rounded-lg p-6 text-center transition-colors ${
                      dragOver
                        ? "border-brand/50 bg-brand/10"
                        : "border-border-strong hover:border-border-strong"
                    }`}
                  >
                    <p className="text-sm text-fg-muted mb-2">
                      {uploading ? "Uploading…" : "Drag & drop files here, or"}
                    </p>
                    <label
                      className={`btn-secondary btn btn-sm cursor-pointer ${uploading ? "opacity-50 pointer-events-none" : ""}`}
                    >
                      Browse files
                      <input
                        type="file"
                        multiple
                        className="hidden"
                        onChange={(e) => {
                          uploadFiles(e.target.files);
                          e.target.value = "";
                        }}
                      />
                    </label>
                    <p className="text-xs text-fg-dim mt-2">
                      Any file type · 50 MB max per file
                    </p>
                  </div>
                )}

                {/* List */}
                {attachments.length === 0 ? (
                  <p className="text-sm text-fg-dim text-center py-4">
                    No attachments yet
                  </p>
                ) : (
                  <ul className="divide-y divide-border">
                    {attachments.map((a) => (
                      <li key={a.id} className="flex items-center gap-3 py-2.5">
                        {isImageAttachment(a) ? (
                          <button
                            type="button"
                            onClick={() => setLightboxAttachment(a)}
                            title="Click to preview"
                            className="block w-14 h-14 rounded border border-border hover:border-border-strong overflow-hidden bg-surface-2 flex-shrink-0 focus:outline-none focus:ring-2 focus:ring-brand/40"
                          >
                            <img
                              src={`/api/attachments/${a.id}/view`}
                              alt={a.original_name || ""}
                              loading="lazy"
                              className="w-full h-full object-cover"
                            />
                          </button>
                        ) : (
                          <span className="text-xl w-14 text-center flex-shrink-0">
                            {fileIcon(a.original_name, a.mimetype)}
                          </span>
                        )}
                        <div className="flex-1 min-w-0">
                          {isImageAttachment(a) ? (
                            <button
                              type="button"
                              onClick={() => setLightboxAttachment(a)}
                              className="text-sm font-medium text-brand hover:underline truncate block text-left w-full"
                            >
                              {a.original_name}
                            </button>
                          ) : (
                            <a
                              href={`/api/attachments/${a.id}`}
                              className="text-sm font-medium text-brand hover:underline truncate block"
                              download={a.original_name}
                            >
                              {a.original_name}
                            </a>
                          )}
                          <span className="text-xs text-fg-dim">
                            {formatBytes(a.size)} ·{" "}
                            {a.vendor_contact_id ? (
                              <span
                                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] uppercase tracking-wide ${VENDOR_PILL_CLASSES}`}
                                style={vendorPillStyle(a.vendor_company_id ?? a.vendor_contact_id)}
                                title={a.vendor_contact_name ? `${a.vendor_contact_name}${a.vendor_company_name ? ` (${a.vendor_company_name})` : ""}` : "From vendor"}
                              >
                                from {a.vendor_company_name || a.vendor_contact_name || "vendor"}
                              </span>
                            ) : (
                              a.uploaded_by_name || "Unknown"
                            )}{" "}
                            · <HybridTime dt={a.created_at} />
                            {isImageAttachment(a) && (
                              <>
                                {" · "}
                                <a
                                  href={`/api/attachments/${a.id}`}
                                  download={a.original_name}
                                  className="text-fg-muted hover:text-fg underline-offset-2 hover:underline"
                                >
                                  Download
                                </a>
                              </>
                            )}
                          </span>
                        </div>
                        {(["Admin", "Manager"].includes(user?.role) ||
                          a.user_id === user?.id) && (
                          <button
                            onClick={() => deleteAttachment(a.id)}
                            className="text-xs text-fg-dim hover:text-red-500 dark:text-red-400 transition-colors flex-shrink-0"
                          >
                            Delete
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {activeTab === "resolution" && (
              <div className="p-4">
                <KnowledgePanel
                  ticketId={ticket.id}
                  projectId={ticket.project_id}
                  canEdit={canEdit}
                  isAdmin={isAdmin}
                  ticketResolved={!!ticket.resolved_at}
                  ticketRef={ticket.internal_ref}
                  ticketExternalStatus={ticket.external_status}
                  resolutionSummary={ticket.resolution_summary}
                  onResolutionChange={async (next) => {
                    try {
                      await api.patch(`/api/tickets/${ticket.id}`, { resolution_summary: next });
                      const refreshed = await api.get(`/api/tickets/${ticket.id}`);
                      setTicket(refreshed);
                      toast.success(next ? "Resolution saved" : "Resolution cleared");
                    } catch (e) { toast.error(e.message); }
                  }}
                />
              </div>
            )}

            {activeTab === "vendor" && isAdmin && (
              <div className="p-4">
                <TicketVendorSupport
                  ticketId={ticket.id}
                  data={vendorSupport}
                  onForwarded={() => {
                    api.get(`/api/tickets/${id}/notes`).then((n) => setNotes(Array.isArray(n) ? n : [])).catch(() => {});
                    api.get(`/api/tickets/${id}/audit`).then(setAuditLog).catch(() => {});
                  }}
                />
              </div>
            )}

            {activeTab === "people" && isAdmin && (
              <div className="p-4">
                <TicketPeople ticketId={ticket.id} reloadKey={vendorContacts?.length ?? 0} />
              </div>
            )}

            {activeTab === "audit" && (
              <div className="divide-y divide-border">
                {auditLog.length === 0 && (
                  <p className="text-sm text-fg-dim text-center py-6">
                    No audit entries
                  </p>
                )}
                {auditLog.map((a) => (
                  <div key={a.id} className="px-4 py-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="text-sm">
                        <span className="font-medium text-fg">
                          {a.action.replace(/_/g, " ")}
                        </span>
                        {a.old_value && (
                          <span className="text-fg-dim"> {a.old_value}</span>
                        )}
                        {a.new_value && (
                          <span className="text-fg-muted">
                            {" "}
                            → {a.new_value}
                          </span>
                        )}
                        {a.note && (
                          <span className="text-fg-dim ml-1">({a.note})</span>
                        )}
                      </div>
                      <HybridTime dt={a.created_at} className="text-xs text-fg-dim whitespace-nowrap" />
                    </div>
                    <div className="text-xs text-fg-dim mt-0.5">
                      {a.user_name || "System"}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right: metadata panel */}
        <div className="space-y-4">
          {/* Priority (Priority & Scheduling on project-management projects) */}
          {ticket.project_management ? (
            <PriorityScheduleCard
              ticket={ticket}
              canEdit={canEdit && isAdmin}
              canPrioritize={!!projectCfg?.canManage}
              saving={saving}
              onSave={patch}
              defaultUnit={project?.estimate_default_unit || project?.org_estimate_default_unit || "days"}
              project={project}
              onWorkstreamAdded={(w) => setProject((p) => (p ? { ...p, workstreams: [...(p.workstreams || []), w] } : p))}
            />
          ) : (
          <div className="bg-surface rounded-lg border border-border shadow-sm p-4 space-y-3">
            <h2 className="text-sm font-semibold text-fg">Priority</h2>
            <dl className="space-y-3">
              <Field label="Impact">
                {editing.impact ? (
                  <select
                    value={editValues.impact}
                    onChange={(e) =>
                      setEditValues((v) => ({
                        ...v,
                        impact: Number(e.target.value),
                      }))
                    }
                    className="border border-border-strong rounded-md px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-brand/40 w-full"
                  >
                    {[1, 2, 3].map((v) => (
                      <option key={v} value={v}>
                        {IMPACT_LABELS[v]}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="flex items-center justify-between">
                    <span className="text-sm text-fg">
                      {IMPACT_LABELS[ticket.impact]}
                    </span>
                    {canEdit && (
                      <button
                        onClick={() => {
                          setEditing({ impact: true, urgency: true });
                          setEditValues({
                            impact: ticket.impact,
                            urgency: ticket.urgency,
                          });
                        }}
                        className="text-xs text-brand hover:underline"
                      >
                        Edit
                      </button>
                    )}
                  </div>
                )}
              </Field>
              <Field label="Urgency">
                {editing.urgency ? (
                  <select
                    value={editValues.urgency}
                    onChange={(e) =>
                      setEditValues((v) => ({
                        ...v,
                        urgency: Number(e.target.value),
                      }))
                    }
                    className="border border-border-strong rounded-md px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-brand/40 w-full"
                  >
                    {[1, 2, 3].map((v) => (
                      <option key={v} value={v}>
                        {URGENCY_LABELS[v]}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="text-sm text-fg">
                    {URGENCY_LABELS[ticket.urgency]}
                  </span>
                )}
              </Field>
              {(editing.impact || editing.urgency) && (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-fg-muted">Preview:</span>
                  <PriorityBadge priority={liveComputed} />
                  <button
                    onClick={() =>
                      patch({
                        impact: editValues.impact,
                        urgency: editValues.urgency,
                      })
                    }
                    disabled={saving}
                    className="btn-primary btn btn-sm ml-auto"
                  >
                    Save
                  </button>
                  <button
                    onClick={() => setEditing({})}
                    className="btn-secondary btn btn-sm"
                  >
                    ×
                  </button>
                </div>
              )}
              <Field label="Computed Priority">
                <PriorityBadge priority={ticket.computed_priority} />
              </Field>
              {isAdmin && (
                <Field label="Priority Override">
                  {editing.priority_override ? (
                    <div className="flex gap-2 items-center">
                      <select
                        value={editValues.priority_override ?? ""}
                        onChange={(e) =>
                          setEditValues((v) => ({
                            ...v,
                            priority_override:
                              e.target.value === ""
                                ? null
                                : Number(e.target.value),
                          }))
                        }
                        className="border border-border-strong rounded-md px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-brand/40"
                      >
                        <option value="">No override</option>
                        {[1, 2, 3, 4, 5].map((p) => (
                          <option key={p} value={p}>
                            P{p}
                          </option>
                        ))}
                      </select>
                      <button
                        onClick={() =>
                          patch({
                            priority_override:
                              editValues.priority_override ?? null,
                          })
                        }
                        disabled={saving}
                        className="btn-primary btn btn-sm"
                      >
                        Save
                      </button>
                      <button
                        onClick={() => setEditing({})}
                        className="btn-secondary btn btn-sm"
                      >
                        ×
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between">
                      {ticket.priority_override ? (
                        <PriorityBadge
                          priority={ticket.priority_override}
                          override={ticket.priority_override}
                          computed={ticket.computed_priority}
                        />
                      ) : (
                        <span className="text-sm text-fg-dim">None</span>
                      )}
                      <button
                        onClick={() => {
                          setEditing({ priority_override: true });
                          setEditValues({
                            priority_override: ticket.priority_override,
                          });
                        }}
                        className="text-xs text-brand hover:underline"
                      >
                        Edit
                      </button>
                    </div>
                  )}
                </Field>
              )}
              <Field label="Effective Priority">
                <PriorityBadge
                  priority={ticket.effective_priority}
                  override={ticket.priority_override}
                  computed={ticket.computed_priority}
                />
              </Field>
            </dl>
          </div>
          )}

          {/* Blocking / trailing tickets (project-management projects) */}
          {ticket.project_management && (
            <DependenciesCard
              key={depsVersion}
              ticketId={ticket.id}
              projectId={ticket.project_id}
              onChange={loadTicket}
            />
          )}

          {/* Linked asset (per-project gated) */}
          {project?.allow_asset_linking && (
            <AssetLinkCard
              ticket={ticket}
              projectId={ticket.project_id}
              canEdit={canEdit}
              onLink={async (assetId) => {
                try {
                  const updated = await api.patch(`/api/tickets/${id}`, { asset_id: assetId });
                  setTicket(updated);
                  toast.success(assetId ? "Asset linked" : "Asset unlinked");
                } catch (e) {
                  toast.error(e.message);
                }
              }}
            />
          )}

          {/* Status */}
          <div className="bg-surface rounded-lg border border-border shadow-sm p-4 space-y-3">
            <h2 className="text-sm font-semibold text-fg">Status</h2>
            <dl className="space-y-3">
              <Field label="Internal Status">
                {isAdmin && editing.internal_status ? (
                  <div className="flex gap-2">
                    {(() => {
                      const cur = statusByName(
                        statusCfg.internal,
                        ticket.internal_status,
                      );
                      const allowedIds = cur
                        ? new Set(
                            nextAllowedStatusIds(statusCfg.transitions, cur.id),
                          )
                        : null;
                      const opts = statusCfg.internal.length
                        ? statusCfg.internal.map((s) => s.name)
                        : DEFAULT_INTERNAL_STATUSES;
                      const labelFor = (name) => {
                        if (!cur || !allowedIds) return name;
                        const def = statusByName(statusCfg.internal, name);
                        if (def && def.id === cur.id) return name;
                        return def && allowedIds.has(def.id)
                          ? `→ ${name}`
                          : name;
                      };
                      return (
                        <select
                          value={editValues.internal_status}
                          onChange={(e) =>
                            setEditValues((v) => ({
                              ...v,
                              internal_status: e.target.value,
                            }))
                          }
                          className="border border-border-strong rounded-md px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-brand/40 flex-1"
                        >
                          {opts.map((s) => (
                            <option key={s} value={s}>
                              {labelFor(s)}
                            </option>
                          ))}
                        </select>
                      );
                    })()}
                    <button
                      onClick={() =>
                        patch({ internal_status: editValues.internal_status })
                      }
                      disabled={saving}
                      className="btn-primary btn btn-sm"
                    >
                      Save
                    </button>
                    <button
                      onClick={() => setEditing({})}
                      className="btn-secondary btn btn-sm"
                    >
                      ×
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <StatusBadge status={ticket.internal_status} />
                      {isAdmin && (
                        <button
                          onClick={() => {
                            setEditing({ internal_status: true });
                            setEditValues({
                              internal_status: ticket.internal_status,
                            });
                          }}
                          className="text-xs text-brand hover:underline"
                        >
                          Edit
                        </button>
                      )}
                    </div>
                    {isAdmin &&
                      (() => {
                        const cur = statusByName(
                          statusCfg.internal,
                          ticket.internal_status,
                        );
                        const next = nextInternalStatus(
                          cur,
                          statusCfg.internal,
                        );
                        if (!next) return null;
                        const blocked = !!ticket.followup_at;
                        return (
                          <button
                            onClick={() =>
                              patch({ internal_status: next.name })
                            }
                            disabled={saving || blocked}
                            title={
                              blocked
                                ? "Follow-up reminder pending — cancel it or wait for it to fire before advancing."
                                : undefined
                            }
                            className="btn-primary btn btn-sm w-full disabled:opacity-50"
                          >
                            Advance to {next.name}
                          </button>
                        );
                      })()}
                    {isAdmin &&
                      (() => {
                        const cur = statusByName(
                          statusCfg.internal,
                          ticket.internal_status,
                        );
                        if (cur?.semantic_tag !== "pending_review")
                          return null;
                        return (
                          <FollowupControl
                            ticketId={ticket.id}
                            followupAt={ticket.followup_at}
                            onChange={loadTicket}
                          />
                        );
                      })()}
                  </div>
                )}
              </Field>
              {(isAdmin || ticket.location_id) && (
                <Field label="Location">
                  <LocationField
                    ticket={ticket}
                    canEdit={isAdmin}
                    saving={saving}
                    onSave={patch}
                  />
                </Field>
              )}
              {ticket.start_at && !ticket.project_management && (
                <Field label="Start date">
                  <StartDateField ticket={ticket} canEdit={isAdmin} saving={saving} onSave={patch} />
                </Field>
              )}
              {(isAdmin || ticket.due_at) && !ticket.project_management && (
                <Field label="Due date">
                  <DueDateField ticket={ticket} canEdit={isAdmin} saving={saving} onSave={patch} />
                </Field>
              )}
              {isAdmin && (
                <Field label="Source">
                  <SourceField ticket={ticket} canEdit={isAdmin} saving={saving} onSave={patch} />
                </Field>
              )}
            </dl>
          </div>

          {/* External */}
          {ticket.project_has_external_vendor === true && (
            <div className="bg-surface rounded-lg border border-border shadow-sm p-4 space-y-3">
              <h2 className="text-sm font-semibold text-fg">External Vendor</h2>
              <dl className="space-y-3">
                <Field label="External Status">
                  {isAdmin && editing.external_status ? (
                    <div className="space-y-2">
                      {(() => {
                        const opts = statusCfg.external.length
                          ? statusCfg.external.map((s) => s.name)
                          : DEFAULT_EXTERNAL_STATUSES;
                        const cur = statusByName(
                          statusCfg.external,
                          ticket.external_status,
                        );
                        const allowedIds = cur
                          ? new Set(
                              nextAllowedStatusIds(
                                statusCfg.transitions,
                                cur.id,
                              ),
                            )
                          : null;
                        const labelFor = (name) => {
                          if (!cur || !allowedIds) return name;
                          const def = statusByName(statusCfg.external, name);
                          if (def && def.id === cur.id) return name;
                          return def && allowedIds.has(def.id)
                            ? `→ ${name}`
                            : name;
                        };
                        return (
                          <select
                            value={editValues.external_status}
                            onChange={(e) =>
                              setEditValues((v) => ({
                                ...v,
                                external_status: e.target.value,
                              }))
                            }
                            className="border border-border-strong rounded-md px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-brand/40 w-full"
                          >
                            {opts.map((s) => (
                              <option key={s} value={s}>
                                {labelFor(s)}
                              </option>
                            ))}
                          </select>
                        );
                      })()}
                      {(() => {
                        const internalCur = statusByName(
                          statusCfg.internal,
                          ticket.internal_status,
                        );
                        if (!internalCur) return null;
                        const sugg = suggestedExternalForInternal(
                          statusCfg.mappings,
                          internalCur.id,
                        );
                        if (!sugg.length) return null;
                        const names = sugg
                          .map(
                            (m) =>
                              statusCfg.external.find(
                                (s) => s.id === m.external_status_id,
                              )?.name,
                          )
                          .filter(Boolean);
                        if (!names.length) return null;
                        return (
                          <p className="text-xs text-fg-muted">
                            Suggested for {ticket.internal_status}:{" "}
                            {names.join(", ")}
                          </p>
                        );
                      })()}
                      <div className="flex gap-2">
                        <button
                          onClick={() =>
                            patch({ external_status: editValues.external_status })
                          }
                          disabled={saving}
                          className="btn-primary btn btn-sm"
                        >
                          Save
                        </button>
                        <button
                          onClick={() => setEditing({})}
                          className="btn-secondary btn btn-sm"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between">
                      <span className="text-sm text-fg">
                        {ticket.external_status}
                      </span>
                      {isAdmin && (
                        <button
                          onClick={() => {
                            setEditing({ external_status: true });
                            setEditValues({
                              external_status: ticket.external_status,
                            });
                          }}
                          className="text-xs text-brand hover:underline"
                        >
                          Edit
                        </button>
                      )}
                    </div>
                  )}
                </Field>
                <Field label="External Ticket Ref">
                  {isAdmin && editing.external_ticket_ref ? (
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={editValues.external_ticket_ref || ""}
                        onChange={(e) =>
                          setEditValues((v) => ({
                            ...v,
                            external_ticket_ref: e.target.value,
                          }))
                        }
                        className="border border-border-strong rounded-md px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-brand/40 flex-1"
                      />
                      <button
                        onClick={() =>
                          patch({
                            external_ticket_ref: editValues.external_ticket_ref,
                          })
                        }
                        disabled={saving}
                        className="btn-primary btn btn-sm"
                      >
                        Save
                      </button>
                      <button
                        onClick={() => setEditing({})}
                        className="btn-secondary btn btn-sm"
                      >
                        ×
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between">
                      <span className="text-sm text-fg">
                        {ticket.external_ticket_ref ? (
                          <ExternalRefList value={ticket.external_ticket_ref} />
                        ) : (
                          <span className="text-fg-dim">—</span>
                        )}
                      </span>
                      {isAdmin && (
                        <button
                          onClick={() => {
                            setEditing({ external_ticket_ref: true });
                            setEditValues({
                              external_ticket_ref:
                                ticket.external_ticket_ref || "",
                            });
                          }}
                          className="text-xs text-brand hover:underline"
                        >
                          Edit
                        </button>
                      )}
                    </div>
                  )}
                </Field>
                {ticket.external_updated_at && (
                  <Field label="External Updated">
                    <HybridTime dt={ticket.external_updated_at} className="text-xs text-fg-muted" />
                  </Field>
                )}
              </dl>
            </div>
          )}

          {/* Custom Fields — agent-fill panel, between Status and Blocker.
              Handlers edit inline (incl. agent-only fields); submitters see a
              read-only list with sensitive values masked. */}
          <CustomFieldsCard
            ticket={ticket}
            canEdit={isAdmin}
            onUpdated={(cfs) => setTicket((t) => ({ ...t, custom_fields: cfs }))}
            onApplyForm={isAdmin ? () => setConfirm("apply-form") : undefined}
          />

          {/* Blocker */}
          {isAdmin && (
            <div className="bg-surface rounded-lg border border-border shadow-sm p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-fg">Blocker</h2>
                {!editing.blocker && ticket.blocker_type && (
                  <button
                    onClick={() => patch({ blocker_type: null })}
                    className="text-xs text-red-500 dark:text-red-400 hover:underline"
                  >
                    Clear
                  </button>
                )}
              </div>
              {!editing.blocker && !ticket.blocker_type && (
                <div className="flex gap-2">
                  <button
                    onClick={() => {
                      setEditing({ blocker: "internal" });
                      setEditValues({ blocked_by_ticket: null });
                    }}
                    className="btn-secondary btn btn-sm"
                  >
                    + Internal Blocker
                  </button>
                  {ticket.project_has_external_vendor === true && (
                    <button
                      onClick={() => {
                        setEditing({ blocker: "mot_input" });
                        setEditValues({ internal_blocker_note: "" });
                      }}
                      className="btn-secondary btn btn-sm"
                    >
                      + Team Input
                    </button>
                  )}
                </div>
              )}
              {ticket.blocker_type === "internal" && !editing.blocker && (
                <div className="text-sm text-fg">
                  Blocked by:{" "}
                  <span className="font-medium text-red-700 dark:text-red-300">
                    {ticket.blocking_ticket_ref}
                  </span>{" "}
                  — {ticket.blocking_ticket_title}
                  <span
                    className={`ml-2 text-xs ${ticket.blocking_ticket_status === "Closed" ? "text-green-600 dark:text-green-400" : "text-red-500 dark:text-red-400"}`}
                  >
                    ({ticket.blocking_ticket_status})
                  </span>
                </div>
              )}
              {ticket.blocker_type === "mot_input" && !editing.blocker && (
                <div className="text-sm text-amber-700 dark:text-amber-300">
                  {ticket.internal_blocker_note}
                </div>
              )}
              {editing.blocker === "internal" && (
                <div className="space-y-2">
                  <input
                    type="text"
                    placeholder="Search by ref or title..."
                    value={blockingSearch}
                    onChange={(e) => {
                      setBlockingSearch(e.target.value);
                      searchBlocking(e.target.value);
                    }}
                    className="w-full border border-border-strong rounded-md px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-brand/40"
                  />
                  {blockingResults.length > 0 && (
                    <ul className="border border-border rounded-md divide-y">
                      {blockingResults.map((r) => (
                        <li key={r.id}>
                          <button
                            onClick={() => {
                              setEditValues((v) => ({
                                ...v,
                                blocked_by_ticket: r.id,
                              }));
                              setBlockingSearch(`${r.internal_ref} — ${r.title}`);
                              setBlockingResults([]);
                            }}
                            className="w-full text-left px-3 py-2 text-sm hover:bg-surface-2"
                          >
                            <span className="font-mono font-medium">
                              {r.internal_ref}
                            </span>{" "}
                            — {r.title}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="flex gap-2">
                    <button
                      onClick={() =>
                        patch({
                          blocker_type: "internal",
                          blocked_by_ticket: editValues.blocked_by_ticket,
                        })
                      }
                      disabled={saving || !editValues.blocked_by_ticket}
                      className="btn-primary btn btn-sm disabled:opacity-50"
                    >
                      Set Blocker
                    </button>
                    <button
                      onClick={() => setEditing({})}
                      className="btn-secondary btn btn-sm"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
              {editing.blocker === "mot_input" && (
                <div className="space-y-2">
                  <textarea
                    value={editValues.internal_blocker_note || ""}
                    onChange={(e) =>
                      setEditValues((v) => ({
                        ...v,
                        internal_blocker_note: e.target.value,
                      }))
                    }
                    rows={3}
                    placeholder="What needs to be provided to the external partner?"
                    className="w-full border border-border-strong rounded-md px-2 py-1 text-sm focus:outline-none focus:ring-1 focus:ring-brand/40"
                  />
                  <div className="flex gap-2">
                    <button
                      onClick={() =>
                        patch({
                          blocker_type: "mot_input",
                          internal_blocker_note: editValues.internal_blocker_note,
                        })
                      }
                      disabled={saving}
                      className="btn-primary btn btn-sm"
                    >
                      Set Blocker
                    </button>
                    <button
                      onClick={() => setEditing({})}
                      className="btn-secondary btn btn-sm"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirm === "delete"}
        title="Delete Ticket"
        message={`Permanently delete ${ticket.internal_ref}? This cannot be undone.`}
        confirmLabel="Delete"
        danger
        onConfirm={deleteTicket}
        onCancel={() => setConfirm(null)}
      />
      <MergePicker
        open={confirm === "merge"}
        anchorTicket={ticket}
        onCancel={() => setConfirm(null)}
        onConfirm={async ({ loserId, winnerId }) => {
          try {
            const r = await api.post(`/api/tickets/${loserId}/merge`, { winner_id: winnerId });
            toast.success(`${r.loser_ref} merged into ${r.winner_ref}`);
            navigate(`/tickets/${winnerId}`);
          } catch (e) { toast.error(e.message); }
          finally { setConfirm(null); }
        }}
      />
      <ApplyFormDialog
        open={confirm === "apply-form"}
        ticket={ticket}
        onCancel={() => setConfirm(null)}
        onApplied={async () => {
          setConfirm(null);
          await loadTicket();
        }}
      />
      <MoveDialog
        open={confirm === "move"}
        currentRef={ticket.internal_ref}
        currentProjectId={ticket.project_id}
        userRole={user?.role}
        onCancel={() => setConfirm(null)}
        onConfirm={async (projectId) => {
          try {
            const r = await api.post(`/api/tickets/${ticket.id}/move`, { project_id: projectId });
            toast.success(`Moved: ${r.old_ref} → ${r.new_ref}`);
            await loadTicket();
          } catch (e) { toast.error(e.message); }
          finally { setConfirm(null); }
        }}
      />

      {/* Send As modal — shown when admin/manager sends vendor email on behalf */}
      {sendAsModal && sendAsModal.mode === 'has-submitter' && createPortal(
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50">
          <div className="bg-bg border border-border rounded-xl shadow-xl p-6 w-full max-w-sm mx-4">
            <h3 className="text-sm font-semibold text-fg mb-1">Send as whom?</h3>
            <p className="text-xs text-fg-muted mb-4">
              You are not the ticket submitter. Choose which name appears on the vendor email.
            </p>
            <div className="flex flex-col gap-2">
              <button
                className="btn btn-primary btn-sm text-left"
                onClick={() => {
                  const ctx = sendAsModal;
                  setSendAsModal(null);
                  if (ctx.action === 'notify') notifyVendor('self');
                  else submitComment(null, ctx.andStatus, 'self');
                }}
              >
                Send as me — {user?.displayName || user?.email}
              </button>
              <button
                className="btn btn-ghost btn-sm text-left"
                onClick={() => {
                  const ctx = sendAsModal;
                  setSendAsModal(null);
                  if (ctx.action === 'notify') notifyVendor('submitter');
                  else submitComment(null, ctx.andStatus, 'submitter');
                }}
              >
                Send as submitter — {ticket?.submitted_by_name}
              </button>
              <button
                className="btn btn-ghost btn-sm text-fg-muted"
                onClick={() => setSendAsModal(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {/* No-submitter variant: pick a project member to either send-as
          (one-off identity on vendor email) or submit-as (backfill the
          ticket's submitted_by, useful for imported tickets). */}
      {sendAsModal && sendAsModal.mode === 'no-submitter' && createPortal(
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50">
          <div className="bg-bg border border-border rounded-xl shadow-xl p-6 w-full max-w-md mx-4">
            <h3 className="text-sm font-semibold text-fg mb-1">No submitter on this ticket</h3>
            <p className="text-xs text-fg-muted mb-4">
              Pick someone in the project so the vendor email isn't sent from the system address.
            </p>

            <div className="flex flex-col gap-4">
              <div>
                <label className="block text-xs font-medium text-fg mb-1">Send as</label>
                <p className="text-xs text-fg-dim mb-2">
                  Vendor email goes out under this person's name. Doesn't change the ticket.
                </p>
                <div className="flex gap-2">
                  <select
                    value={sendAsPick}
                    onChange={(e) => setSendAsPick(e.target.value)}
                    className="flex-1 border border-border-strong rounded px-2 py-1 text-sm bg-bg text-fg"
                  >
                    <option value="">— choose person —</option>
                    {projectMembers.map((m) => (
                      <option key={m.user_id} value={m.user_id}>
                        {m.display_name || m.email}
                      </option>
                    ))}
                  </select>
                  <button
                    className="btn btn-primary btn-sm"
                    disabled={!sendAsPick}
                    onClick={() => {
                      const ctx = sendAsModal;
                      const pick = sendAsPick;
                      setSendAsModal(null);
                      if (ctx.action === 'notify') notifyVendor(pick);
                      else submitComment(null, ctx.andStatus, pick);
                    }}
                  >
                    Send
                  </button>
                </div>
              </div>

              <div className="border-t border-border pt-4">
                <label className="block text-xs font-medium text-fg mb-1">Submit as</label>
                <p className="text-xs text-fg-dim mb-2">
                  Set this person as the ticket's original submitter, then send. Best for imported tickets.
                </p>
                <div className="flex gap-2">
                  <select
                    value={submitAsPick}
                    onChange={(e) => setSubmitAsPick(e.target.value)}
                    className="flex-1 border border-border-strong rounded px-2 py-1 text-sm bg-bg text-fg"
                  >
                    <option value="">— choose person —</option>
                    {projectMembers.map((m) => (
                      <option key={m.user_id} value={m.user_id}>
                        {m.display_name || m.email}
                      </option>
                    ))}
                  </select>
                  <button
                    className="btn btn-primary btn-sm"
                    disabled={!submitAsPick}
                    onClick={async () => {
                      const ctx = sendAsModal;
                      const pickId = Number(submitAsPick);
                      setSendAsModal(null);
                      try {
                        const updated = await api.patch(`/api/tickets/${id}`, { submitted_by: pickId });
                        setTicket(updated);
                      } catch (err) {
                        toast.error(err.message);
                        return;
                      }
                      if (ctx.action === 'notify') notifyVendor('submitter');
                      else submitComment(null, ctx.andStatus, 'submitter');
                    }}
                  >
                    Submit + send
                  </button>
                </div>
              </div>

              <button
                className="btn btn-ghost btn-sm text-fg-muted"
                onClick={() => setSendAsModal(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {lightboxAttachment && (
        <Lightbox
          attachment={lightboxAttachment}
          onClose={() => setLightboxAttachment(null)}
        />
      )}

      {labelModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => !labelModal.printing && setLabelModal(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-surface border border-border-strong rounded-lg shadow-xl w-full max-w-md p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold text-fg">Print delivery label</h2>
              <button
                onClick={() => !labelModal.printing && setLabelModal(null)}
                className="text-fg-muted hover:text-fg text-xl leading-none"
              >×</button>
            </div>

            {labelModal.loading ? (
              <div className="text-sm text-fg-dim py-6 text-center">Loading…</div>
            ) : (
              <>
                <div className="text-xs text-fg-dim">
                  Ticket{" "}
                  <span className="font-mono font-semibold text-fg">
                    {labelModal.resolved?.ticket_ref}
                  </span>
                  {labelModal.graphAvailable ? null : (
                    <span className="ml-2 text-amber-600 dark:text-amber-400">
                      · Graph lookup unavailable — fill in fields manually
                    </span>
                  )}
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-medium text-fg-muted">Consumable</label>
                    <button
                      type="button"
                      onClick={rescanLabel}
                      disabled={labelModal.rescanning || labelModal.printing}
                      title="Re-match the part from the alert tag and the current ticket title/description"
                      className="text-[11px] text-brand hover:underline disabled:opacity-50"
                    >
                      {labelModal.rescanning ? "Rescanning…" : "↻ Rescan"}
                    </button>
                  </div>
                  <select
                    value={labelModal.consumableId}
                    onChange={(e) =>
                      setLabelModal((m) => ({ ...m, consumableId: e.target.value }))
                    }
                    className="w-full bg-surface-2 border border-border rounded px-2 py-1.5 text-sm"
                  >
                    <option value="">— pick consumable —</option>
                    {labelModal.consumables.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.part_no ? `${c.part_no} — ${c.title}` : c.title}
                      </option>
                    ))}
                  </select>
                  <div className="text-[11px] mt-1">
                    {labelModal.suggestedSource === "alert_tag" ? (
                      <span className="text-emerald-600 dark:text-emerald-400">
                        Auto-matched from alert tag <code className="font-mono">part.number:{labelModal.suggestedFromTag}</code>
                      </span>
                    ) : labelModal.suggestedSource === "ticket_text" ? (
                      <span className="text-emerald-600 dark:text-emerald-400">
                        Matched <code className="font-mono">{labelModal.suggestedFromText}</code> from the ticket title/description
                      </span>
                    ) : labelModal.suggestedFromTag ? (
                      <span className="text-amber-600 dark:text-amber-400">
                        Alert tag <code className="font-mono">part.number:{labelModal.suggestedFromTag}</code> — no matching consumable. Fix the description and Rescan, or pick manually.
                      </span>
                    ) : (
                      <span className="text-amber-600 dark:text-amber-400">
                        No part auto-matched — pick a consumable, or fix the description and Rescan.
                      </span>
                    )}
                  </div>
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-medium text-fg-muted">Requestor</label>
                  <input
                    type="text"
                    value={labelModal.requestor}
                    onChange={(e) =>
                      setLabelModal((m) => ({ ...m, requestor: e.target.value }))
                    }
                    placeholder="(blank)"
                    className="w-full bg-surface-2 border border-border rounded px-2 py-1.5 text-sm"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-medium text-fg-muted">Location</label>
                  <input
                    type="text"
                    value={labelModal.location}
                    onChange={(e) =>
                      setLabelModal((m) => ({ ...m, location: e.target.value }))
                    }
                    placeholder="(blank)"
                    className="w-full bg-surface-2 border border-border rounded px-2 py-1.5 text-sm"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    onClick={() => setLabelModal(null)}
                    disabled={labelModal.printing}
                    className="btn btn-sm btn-secondary"
                  >Cancel</button>
                  <button
                    onClick={sendLabelPrint}
                    disabled={labelModal.printing || !labelModal.consumableId}
                    className="btn btn-sm btn-primary"
                  >
                    {labelModal.printing ? "Printing…" : "Print"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </PageShell>
  );
}

function MoveDialog({ open, currentRef, currentProjectId, userRole, onCancel, onConfirm }) {
  const [projects, setProjects] = React.useState([]);
  const [targetId, setTargetId] = React.useState("");
  const isPriv = ["Admin", "Manager"].includes(userRole);

  React.useEffect(() => {
    if (!open) { setTargetId(""); return; }
    api.get("/api/projects")
      .then((all) => setProjects(all.filter((p) => p.status === "active")))
      .catch(() => setProjects([]));
  }, [open]);

  if (!open) return null;
  const choices = projects.filter((p) => p.id !== currentProjectId);
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 px-4">
      <div className="bg-surface border border-border rounded-lg shadow-xl max-w-md w-full p-5">
        <h3 className="text-lg font-semibold text-fg mb-2">Move ticket</h3>
        <p className="text-sm text-fg-muted mb-3">
          Move <strong>{currentRef}</strong> to a different project. The ticket
          will be re-issued a new reference from the target project's counter.
          Vendor contacts will be detached (vendor scope is project-bound) —
          re-attach as needed after the move. Comments, attachments, audit
          history, and followers carry over.
        </p>
        {!isPriv && (
          <p className="text-xs text-amber-600 dark:text-amber-400 mb-2">
            You can only move to projects you're a member of.
          </p>
        )}
        <select
          autoFocus
          value={targetId}
          onChange={(e) => setTargetId(e.target.value)}
          className="w-full border border-border-strong rounded-md px-3 py-2 text-sm mb-4"
        >
          <option value="">Select target project…</option>
          {choices.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.prefix})
            </option>
          ))}
        </select>
        <div className="flex justify-end gap-2">
          <button onClick={onCancel} className="btn-secondary btn btn-sm">
            Cancel
          </button>
          <button
            onClick={() => targetId && onConfirm(Number(targetId))}
            disabled={!targetId}
            className="btn-primary btn btn-sm disabled:opacity-50"
          >
            Move
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}


function AssetLinkCard({ ticket, projectId, canEdit, onLink }) {
  const [editing, setEditing] = useState(false);
  const [q, setQ] = useState("");
  const [results, setResults] = useState([]);
  const [loading, setLoading] = useState(false);

  React.useEffect(() => {
    if (!editing) return;
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const r = await api.get(
          `/api/assets?project_id=${projectId}&q=${encodeURIComponent(q)}&limit=20`
        );
        setResults(r.items || []);
      } catch {
        setResults([]);
      } finally {
        setLoading(false);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [editing, q, projectId]);

  return (
    <div className="bg-surface rounded-lg border border-border shadow-sm p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-fg">Linked asset</h2>
        {canEdit && !editing && (
          <button
            onClick={() => { setEditing(true); setQ(""); }}
            className="text-xs text-brand hover:underline"
          >
            {ticket.asset_id ? "Change" : "Link"}
          </button>
        )}
      </div>
      {!editing && (
        <div className="text-sm">
          {ticket.asset_id ? (
            <div className="flex items-center justify-between gap-2">
              <a href={`/inventory`} className="text-brand hover:underline truncate">
                {ticket.asset_hostname || `#${ticket.asset_id}`}
              </a>
              {canEdit && (
                <button
                  onClick={() => onLink(null)}
                  className="text-xs text-red-600 hover:underline"
                >
                  Unlink
                </button>
              )}
            </div>
          ) : (
            <span className="text-fg-dim italic">None</span>
          )}
        </div>
      )}
      {editing && (
        <div className="space-y-2">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="hostname, serial, org…"
            autoFocus
            className="w-full border border-border-strong rounded px-2 py-1 text-sm"
          />
          <div className="max-h-56 overflow-y-auto border border-border rounded divide-y divide-border text-xs">
            {loading ? (
              <div className="p-2 text-fg-dim">Searching…</div>
            ) : results.length === 0 ? (
              <div className="p-2 text-fg-dim italic">No matches.</div>
            ) : (
              results.map((a) => (
                <button
                  key={a.id}
                  onClick={async () => { await onLink(a.id); setEditing(false); }}
                  className="w-full text-left px-2 py-1.5 hover:bg-surface-2"
                >
                  <div className="font-medium text-fg">
                    {a.hostname || <span className="italic text-fg-dim">unnamed</span>}
                  </div>
                  <div className="text-fg-dim">
                    {a.serial ? `${a.serial} · ` : ""}{a.organization || ""}
                  </div>
                </button>
              ))
            )}
          </div>
          <div className="flex justify-end">
            <button
              onClick={() => setEditing(false)}
              className="text-xs text-fg-muted hover:text-fg"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Knowledge panel — surfaces linked KB articles, top similarity-ranked
// suggestions, and the ticket's resolution summary in one place above
// the description. Driven by:
//   GET    /api/kb/tickets/:id/links
//   GET    /api/kb/tickets/:id/suggestions
//   POST   /api/kb/tickets/:id/links
//   DELETE /api/kb/tickets/:id/links/:articleId
//   PATCH  /api/tickets/:id { resolution_summary }
// Read-only for non-Admin/Manager/Tech (canEdit gates writes).
function KnowledgePanel({ ticketId, projectId, canEdit, isAdmin, ticketResolved, ticketRef, ticketExternalStatus, resolutionSummary, onResolutionChange }) {
  const [links, setLinks] = useState([]);
  const [suggestions, setSuggestions] = useState([]);
  const [picker, setPicker] = useState("");
  const [pickerHits, setPickerHits] = useState([]);
  const [resEdit, setResEdit] = useState(false);
  const [resDraft, setResDraft] = useState(resolutionSummary || "");
  const [resSaving, setResSaving] = useState(false);

  async function loadAll() {
    try { setLinks(await api.get(`/api/kb/tickets/${ticketId}/links`)); } catch { /* empty ok */ }
    try { setSuggestions(await api.get(`/api/kb/tickets/${ticketId}/suggestions?limit=5`)); } catch { setSuggestions([]); }
  }
  useEffect(() => { loadAll(); }, [ticketId]);
  useEffect(() => { setResDraft(resolutionSummary || ""); }, [resolutionSummary]);

  async function unlink(articleId) {
    try {
      await api.delete(`/api/kb/tickets/${ticketId}/links/${articleId}`);
      toast.success("Article unlinked");
      await loadAll();
    } catch (e) { toast.error(e.message); }
  }
  async function link(articleId, kind = "manual") {
    try {
      await api.post(`/api/kb/tickets/${ticketId}/links`, { article_id: articleId, kind });
      toast.success("Article linked");
      setPicker(""); setPickerHits([]);
      await loadAll();
    } catch (e) { toast.error(e.message); }
  }

  // Typeahead — searches across published articles. Server has no
  // dedicated /search endpoint yet, so we just GET tags then list a
  // small subset via project + global. Easier: piggyback on the
  // suggestions ranker by sending q via title-like body? Simplest:
  // fetch all visible KB articles once per session and filter
  // client-side. For now keep it lightweight — call suggestions with
  // a synthetic title override would require server change. Skip for
  // v1; the suggestions panel covers the 80% case.
  useEffect(() => {
    if (!picker || picker.length < 2) { setPickerHits([]); return; }
    let cancelled = false;
    (async () => {
      // Fall back to project's article list; ?q= isn't supported yet
      // server-side so we filter client-side.
      try {
        const r = await api.get(`/api/kb/projects/${projectId}/articles?status=published`);
        if (cancelled) return;
        const term = picker.toLowerCase();
        setPickerHits(
          (r || [])
            .filter((a) =>
              a.title.toLowerCase().includes(term)
              || (a.tags || []).some((t) => t.toLowerCase().includes(term))
            )
            .filter((a) => !links.find((l) => l.article_id === a.id))
            .slice(0, 8)
        );
      } catch { setPickerHits([]); }
    })();
    return () => { cancelled = true; };
  }, [picker, projectId, links]);

  async function saveResolution() {
    setResSaving(true);
    try {
      const next = resDraft.trim() || null;
      await onResolutionChange(next);
      setResEdit(false);
    } finally { setResSaving(false); }
  }

  // Close-time nudge: ticket is in a resolved/closed state but has
  // neither a resolution summary nor any KB links — soft prompt to
  // record the fix. Opt-in, not a forced modal.
  const showNudge = canEdit && ticketResolved && !resolutionSummary && links.length === 0;

  // One-click escape hatch for tickets the vendor fixed for us — no
  // internal write-up needed, but we still want the field populated so
  // the nudge stops nagging and audits show why nothing was logged.
  async function markVendorResolved() {
    try {
      await onResolutionChange("Resolved externally by vendor — no internal fix required.");
    } catch (e) { /* onResolutionChange toasts on failure */ }
  }

  const [troveKbFlags, setTroveKbFlags] = useState(null);
  useEffect(() => {
    api.get("/api/trove-kb/status").then(setTroveKbFlags).catch(() => setTroveKbFlags({ enabled: false }));
  }, []);
  async function promoteToKb(kind = "article") {
    if (!resolutionSummary || resolutionSummary.trim().length < 20) {
      toast.error("Add a resolution summary first (20+ chars).");
      return;
    }
    // Trove KB is the documentation platform: when it is on, a promotion
    // becomes an internal-only draft in the project's collection.
    if (troveKbFlags?.enabled) {
      try {
        const article = await api.post(`/api/trove-kb/tickets/${ticketId}/promote`, { kind });
        const what = kind === "runbook" ? "Draft runbook" : "Draft article";
        if (article.fallback_from) {
          toast(`${what} saved to ${article.collection_name}: Resolvd can't write to ${article.fallback_from} yet.`,
            { icon: "⚠️", duration: 8000 });
        } else {
          toast.success(`${what} created in ${article.collection_name || "Trove KB"}`);
        }
        await loadAll();
        window.location.href = article.staff_url ? article.staff_url : `/kb/article/${article.article_id}?ticket=${ticketId}`;
      } catch (e) { toast.error(e.message); }
      return;
    }
    try {
      const article = await api.post(`/api/kb/from-ticket/${ticketId}`, {});
      toast.success("KB draft created from this ticket");
      window.location.href = `/kb/${article.project_id}/${article.slug}/edit`;
    } catch (e) { toast.error(e.message); }
  }

  return (
    <div className="bg-surface border border-border rounded-lg p-3 space-y-3">
      {showNudge && (
        <div className="bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-700 rounded p-2 text-xs flex flex-wrap items-start gap-2">
          <span className="text-amber-700 dark:text-amber-300 font-medium">Record how this was fixed?</span>
          <span className="text-amber-800 dark:text-amber-200 flex-1 min-w-[180px]">
            Adding a resolution summary or linking a KB article helps the next person hit the same issue.
          </span>
          <button
            onClick={() => setResEdit(true)}
            className="text-amber-900 dark:text-amber-200 hover:underline font-medium whitespace-nowrap"
          >
            Add summary →
          </button>
          <button
            onClick={markVendorResolved}
            className="text-amber-900 dark:text-amber-200 hover:underline font-medium whitespace-nowrap"
            title="Vendor handled it — skip logging an internal fix"
          >
            Resolved by vendor →
          </button>
        </div>
      )}

      {/* Linked articles */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <div className="text-xs font-semibold text-fg uppercase tracking-wide">
            Knowledge {links.length > 0 && <span className="text-fg-muted normal-case tracking-normal font-normal">({links.length})</span>}
          </div>
        </div>
        {links.length === 0 ? (
          <div className="text-xs text-fg-dim italic">No KB articles linked.</div>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {links.map((l) => (
              <span key={l.article_id}
                className="inline-flex items-center gap-1 text-xs bg-brand/10 text-brand rounded px-2 py-1">
                <Link to={`/kb/${l.project_id}/${l.slug}`} className="hover:underline">{l.title}</Link>
                {canEdit && (
                  <button
                    onClick={() => unlink(l.article_id)}
                    className="text-brand/70 hover:text-red-600"
                    title="Unlink"
                  >×</button>
                )}
              </span>
            ))}
          </div>
        )}

        {canEdit && troveKbFlags?.local_kb_enabled !== false && (
          <div className="relative">
            <input
              type="text"
              value={picker}
              onChange={(e) => setPicker(e.target.value)}
              placeholder="Link an article by title or tag…"
              className="w-full bg-surface-2 border border-border rounded px-2 py-1 text-xs"
            />
            {pickerHits.length > 0 && (
              <div className="absolute z-20 left-0 right-0 mt-1 bg-surface border border-border rounded-md shadow-lg max-h-64 overflow-y-auto">
                {pickerHits.map((a) => (
                  <button
                    key={a.id}
                    onClick={() => link(a.id, "manual")}
                    className="w-full text-left px-3 py-2 hover:bg-surface-2 text-xs"
                  >
                    <div className="font-medium text-fg">{a.title}</div>
                    {a.tags?.length > 0 && (
                      <div className="text-[10px] text-fg-dim mt-0.5">{a.tags.join(", ")}</div>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Trove KB (company knowledge base) */}
      <TroveKbKnowledge
        ticketId={ticketId}
        canEdit={canEdit}
        onDraft={(md) => {
          setResDraft((prev) => (prev && prev.trim() ? `${prev.trim()}\n\n${md}` : md));
          setResEdit(true);
        }}
      />

      {/* Suggestions */}
      {canEdit && suggestions.length > 0 && (
        <div className="space-y-1 border-t border-border pt-2">
          <div className="text-[11px] text-fg-muted uppercase tracking-wide">Suggested</div>
          <div className="space-y-1">
            {suggestions.map((s) => (
              <div key={s.article_id} className="flex items-center gap-2 text-xs">
                <Link to={`/kb/${s.project_id}/${s.slug}`} className="text-brand hover:underline flex-1 truncate">
                  {s.title}
                </Link>
                <span className="text-fg-dim font-mono">{Number(s.sim).toFixed(2)}</span>
                <button
                  onClick={() => link(s.article_id, "suggested_accepted")}
                  className="text-[11px] px-2 py-0.5 bg-brand text-white rounded"
                >
                  Link
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Resolution summary */}
      <div className="border-t border-border pt-2 space-y-1">
        <div className="flex items-center justify-between">
          <div className="text-[11px] text-fg-muted uppercase tracking-wide">Resolution summary</div>
          <div className="flex items-center gap-2">
            {isAdmin && resolutionSummary && (troveKbFlags?.enabled ? (
              <span className="text-[11px] text-fg-muted">
                Promote to KB:{" "}
                <button
                  onClick={() => promoteToKb("article")}
                  className="text-brand hover:underline"
                  title="Draft an article: Symptom from the description, Resolution from this summary"
                >
                  Article
                </button>
                {" · "}
                <button
                  onClick={() => promoteToKb("runbook")}
                  className="text-brand hover:underline"
                  title="Draft a runbook: each paragraph or list item of this summary becomes a step"
                >
                  Runbook
                </button>
              </span>
            ) : (
              <button
                onClick={() => promoteToKb("article")}
                className="text-[11px] text-brand hover:underline"
                title="Draft a KB article seeded with this resolution + the ticket description"
              >
                Promote to KB →
              </button>
            ))}
            {canEdit && !resEdit && (
              <button
                onClick={() => setResEdit(true)}
                className="text-[11px] text-brand hover:underline"
              >
                {resolutionSummary ? "Edit" : "Add"}
              </button>
            )}
          </div>
        </div>
        {resEdit ? (
          <div className="space-y-1">
            <textarea
              value={resDraft}
              onChange={(e) => setResDraft(e.target.value)}
              placeholder="What fixed it? (markdown ok)"
              rows={4}
              className="w-full bg-surface-2 border border-border rounded px-2 py-1.5 text-xs"
            />
            <div className="flex items-center gap-2">
              <button
                onClick={saveResolution}
                disabled={resSaving}
                className="text-xs px-2 py-1 bg-brand text-white rounded disabled:opacity-50"
              >
                {resSaving ? "Saving…" : "Save"}
              </button>
              <button
                onClick={() => { setResEdit(false); setResDraft(resolutionSummary || ""); }}
                className="text-xs text-fg-muted hover:text-fg"
              >Cancel</button>
              {resolutionSummary && (
                <button
                  onClick={async () => { await onResolutionChange(null); setResEdit(false); }}
                  className="ml-auto text-xs text-red-600 hover:underline"
                >Clear</button>
              )}
            </div>
          </div>
        ) : resolutionSummary ? (
          <div className="text-xs text-fg">
            <MarkdownContent>{resolutionSummary}</MarkdownContent>
          </div>
        ) : (
          <div className="text-xs text-fg-dim italic">Not recorded yet.</div>
        )}
      </div>
    </div>
  );
}
