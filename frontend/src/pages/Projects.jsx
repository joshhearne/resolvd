import React, { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import toast from "react-hot-toast";
import { api } from "../utils/api";
import { useBranding } from "../context/BrandingContext";
import { useAuth } from "../context/AuthContext";
import PageShell from "../components/PageShell";

function StatusPill({ status }) {
  return status === "archived" ? (
    <span className="text-xs px-2 py-0.5 rounded-full bg-surface-2 text-fg-muted">
      Archived
    </span>
  ) : (
    <span className="text-xs px-2 py-0.5 rounded-full bg-green-100 dark:bg-green-950/40 text-green-700 dark:text-green-300">
      Active
    </span>
  );
}

export default function Projects() {
  const { branding } = useBranding();
  const { user } = useAuth();
  // Admins / Managers manage projects. Techs get a read-only list of the
  // projects they belong to, each opening its Plan (their own items only).
  const canManage = ["Admin", "Manager"].includes(user?.role);
  const mspMode = branding?.enable_customer_companies === true;
  const externalLabel = mspMode
    ? "This project has external contacts (vendors / customers)"
    : "This project has an external vendor";
  const externalHint = mspMode
    ? "Shows external status/reference fields and outbound contact features on tickets."
    : "(shows vendor status/ref fields on tickets)";
  const [projects, setProjects] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchParams, setSearchParams] = useSearchParams();
  const [showForm, setShowForm] = useState(searchParams.get("new") === "1");
  // "+ New → Project" in the top bar links here with ?new=1. Open the
  // form (also when already on this page) and drop the flag from the URL.
  useEffect(() => {
    if (searchParams.get("new") !== "1") return;
    setShowForm(true);
    const next = new URLSearchParams(searchParams);
    next.delete("new");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
  const [form, setForm] = useState({
    name: "",
    prefix: "",
    description: "",
    has_external_vendor: true,
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api
      .get("/api/projects")
      .then(setProjects)
      .catch(() => toast.error("Failed to load projects"))
      .finally(() => setLoading(false));
  }, []);

  function set(field, value) {
    setForm((f) => ({ ...f, [field]: value }));
    // Auto-uppercase prefix
    if (field === "prefix")
      setForm((f) => ({
        ...f,
        prefix: value.toUpperCase().replace(/[^A-Z0-9]/g, ""),
      }));
  }

  async function handleCreate(e) {
    e.preventDefault();
    if (!form.name.trim()) {
      toast.error("Name required");
      return;
    }
    if (!form.prefix.trim()) {
      toast.error("Prefix required");
      return;
    }
    setSaving(true);
    try {
      const p = await api.post("/api/projects", form);
      setProjects((prev) =>
        [...prev, p].sort((a, b) => a.name.localeCompare(b.name)),
      );
      setForm({
        name: "",
        prefix: "",
        description: "",
        has_external_vendor: true,
      });
      setShowForm(false);
      toast.success(`Project "${p.name}" created`);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function toggleArchive(proj) {
    const newStatus = proj.status === "active" ? "archived" : "active";
    try {
      const updated = await api.patch(`/api/projects/${proj.id}`, {
        status: newStatus,
      });
      setProjects((prev) =>
        prev.map((p) => (p.id === proj.id ? { ...p, ...updated } : p)),
      );
      toast.success(
        `Project ${newStatus === "archived" ? "archived" : "restored"}`,
      );
    } catch (err) {
      toast.error(err.message);
    }
  }

  async function toggleStar(proj) {
    const next = !proj.starred;
    // Optimistic flip + re-sort so starred float up immediately.
    setProjects((prev) => {
      const flipped = prev.map((p) => (p.id === proj.id ? { ...p, starred: next } : p));
      return [...flipped].sort((a, b) => {
        if (a.status !== b.status) return a.status === "active" ? -1 : 1;
        if (!!a.starred !== !!b.starred) return a.starred ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    });
    try {
      if (next) await api.put(`/api/users/me/starred-projects/${proj.id}`, {});
      else await api.delete(`/api/users/me/starred-projects/${proj.id}`);
    } catch (err) {
      toast.error(err.message || "Star toggle failed");
      // Roll back on failure.
      setProjects((prev) => prev.map((p) => (p.id === proj.id ? { ...p, starred: !next } : p)));
    }
  }

  const active = projects.filter((p) => p.status === "active");
  const archived = projects.filter((p) => p.status === "archived");

  return (
    <PageShell variant="wide" className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold text-fg">Projects</h1>
        {canManage && (
          <button
            onClick={() => setShowForm((s) => !s)}
            className="btn-primary btn btn-sm"
          >
            {showForm ? "Cancel" : "+ New Project"}
          </button>
        )}
      </div>

      {canManage && showForm && (
        <form
          onSubmit={handleCreate}
          className="bg-surface border border-border rounded-lg shadow-sm p-5 space-y-4"
        >
          <h2 className="font-medium text-fg">New Project</h2>
          <div className="grid grid-cols-3 gap-4">
            <div className="col-span-2">
              <label className="block text-sm font-medium text-fg mb-1">
                Project Name <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                value={form.name}
                onChange={(e) => set("name", e.target.value)}
                placeholder="e.g. Client Website"
                className="w-full border border-border-strong rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand/40"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-fg mb-1">
                Prefix <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                value={form.prefix}
                onChange={(e) => set("prefix", e.target.value)}
                placeholder="WEB"
                maxLength={8}
                className="w-full border border-border-strong rounded-md px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-brand/40"
              />
              <p className="text-xs text-fg-dim mt-1">
                Ticket prefix (e.g. WEB-0001)
              </p>
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-fg mb-1">
              Description
            </label>
            <input
              type="text"
              value={form.description}
              onChange={(e) => set("description", e.target.value)}
              placeholder="Brief description of this project"
              className="w-full border border-border-strong rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand/40"
            />
          </div>
          <div className="flex items-center gap-2">
            <input
              type="checkbox"
              id="has_external_vendor"
              checked={form.has_external_vendor}
              onChange={(e) => set("has_external_vendor", e.target.checked)}
              className="h-4 w-4 rounded border-border-strong text-brand focus:ring-brand/40"
            />
            <label htmlFor="has_external_vendor" className="text-sm text-fg">
              {externalLabel}
              <span className="text-fg-dim font-normal ml-1">
                {externalHint}
              </span>
            </label>
          </div>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={saving}
              className="btn-primary btn btn-sm disabled:opacity-60"
            >
              {saving ? "Creating…" : "Create Project"}
            </button>
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="btn-secondary btn btn-sm"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="text-center text-fg-dim py-12">Loading…</div>
      ) : (
        <>
          <ProjectTable canManage={canManage} projects={active} onToggleArchive={toggleArchive} onToggleStar={toggleStar} />
          {archived.length > 0 && (
            <div>
              <h2 className="text-sm font-semibold text-fg-dim uppercase tracking-wide mb-2">
                Archived
              </h2>
              <ProjectTable canManage={canManage}
                projects={archived}
                onToggleArchive={toggleArchive}
                onToggleStar={toggleStar}
              />
            </div>
          )}
          {projects.length === 0 && (
            <div className="text-center text-fg-dim py-12">
              No projects yet. Create one above.
            </div>
          )}
        </>
      )}
    </PageShell>
  );
}

function StarButton({ starred, onClick, title }) {
  // Inline SVG keeps us off any icon-pack dependency. Filled gold when
  // starred, outline-only when not. Click stops propagation so the row
  // link / archive button next to it don't fire too.
  return (
    <button
      type="button"
      onClick={(e) => { e.preventDefault(); e.stopPropagation(); onClick(); }}
      className={`p-1 rounded hover:bg-surface-2 transition-colors ${starred ? "text-amber-400" : "text-fg-dim hover:text-fg-muted"}`}
      title={title || (starred ? "Unstar" : "Star")}
      aria-label={title || (starred ? "Unstar" : "Star")}
    >
      <svg viewBox="0 0 24 24" fill={starred ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.6" className="w-4 h-4">
        <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
      </svg>
    </button>
  );
}

function ProjectTable({ projects, onToggleArchive, onToggleStar, canManage = true }) {
  if (projects.length === 0) return null;
  return (
    <div className="bg-surface border border-border rounded-lg shadow-sm overflow-hidden">
      <table className="min-w-full divide-y divide-border">
        <thead className="bg-surface-2">
          <tr>
            <th className="w-8 px-2 py-2.5"></th>
            <th className="px-4 py-2.5 text-left text-xs font-medium text-fg-muted uppercase tracking-wide">
              Project
            </th>
            <th className="px-4 py-2.5 text-left text-xs font-medium text-fg-muted uppercase tracking-wide">
              Prefix
            </th>
            <th className="px-4 py-2.5 text-left text-xs font-medium text-fg-muted uppercase tracking-wide">
              Status
            </th>
            <th className="px-4 py-2.5 text-left text-xs font-medium text-fg-muted uppercase tracking-wide">
              {canManage ? "Tickets" : "My tickets"}
            </th>
            <th className="px-4 py-2.5 text-left text-xs font-medium text-fg-muted uppercase tracking-wide">
              Members
            </th>
            <th className="px-4 py-2.5"></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {projects.map((p) => (
            <tr key={p.id} className="hover:bg-surface-2 transition-colors">
              <td className="px-2 py-3">
                <StarButton starred={!!p.starred} onClick={() => onToggleStar(p)} />
              </td>
              <td className="px-4 py-3">
                <Link
                  to={canManage ? `/projects/${p.id}` : `/projects/${p.id}/plan`}
                  className="font-medium text-brand hover:underline"
                >
                  {p.name}
                </Link>
                {p.description && (
                  <p className="text-xs text-fg-dim mt-0.5 truncate max-w-xs">
                    {p.description}
                  </p>
                )}
              </td>
              <td className="px-4 py-3">
                <span className="font-mono text-sm bg-surface-2 px-2 py-0.5 rounded">
                  {p.prefix}
                </span>
              </td>
              <td className="px-4 py-3">
                <StatusPill status={p.status} />
              </td>
              <td className="px-4 py-3 text-sm text-fg-muted">
                {p.ticket_count ?? 0}
              </td>
              <td className="px-4 py-3 text-sm text-fg-muted">
                {p.member_count ?? 0}
              </td>
              <td className="px-4 py-3 text-right space-x-2">
                <Link
                  to={`/projects/${p.id}/plan`}
                  className="text-xs text-brand hover:underline"
                >
                  Plan
                </Link>
                {canManage && (
                  <>
                    <Link
                      to={`/projects/${p.id}`}
                      className="text-xs text-brand hover:underline"
                    >
                      Manage
                    </Link>
                    <button
                      onClick={() => onToggleArchive(p)}
                      className="text-xs text-fg-dim hover:text-fg-muted"
                    >
                      {p.status === "active" ? "Archive" : "Restore"}
                    </button>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
