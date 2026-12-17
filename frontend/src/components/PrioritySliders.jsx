import React from "react";
import PriorityBadge from "./PriorityBadge";

// Priority & Scheduling sliders (project-management projects).
//
// Impact and urgency run 1–5 from "less" to "more" and together give the
// priority (same matrix as the server, services/priorityMatrix.js). The
// third slider shows that priority; dragging it sets an override, which
// greys out impact and urgency because they no longer decide anything.
// Moving impact or urgency again, or "Use impact × urgency", drops the
// override.
//
// Priority is stored 1–5 with P1 the most pressing, so on the slider
// "more" (right) is P1: position = 6 − priority.

export function priorityFromLevels(impact, urgency) {
  const sum = Number(impact) + Number(urgency);
  return Math.min(5, Math.max(1, 1 + Math.round((10 - sum) / 2)));
}

// Legacy 3-step value (1 = High) → slider level, for tickets that predate
// the sliders.
export function legacyToLevel(v) {
  return { 1: 4, 2: 3, 3: 2 }[Number(v)] || 3;
}

const LEVEL_WORDS = { 1: "Minimal", 2: "Low", 3: "Moderate", 4: "High", 5: "Critical" };

function Slider({ id, label, hint, value, onChange, dimmed, disabled, valueLabel }) {
  return (
    <div className={dimmed ? "opacity-45" : ""}>
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-sm font-medium text-fg">{label}</label>
        <span className="text-xs text-fg-muted">{valueLabel}</span>
      </div>
      <input
        id={id}
        type="range"
        min={1}
        max={5}
        step={1}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-valuetext={valueLabel}
        className="mt-1.5 w-full accent-brand disabled:cursor-not-allowed"
      />
      <div className="flex justify-between px-[3px] text-[10px] text-fg-dim" aria-hidden="true">
        {[1, 2, 3, 4, 5].map((n) => <span key={n}>{n}</span>)}
      </div>
      <div className="flex justify-between text-[10px] uppercase tracking-wide text-fg-dim" aria-hidden="true">
        <span>Less</span>
        <span>More</span>
      </div>
      {hint && <p className="mt-0.5 text-[11px] text-fg-dim">{hint}</p>}
    </div>
  );
}

export default function PrioritySliders({
  impact,
  urgency,
  override,
  onChange,
  canOverride = true,
  disabled = false,
  idPrefix = "prio",
}) {
  const computed = priorityFromLevels(impact, urgency);
  const effective = override ?? computed;
  const overridden = override != null;

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Slider
          id={`${idPrefix}-impact`}
          label="Impact"
          hint="How much does this affect the work around it?"
          value={impact}
          disabled={disabled}
          dimmed={overridden}
          valueLabel={`${impact} · ${LEVEL_WORDS[impact]}`}
          onChange={(v) => onChange({ impact_level: v, urgency_level: urgency, priority_override: null })}
        />
        <Slider
          id={`${idPrefix}-urgency`}
          label="Urgency"
          hint="How soon does it need to happen?"
          value={urgency}
          disabled={disabled}
          dimmed={overridden}
          valueLabel={`${urgency} · ${LEVEL_WORDS[urgency]}`}
          onChange={(v) => onChange({ impact_level: impact, urgency_level: v, priority_override: null })}
        />
      </div>
      <div className="rounded-md border border-border bg-surface-2/60 p-3">
        <Slider
          id={`${idPrefix}-priority`}
          label="Priority"
          value={6 - effective}
          disabled={disabled || !canOverride}
          valueLabel={overridden ? `P${effective} · set by hand` : `P${effective} · from impact × urgency`}
          onChange={(v) => {
            const p = 6 - v;
            onChange({ impact_level: impact, urgency_level: urgency, priority_override: p === computed ? null : p });
          }}
        />
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <PriorityBadge priority={effective} override={override} computed={computed} />
          {overridden ? (
            <>
              <span className="text-fg-muted">Impact and urgency aren&apos;t used while priority is set by hand.</span>
              {!disabled && (
                <button
                  type="button"
                  onClick={() => onChange({ impact_level: impact, urgency_level: urgency, priority_override: null })}
                  className="text-brand hover:underline"
                >
                  Use impact × urgency (P{computed})
                </button>
              )}
            </>
          ) : (
            canOverride && !disabled && <span className="text-fg-dim">Drag to set the priority by hand.</span>
          )}
        </div>
      </div>
    </div>
  );
}

// "Time needed" amount + unit, in business time.
export function EstimateInput({ value, unit, onChange, idPrefix = "est", disabled = false }) {
  return (
    <div className="flex gap-2">
      <input
        id={`${idPrefix}-value`}
        type="number"
        min="0"
        step="0.25"
        inputMode="decimal"
        aria-label="Time needed"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange({ value: e.target.value, unit })}
        placeholder="e.g. 3"
        className="min-w-0 flex-1 border border-border-strong rounded-md px-3 py-2 text-sm bg-surface focus:outline-none focus:ring-2 focus:ring-brand/40"
      />
      <select
        aria-label="Time needed unit"
        value={unit}
        disabled={disabled}
        onChange={(e) => onChange({ value, unit: e.target.value })}
        className="w-28 border border-border-strong rounded-md px-2 py-2 text-sm bg-surface focus:outline-none focus:ring-2 focus:ring-brand/40"
      >
        <option value="minutes">Minutes</option>
        <option value="hours">Hours</option>
        <option value="days">Days</option>
      </select>
    </div>
  );
}

export function formatEstimate(value, unit) {
  if (value == null || value === "") return null;
  const n = Number(value);
  const word = n === 1 ? unit.replace(/s$/, "") : unit;
  return `${n % 1 === 0 ? n : n.toFixed(2).replace(/0+$/, "")} business ${word}`;
}
