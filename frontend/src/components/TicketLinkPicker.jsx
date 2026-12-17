import React, { useEffect, useId, useRef, useState } from "react";
import { api } from "../utils/api";

// Search-as-you-type picker for linking a ticket to another in the same
// project (dependencies). Empty input lists the most recent tickets, so
// "the one I just made" is one click away; typing matches ref or title.
// Enter picks the highlighted row, or links the typed ref as-is.

function fmt(d) {
  return d ? new Date(d).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : null;
}

export default function TicketLinkPicker({ ticketId, onPick, onCancel, busy, label }) {
  const [q, setQ] = useState("");
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const seq = useRef(0);

  useEffect(() => {
    const n = ++seq.current;
    setLoading(true);
    const t = setTimeout(() => {
      api.get(`/api/tickets/${ticketId}/dependency-candidates?q=${encodeURIComponent(q.trim())}`)
        .then((r) => { if (n === seq.current) { setItems(r || []); setActive(0); } })
        .catch(() => { if (n === seq.current) setItems([]); })
        .finally(() => { if (n === seq.current) setLoading(false); });
    }, q ? 200 : 0);
    return () => clearTimeout(t);
  }, [q, ticketId]);

  function pick(item) {
    if (busy) return;
    if (item) onPick({ id: item.id, ref: item.ref });
    else if (q.trim()) onPick({ ref: q.trim() });
  }

  return (
    <div className="mt-2">
      <div className="flex gap-2">
        <input
          autoFocus
          role="combobox"
          aria-expanded={items.length > 0}
          aria-controls={listId}
          aria-activedescendant={items[active] ? `${listId}-${items[active].id}` : undefined}
          aria-label={label}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(a + 1, items.length - 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
            else if (e.key === "Enter") { e.preventDefault(); pick(items[active]); }
            else if (e.key === "Escape") { e.preventDefault(); onCancel(); }
          }}
          placeholder="Search by ref or title"
          className="min-w-0 flex-1 border border-border-strong rounded-md px-2 py-1 text-sm bg-surface"
        />
        <button type="button" onClick={onCancel} className="btn-secondary btn btn-sm" aria-label="Cancel">×</button>
      </div>
      <ul
        id={listId}
        role="listbox"
        className="mt-1 max-h-60 overflow-y-auto rounded-md border border-border bg-surface shadow-sm"
      >
        {!q && items.length > 0 && (
          <li className="px-2 pt-1.5 text-[10px] font-semibold uppercase tracking-wide text-fg-dim" role="presentation">
            Recent in this project
          </li>
        )}
        {items.map((it, i) => (
          <li
            key={it.id}
            id={`${listId}-${it.id}`}
            role="option"
            aria-selected={i === active}
            onMouseEnter={() => setActive(i)}
            onMouseDown={(e) => { e.preventDefault(); pick(it); }}
            className={`flex cursor-pointer items-center gap-2 px-2 py-1.5 text-sm ${i === active ? "bg-brand/10" : ""}`}
          >
            <span className={`h-2 w-2 shrink-0 rounded-full ${it.complete ? "bg-green-500" : "bg-amber-500"}`} aria-hidden="true" />
            <span className="shrink-0 font-mono text-xs text-brand">{it.ref}</span>
            <span className="min-w-0 flex-1 truncate text-fg">{it.title}</span>
            {(it.start_at || it.due_at) && (
              <span className="shrink-0 text-[11px] text-fg-muted">
                {fmt(it.start_at)}{it.start_at && it.due_at ? " – " : ""}{it.due_at ? fmt(it.due_at) : ""}
              </span>
            )}
          </li>
        ))}
        {!loading && items.length === 0 && (
          <li className="px-2 py-2 text-xs text-fg-dim" role="presentation">
            {q ? "No matching tickets in this project." : "No other tickets in this project yet."}
          </li>
        )}
        {loading && items.length === 0 && (
          <li className="px-2 py-2 text-xs text-fg-dim" role="presentation">Searching…</li>
        )}
      </ul>
    </div>
  );
}
