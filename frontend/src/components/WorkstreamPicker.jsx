import React, { useState } from "react";
import toast from "react-hot-toast";
import { api } from "../utils/api";

// Workstream picker for a project that numbers its work by workstream
// (PLAN-A001). Required: with none yet, it asks for the first one; with
// one, the parent defaults to it; with several, you choose. "New
// workstream…" adds one (a 1–2 letter code and a title) on the spot.
export const wsLabel = (w) => (w ? `${w.code} · ${w.title}` : "");

export function NewWorkstreamForm({ projectId, onCreated, onCancel, idPrefix = "ws" }) {
  const [code, setCode] = useState("");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const valid = /^[A-Z]{1,2}$/.test(code) && title.trim();

  async function add() {
    if (!valid) return;
    setBusy(true);
    try {
      const w = await api.post(`/api/projects/${projectId}/workstreams`, { code, title: title.trim() });
      toast.success(`Workstream ${w.code} added`);
      onCreated(w);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-end gap-2">
      <div>
        <label htmlFor={`${idPrefix}-code`} className="block text-xs text-fg-muted">Letter(s)</label>
        <input
          id={`${idPrefix}-code`}
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 2))}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
          placeholder="A"
          maxLength={2}
          className="w-16 border border-border-strong rounded-md px-2 py-1.5 text-sm font-mono uppercase bg-surface"
        />
      </div>
      <div className="min-w-0 flex-1">
        <label htmlFor={`${idPrefix}-title`} className="block text-xs text-fg-muted">Title</label>
        <input
          id={`${idPrefix}-title`}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }}
          placeholder="e.g. Site preparation"
          maxLength={80}
          className="w-full border border-border-strong rounded-md px-2 py-1.5 text-sm bg-surface"
        />
      </div>
      <button type="button" onClick={add} disabled={!valid || busy} className="btn-primary btn btn-sm disabled:opacity-50">
        {busy ? "Adding…" : "Add workstream"}
      </button>
      {onCancel && (
        <button type="button" onClick={onCancel} className="btn-secondary btn btn-sm">Cancel</button>
      )}
      <p className="basis-full text-[11px] text-fg-dim">
        One letter numbers up to 999 tickets (A001–A999); two letters up to 99 (AA01–AA99).
      </p>
    </div>
  );
}

export default function WorkstreamPicker({ projectId, workstreams, value, onChange, onCreated, canCreate, idPrefix = "ws" }) {
  const [adding, setAdding] = useState(false);
  const current = workstreams.find((w) => w.id === Number(value));

  if (!workstreams.length) {
    return canCreate ? (
      <div className="space-y-2">
        <p className="text-xs text-fg-muted">
          This project numbers its work by workstream. Add the first one to file this ticket.
        </p>
        <NewWorkstreamForm projectId={projectId} idPrefix={idPrefix} onCreated={(w) => { onCreated(w); onChange(w.id); }} />
      </div>
    ) : (
      <p className="text-xs text-amber-700 dark:text-amber-300">
        This project numbers its work by workstream and has none yet. Ask a project manager to add one.
      </p>
    );
  }

  return (
    <div className="space-y-2">
      <select
        id={`${idPrefix}-select`}
        required
        value={adding ? "__new" : value || ""}
        onChange={(e) => {
          if (e.target.value === "__new") { setAdding(true); return; }
          setAdding(false);
          onChange(e.target.value ? Number(e.target.value) : null);
        }}
        className="w-full border border-border-strong rounded-md px-3 py-2 text-sm bg-surface"
      >
        {workstreams.length > 1 && <option value="">Choose a workstream…</option>}
        {workstreams.map((w) => (
          <option key={w.id} value={w.id} disabled={!w.next_ref}>
            {wsLabel(w)}{w.next_ref ? "" : " (full)"}
          </option>
        ))}
        {canCreate && <option value="__new">+ New workstream…</option>}
      </select>
      {adding && (
        <NewWorkstreamForm
          projectId={projectId}
          idPrefix={idPrefix}
          onCreated={(w) => { setAdding(false); onCreated(w); onChange(w.id); }}
          onCancel={() => setAdding(false)}
        />
      )}
      {!adding && current?.next_ref && (
        <p className="text-[11px] text-fg-dim">This ticket will be numbered {current.next_ref}.</p>
      )}
    </div>
  );
}
