import React, { useEffect, useState } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import toast from "react-hot-toast";
import { api } from "../utils/api";
import { useAuth } from "../context/AuthContext";
import { useBranding } from "../context/BrandingContext";
import { useStatuses } from "../context/StatusesContext";
import { NewWorkstreamForm } from "../components/WorkstreamPicker";
import PageShell from "../components/PageShell";
import AiRewriteButton from "../components/AiRewriteButton";

const ROLES = ["Admin", "Manager", "Tech", "Submitter", "Viewer"];

function RolePill({ role }) {
  const colors = {
    Admin:
      "bg-purple-100 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300",
    Submitter: "bg-brand/15 text-brand",
    Viewer: "bg-surface-2 text-fg-muted",
  };
  return (
    <span
      className={`text-xs px-2 py-0.5 rounded-full font-medium ${colors[role] || "bg-surface-2 text-fg-muted"}`}
    >
      {role}
    </span>
  );
}

export default function ProjectDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { branding } = useBranding();
  const mspMode = branding?.enable_customer_companies === true;
  const externalLabel = mspMode
    ? "This project has external contacts (vendors / customers)"
    : "This project has an external vendor";
  const canEditProject = ["Admin", "Manager"].includes(user?.role);

  const [project, setProject] = useState(null);
  const [loading, setLoading] = useState(true);
  const [allUsers, setAllUsers] = useState([]);

  // Settings edit state
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState({
    name: "",
    description: "",
    has_external_vendor: true,
    default_assignee_id: "",
    // Tri-state strings for the UI: "" = inherit org default,
    // "true" = restrict to members, "false" = open to all users.
    restrict_followers_to_members: "",
    restrict_mentions_to_members: "",
    auto_add_new_users: false,
    ai_context_md: "",
    ai_context_enabled: true,
    allow_asset_linking: false,
    asset_company_ids: [],
    private_tickets: false,
    project_management: false,
    estimate_default_unit: "",
  });
  const [companies, setCompanies] = useState([]);
  const [savingSettings, setSavingSettings] = useState(false);

  // Add member state — bulk-capable: multi-select user picker, role
  // override applies to every selected user, with a search box and
  // select-all toggle scoped to the filtered list.
  const [addOpen, setAddOpen] = useState(false);
  const [addRoleOverride, setAddRoleOverride] = useState("");
  const [addSelected, setAddSelected] = useState(new Set());
  const [addSearch, setAddSearch] = useState("");
  const [addingSaving, setAddingSaving] = useState(false);

  // Role editing: the members grid unlocks, every row gets a role
  // override select and agent box, checked rows can be set in one go, and
  // one save sends every change.
  const [rolesEditing, setRolesEditing] = useState(false);
  const [roleDrafts, setRoleDrafts] = useState({}); // user_id -> { role_override, is_agent }
  const [roleSelected, setRoleSelected] = useState(new Set());
  const [batchRole, setBatchRole] = useState("");
  const [savingRoles, setSavingRoles] = useState(false);

  useEffect(() => {
    Promise.all([api.get(`/api/projects/${id}`), api.get("/api/users")])
      .then(([proj, users]) => {
        setProject(proj);
        setEditForm({
          name: proj.name,
          description: proj.description || "",
          has_external_vendor: proj.has_external_vendor !== false,
          default_assignee_id: proj.default_assignee_id
            ? String(proj.default_assignee_id)
            : "",
          restrict_followers_to_members:
            proj.restrict_followers_to_members === null ||
            proj.restrict_followers_to_members === undefined
              ? ""
              : proj.restrict_followers_to_members
                ? "true"
                : "false",
          restrict_mentions_to_members:
            proj.restrict_mentions_to_members === null ||
            proj.restrict_mentions_to_members === undefined
              ? ""
              : proj.restrict_mentions_to_members
                ? "true"
                : "false",
          auto_add_new_users: proj.auto_add_new_users === true,
          ai_context_md: proj.ai_context_md || "",
          ai_context_enabled: proj.ai_context_enabled !== false,
          allow_asset_linking: proj.allow_asset_linking === true,
          asset_company_ids: proj.asset_company_ids || [],
          private_tickets: proj.private_tickets === true,
          project_management: proj.project_management === true,
          estimate_default_unit: proj.estimate_default_unit || "",
          disabled_status_ids: proj.disabled_status_ids || [],
          workstreams_enabled: proj.workstreams_enabled === true,
        });
        api.get('/api/companies').then(setCompanies).catch(() => setCompanies([]));
        setAllUsers(users);
      })
      .catch(() => toast.error("Failed to load project"))
      .finally(() => setLoading(false));
  }, [id]);

  async function saveSettings(e) {
    e.preventDefault();
    if (!editForm.name.trim()) {
      toast.error("Name required");
      return;
    }
    setSavingSettings(true);
    try {
      const updated = await api.patch(`/api/projects/${id}`, {
        name: editForm.name.trim(),
        description: editForm.description.trim() || null,
        has_external_vendor: editForm.has_external_vendor,
        default_assignee_id: editForm.default_assignee_id
          ? Number(editForm.default_assignee_id)
          : null,
        restrict_followers_to_members:
          editForm.restrict_followers_to_members === ""
            ? null
            : editForm.restrict_followers_to_members === "true",
        restrict_mentions_to_members:
          editForm.restrict_mentions_to_members === ""
            ? null
            : editForm.restrict_mentions_to_members === "true",
        auto_add_new_users: editForm.auto_add_new_users,
        ai_context_md: editForm.ai_context_md || null,
        ai_context_enabled: editForm.ai_context_enabled,
        allow_asset_linking: editForm.allow_asset_linking,
        asset_company_ids: editForm.asset_company_ids,
        private_tickets: editForm.private_tickets,
        project_management: editForm.project_management,
        estimate_default_unit: editForm.estimate_default_unit || null,
        workstreams_enabled: editForm.workstreams_enabled,
        ...(user?.role === "Admin" ? { disabled_status_ids: editForm.disabled_status_ids } : {}),
      });
      setProject((p) => ({ ...p, ...updated }));
      setEditing(false);
      toast.success("Settings saved");
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSavingSettings(false);
    }
  }

  async function toggleArchive() {
    const newStatus = project.status === "active" ? "archived" : "active";
    try {
      const updated = await api.patch(`/api/projects/${id}`, {
        status: newStatus,
      });
      setProject((p) => ({ ...p, ...updated }));
      toast.success(
        newStatus === "archived" ? "Project archived" : "Project restored",
      );
    } catch (err) {
      toast.error(err.message);
    }
  }

  async function bulkAddMembers(e) {
    e.preventDefault();
    if (addSelected.size === 0) {
      toast.error("Pick at least one user");
      return;
    }
    setAddingSaving(true);
    try {
      const r = await api.post(`/api/projects/${id}/members/bulk`, {
        user_ids: Array.from(addSelected),
        role_override: addRoleOverride || null,
      });
      setProject((p) => ({ ...p, members: r.members }));
      setAddSelected(new Set());
      setAddSearch("");
      setAddRoleOverride("");
      setAddOpen(false);
      toast.success(
        r.added > 0
          ? `Added ${r.added} member${r.added !== 1 ? "s" : ""}`
          : "Already members — no new rows added"
      );
    } catch (err) {
      toast.error(err.message);
    } finally {
      setAddingSaving(false);
    }
  }

  async function removeMember(userId) {
    try {
      await api.delete(`/api/projects/${id}/members/${userId}`);
      setProject((p) => ({
        ...p,
        members: p.members.filter((m) => m.user_id !== userId),
      }));
      toast.success("Member removed");
    } catch (err) {
      toast.error(err.message);
    }
  }

  function startRoleEdit() {
    setRoleDrafts({});
    setRoleSelected(new Set());
    setBatchRole("");
    setAddOpen(false);
    setRolesEditing(true);
  }

  function cancelRoleEdit() {
    setRolesEditing(false);
    setRoleDrafts({});
    setRoleSelected(new Set());
  }

  // Current value for a row: its draft if edited, else what's saved.
  function draftOf(m) {
    const d = roleDrafts[m.user_id] || {};
    return {
      role_override: d.role_override !== undefined ? d.role_override : (m.role_override || ""),
      is_agent: d.is_agent !== undefined ? d.is_agent : !!m.is_agent,
    };
  }

  function setDraft(userIds, patch) {
    setRoleDrafts((prev) => {
      const next = { ...prev };
      for (const uid of userIds) {
        const p = { ...(next[uid] || {}), ...patch };
        // A Tech override makes the member an agent, as it does when adding.
        if (patch.role_override === "Tech" && patch.is_agent === undefined) p.is_agent = true;
        next[uid] = p;
      }
      return next;
    });
  }

  function changedMembers() {
    return (project?.members || []).flatMap((m) => {
      const d = draftOf(m);
      const change = {};
      if ((d.role_override || null) !== (m.role_override || null)) change.role_override = d.role_override || null;
      if (d.is_agent !== !!m.is_agent) change.is_agent = d.is_agent;
      return Object.keys(change).length ? [{ user_id: m.user_id, ...change }] : [];
    });
  }

  async function saveRoleEdits() {
    const changes = changedMembers();
    if (!changes.length) { cancelRoleEdit(); return; }
    setSavingRoles(true);
    try {
      const r = await api.patch(`/api/projects/${id}/members`, { changes });
      setProject((p) => ({ ...p, members: r.members }));
      cancelRoleEdit();
      toast.success(`Updated ${r.updated} member${r.updated === 1 ? "" : "s"}`);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSavingRoles(false);
    }
  }

  async function toggleAgent(userId, next) {
    try {
      await api.patch(`/api/projects/${id}/members/${userId}`, { is_agent: next });
      setProject((p) => ({
        ...p,
        members: p.members.map((m) =>
          m.user_id === userId ? { ...m, is_agent: next } : m,
        ),
      }));
    } catch (err) {
      toast.error(err.message);
    }
  }

  if (loading)
    return <div className="text-center text-fg-dim py-12">Loading…</div>;
  if (!project)
    return (
      <div className="text-center text-fg-dim py-12">Project not found.</div>
    );

  const memberUserIds = new Set((project.members || []).map((m) => m.user_id));
  const availableUsers = allUsers.filter((u) => !memberUserIds.has(u.id));

  return (
    <PageShell variant="narrow" className="space-y-6">
      {/* Breadcrumb */}
      <div className="text-sm text-fg-dim">
        <Link to="/projects" className="hover:text-brand">
          Projects
        </Link>
        <span className="mx-1.5">›</span>
        <span className="text-fg">{project.name}</span>
      </div>

      {/* Settings card */}
      <div className="bg-surface border border-border rounded-lg shadow-sm p-5">
        <div className="flex items-start justify-between mb-4">
          <div>
            <div className="flex items-center gap-2">
              <span className="font-mono text-sm bg-surface-2 px-2 py-0.5 rounded">
                {project.prefix}
              </span>
              {project.status === "archived" && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-surface-2 text-fg-muted">
                  Archived
                </span>
              )}
              {project.private_tickets && (
                <span
                  className="text-xs px-2 py-0.5 rounded-full bg-surface-2 text-fg-muted"
                  title="Agents see only tickets assigned to them"
                >
                  Private tickets
                </span>
              )}
              {project.project_management && (
                <span
                  className="text-xs px-2 py-0.5 rounded-full bg-brand/10 text-brand"
                  title="Start dates, dependencies, board and timeline"
                >
                  Project management
                </span>
              )}
            </div>
            {!editing && (
              <h1 className="text-lg font-semibold text-fg mt-1">
                {project.name}
              </h1>
            )}
            {!editing && project.description && (
              <p className="text-sm text-fg-muted mt-0.5">
                {project.description}
              </p>
            )}
          </div>
          <div className="flex gap-2">
            {project.project_management && (
              <Link
                to={`/projects/${project.id}/plan`}
                className="btn-primary btn btn-sm"
                title="Board and timeline for this project"
              >
                Plan
              </Link>
            )}
            <Link
              to={`/kb/${project.id}`}
              className="btn-secondary btn btn-sm inline-flex items-center gap-1.5"
              title="Knowledge Base for this project"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="w-3.5 h-3.5"
              >
                <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
                <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z" />
              </svg>
              KB
            </Link>
            {!editing && canEditProject && (
              <button
                onClick={() => setEditing(true)}
                className="btn-secondary btn btn-sm"
              >
                Edit
              </button>
            )}
            {canEditProject && (
              <button
                onClick={toggleArchive}
                className={`btn btn-sm ${project.status === "active" ? "btn-secondary text-amber-600 border-amber-300 dark:border-amber-900/50 hover:bg-amber-50 dark:hover:bg-amber-950/40 dark:bg-amber-950/40" : "btn-primary"}`}
              >
                {project.status === "active" ? "Archive" : "Restore"}
              </button>
            )}
          </div>
        </div>

        {editing && (
          <form onSubmit={saveSettings} className="space-y-3">
            <div>
              <label className="block text-sm font-medium text-fg mb-1">
                Project Name
              </label>
              <input
                type="text"
                value={editForm.name}
                onChange={(e) =>
                  setEditForm((f) => ({ ...f, name: e.target.value }))
                }
                className="w-full border border-border-strong rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand/40"
              />
            </div>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-sm font-medium text-fg">
                  Description
                </label>
                <AiRewriteButton
                  value={editForm.description}
                  surface="ticket_description"
                  size="xs"
                  onChange={(t) => setEditForm((f) => ({ ...f, description: t }))}
                />
              </div>
              <input
                type="text"
                value={editForm.description}
                onChange={(e) =>
                  setEditForm((f) => ({ ...f, description: e.target.value }))
                }
                className="w-full border border-border-strong rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand/40"
              />
            </div>
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                id="edit_has_vendor"
                checked={editForm.has_external_vendor}
                onChange={(e) =>
                  setEditForm((f) => ({
                    ...f,
                    has_external_vendor: e.target.checked,
                  }))
                }
                className="h-4 w-4 rounded border-border-strong text-brand focus:ring-brand/40"
              />
              <label htmlFor="edit_has_vendor" className="text-sm text-fg">
                {externalLabel}
              </label>
            </div>
            <div className="flex items-start gap-2">
              <input
                type="checkbox"
                id="edit_auto_add_new_users"
                checked={editForm.auto_add_new_users}
                onChange={(e) =>
                  setEditForm((f) => ({
                    ...f,
                    auto_add_new_users: e.target.checked,
                  }))
                }
                className="h-4 w-4 mt-0.5 rounded border-border-strong text-brand focus:ring-brand/40"
              />
              <div>
                <label htmlFor="edit_auto_add_new_users" className="text-sm text-fg">
                  Auto-add every new user to this project
                </label>
                <p className="text-[11px] text-fg-muted mt-0.5">
                  When on, every newly-activated user (SSO first login or
                  invite acceptance) is added as a member here. Useful for
                  org-wide queues like the helpdesk / incident project.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <input
                type="checkbox"
                id="edit_project_management"
                checked={editForm.project_management}
                onChange={(e) =>
                  setEditForm((f) => ({
                    ...f,
                    project_management: e.target.checked,
                  }))
                }
                className="h-4 w-4 mt-0.5 rounded border-border-strong text-brand focus:ring-brand/40"
              />
              <div>
                <label htmlFor="edit_project_management" className="text-sm text-fg">
                  Use for project management
                </label>
                <p className="text-[11px] text-fg-muted mt-0.5">
                  Run this project as planned work instead of a ticket queue.
                  Tickets get start and due dates and the time they need, can
                  block one another (work can&apos;t start until the blocking
                  ticket is complete), and the project gets a board and
                  timeline view. Response and resolution SLA timers are off
                  for this project.
                </p>
                {editForm.project_management && (
                  <label className="mt-2 flex flex-wrap items-center gap-2 text-sm text-fg">
                    Time needed is entered in
                    <select
                      value={editForm.estimate_default_unit}
                      onChange={(e) => setEditForm((f) => ({ ...f, estimate_default_unit: e.target.value }))}
                      className="border border-border-strong rounded-md px-2 py-1 text-sm bg-surface"
                    >
                      <option value="">Org default{project.org_estimate_default_unit ? ` (${project.org_estimate_default_unit})` : ""}</option>
                    <option value="minutes">Minutes</option>
                    <option value="hours">Hours</option>
                    <option value="days">Days</option>
                    </select>
                    <span className="text-[11px] text-fg-muted">by default (business time)</span>
                  </label>
                )}
                {editForm.project_management && (
                  <div className="mt-2 flex items-start gap-2">
                    <input
                      type="checkbox"
                      id="edit_workstreams_enabled"
                      checked={!!editForm.workstreams_enabled}
                      onChange={(e) => setEditForm((f) => ({ ...f, workstreams_enabled: e.target.checked }))}
                      className="h-4 w-4 mt-0.5 rounded border-border-strong text-brand focus:ring-brand/40"
                    />
                    <div>
                      <label htmlFor="edit_workstreams_enabled" className="text-sm text-fg">
                        Number work by workstream
                      </label>
                      <p className="text-[11px] text-fg-muted">
                        Group the plan into lettered workstreams (A · Site prep, B · Network…). Each new ticket
                        picks one and is numbered from it: {project.prefix}-A001 to {project.prefix}-A999, or{" "}
                        {project.prefix}-AA01 to {project.prefix}-AA99 for two letters. Tickets already filed keep
                        their numbers until they&apos;re given a workstream.
                      </p>
                    </div>
                  </div>
                )}
              </div>
            </div>
            {user?.role === "Admin" && (
              <ProjectStatusesField
                disabledIds={editForm.disabled_status_ids || []}
                usage={project.status_usage || []}
                hasVendor={editForm.has_external_vendor}
                onChange={(ids) => setEditForm((f) => ({ ...f, disabled_status_ids: ids }))}
              />
            )}
            <div className="flex items-start gap-2">
              <input
                type="checkbox"
                id="edit_private_tickets"
                checked={editForm.private_tickets}
                onChange={(e) =>
                  setEditForm((f) => ({
                    ...f,
                    private_tickets: e.target.checked,
                  }))
                }
                className="h-4 w-4 mt-0.5 rounded border-border-strong text-brand focus:ring-brand/40"
              />
              <div>
                <label htmlFor="edit_private_tickets" className="text-sm text-fg">
                  Hide tickets from other agents
                </label>
                <p className="text-[11px] text-fg-muted mt-0.5">
                  Agents see only the tickets assigned to them, plus ones
                  they submitted or follow. Admins and Managers (including
                  members with a Manager or Admin role on this project) still
                  see every ticket.
                </p>
              </div>
            </div>
            <div className="border-t border-border pt-3">
              <div className="flex items-start gap-2 mb-2">
                <input
                  type="checkbox"
                  id="edit_allow_asset_linking"
                  checked={editForm.allow_asset_linking}
                  onChange={(e) =>
                    setEditForm((f) => ({
                      ...f,
                      allow_asset_linking: e.target.checked,
                    }))
                  }
                  className="h-4 w-4 mt-0.5 rounded border-border-strong text-brand focus:ring-brand/40"
                />
                <div>
                  <label htmlFor="edit_allow_asset_linking" className="text-sm text-fg">
                    Allow tickets to link to assets
                  </label>
                  <p className="text-[11px] text-fg-muted mt-0.5">
                    When on, tickets in this project get an asset picker.
                    Restrict pickable assets by company below (empty = all
                    assets are eligible).
                  </p>
                </div>
              </div>
              {editForm.allow_asset_linking && companies.length > 0 && (
                <div className="pl-6 mb-3">
                  <div className="text-xs text-fg-muted mb-1">Allowed companies (empty = all)</div>
                  <div className="flex flex-wrap gap-1.5">
                    {companies.map((c) => {
                      const on = editForm.asset_company_ids.includes(c.id);
                      return (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => {
                            const next = new Set(editForm.asset_company_ids);
                            if (on) next.delete(c.id); else next.add(c.id);
                            setEditForm((f) => ({ ...f, asset_company_ids: Array.from(next) }));
                          }}
                          className={`px-2 py-0.5 text-xs rounded border ${on ? "bg-brand text-white border-brand" : "border-border hover:bg-surface-2"}`}
                        >
                          {c.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
            <div className="border-t border-border pt-3">
              <h3 className="text-xs font-semibold text-fg mb-1">AI rewrite context</h3>
              <p className="text-[11px] text-fg-muted mb-2">
                Admin-authored markdown that gets prepended to AI rewrite
                prompts on tickets in this project. Use it to teach the
                model your sites, integrations, and glossary so it speaks
                the project's language. Adds input tokens per call. Cap:
                8000 chars.
              </p>
              <div className="flex items-start gap-2 mb-2">
                <input
                  type="checkbox"
                  id="edit_ai_context_enabled"
                  checked={editForm.ai_context_enabled}
                  onChange={(e) =>
                    setEditForm((f) => ({
                      ...f,
                      ai_context_enabled: e.target.checked,
                    }))
                  }
                  className="h-4 w-4 mt-0.5 rounded border-border-strong text-brand focus:ring-brand/40"
                />
                <label htmlFor="edit_ai_context_enabled" className="text-sm text-fg">
                  Inject this context into AI rewrites
                  <span className="block text-[11px] text-fg-muted">
                    Off keeps the content saved but skips it on every call.
                  </span>
                </label>
              </div>
              <textarea
                value={editForm.ai_context_md}
                onChange={(e) =>
                  setEditForm((f) => ({ ...f, ai_context_md: e.target.value }))
                }
                placeholder={"# Sites\n- example.com\n\n# Integrations\n- GitHub (org: acme)\n\n# Glossary\n- \"the bot\" = our Slack notifier"}
                rows={10}
                className="w-full border border-border-strong rounded-md px-2 py-1.5 text-xs font-mono"
              />
              <p className="text-[11px] text-fg-dim mt-1">
                {editForm.ai_context_md?.length || 0} / 8000 chars
              </p>
            </div>

            <div className="border-t border-border pt-3">
              <h3 className="text-xs font-semibold text-fg mb-1">Cross-project visibility</h3>
              <p className="text-[11px] text-fg-muted mb-2">
                "Inherit" follows the org default set in Branding. Override
                here for projects that need a tighter or looser policy. Admins
                bypass these gates.
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block">
                  <span className="block text-xs text-fg mb-1">@mentions</span>
                  <select
                    value={editForm.restrict_mentions_to_members}
                    onChange={(e) =>
                      setEditForm((f) => ({
                        ...f,
                        restrict_mentions_to_members: e.target.value,
                      }))
                    }
                    className="w-full border border-border-strong rounded-md px-2 py-1.5 text-sm"
                  >
                    <option value="">Inherit org default ({project?.defaults?.mentions ? "restricted" : "open"})</option>
                    <option value="true">Restrict to project members</option>
                    <option value="false">Open to all users</option>
                  </select>
                </label>
                <label className="block">
                  <span className="block text-xs text-fg mb-1">Follower picker</span>
                  <select
                    value={editForm.restrict_followers_to_members}
                    onChange={(e) =>
                      setEditForm((f) => ({
                        ...f,
                        restrict_followers_to_members: e.target.value,
                      }))
                    }
                    className="w-full border border-border-strong rounded-md px-2 py-1.5 text-sm"
                  >
                    <option value="">Inherit org default ({project?.defaults?.followers ? "restricted" : "open"})</option>
                    <option value="true">Restrict to project members</option>
                    <option value="false">Open to all users</option>
                  </select>
                </label>
              </div>
            </div>
            <div>
              <label className="block text-xs text-fg-muted mb-1">
                Default assignee for new tickets
              </label>
              <select
                value={editForm.default_assignee_id}
                onChange={(e) =>
                  setEditForm((f) => ({
                    ...f,
                    default_assignee_id: e.target.value,
                  }))
                }
                className="w-full border border-border-strong rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand/40"
              >
                <option value="">— No default —</option>
                {allUsers
                  .filter(
                    (u) =>
                      u.status === "active" &&
                      ["Admin", "Manager", "Submitter"].includes(u.role),
                  )
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.display_name || u.email} ({u.role})
                    </option>
                  ))}
              </select>
              <p className="text-[11px] text-fg-muted mt-1">
                New tickets in this project auto-assign to this user when the
                creator doesn't pick one. Eligible: Submitter, Manager, Admin.
              </p>
            </div>
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={savingSettings}
                className="btn-primary btn btn-sm disabled:opacity-60"
              >
                {savingSettings ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="btn-secondary btn btn-sm"
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        <div className="mt-3 flex gap-4 text-sm text-fg-muted">
          <span>
            <strong className="text-fg">{project.ticket_count ?? 0}</strong>{" "}
            tickets
          </span>
          <span>
            <strong className="text-fg">
              {(project.members || []).length}
            </strong>{" "}
            members
          </span>
          <Link
            to={`/tickets?project_id=${project.id}`}
            className="text-brand hover:underline ml-auto"
          >
            View tickets →
          </Link>
        </div>
      </div>

      {project.project_management && project.workstreams_enabled && (
        <WorkstreamsCard
          project={project}
          canManage={["Admin", "Manager"].includes(user?.role)}
          onChange={(list) => setProject((p) => ({ ...p, workstreams: list }))}
        />
      )}

      {/* Members card */}
      <div className="bg-surface border border-border rounded-lg shadow-sm">
        <div className="flex items-center justify-between px-5 py-3 border-b border-border">
          <h2 className="font-medium text-fg">Members</h2>
          {!rolesEditing && (
            <div className="flex gap-2">
              {(project.members || []).length > 0 && (
                <button onClick={startRoleEdit} className="btn-secondary btn btn-sm text-xs">
                  Edit roles
                </button>
              )}
              <button
                onClick={() => setAddOpen((o) => !o)}
                className="btn-secondary btn btn-sm text-xs"
              >
                {addOpen ? "Cancel" : "+ Add Member"}
              </button>
            </div>
          )}
        </div>

        {addOpen && (() => {
          const q = addSearch.trim().toLowerCase();
          const filtered = availableUsers.filter((u) => {
            if (!q) return true;
            const hay = `${u.display_name || ""} ${u.email || ""} ${u.role || ""}`.toLowerCase();
            return hay.includes(q);
          });
          const filteredIds = filtered.map((u) => u.id);
          const allFilteredSelected = filteredIds.length > 0 &&
            filteredIds.every((id) => addSelected.has(id));
          const toggleOne = (uid) => {
            setAddSelected((prev) => {
              const next = new Set(prev);
              if (next.has(uid)) next.delete(uid); else next.add(uid);
              return next;
            });
          };
          const toggleAllFiltered = () => {
            setAddSelected((prev) => {
              const next = new Set(prev);
              if (allFilteredSelected) {
                for (const i of filteredIds) next.delete(i);
              } else {
                for (const i of filteredIds) next.add(i);
              }
              return next;
            });
          };
          return (
            <form
              onSubmit={bulkAddMembers}
              className="px-5 py-3 border-b border-border bg-surface-2 space-y-3"
            >
              <div className="flex items-center gap-3 flex-wrap">
                <input
                  type="search"
                  value={addSearch}
                  onChange={(e) => setAddSearch(e.target.value)}
                  placeholder="Search users by name, email, role…"
                  className="flex-1 min-w-48 border border-border-strong rounded px-2 py-1.5 text-sm"
                />
                <select
                  value={addRoleOverride}
                  onChange={(e) => setAddRoleOverride(e.target.value)}
                  className="border border-border-strong rounded px-2 py-1.5 text-sm"
                >
                  <option value="">Use global role</option>
                  {ROLES.map((r) => (
                    <option key={r} value={r}>Override → {r}</option>
                  ))}
                </select>
              </div>
              <div className="flex items-center gap-3 text-xs">
                <label className="inline-flex items-center gap-1 text-fg">
                  <input
                    type="checkbox"
                    checked={allFilteredSelected}
                    onChange={toggleAllFiltered}
                    disabled={filteredIds.length === 0}
                  />
                  Select all{q ? ` (${filteredIds.length} matching)` : ""}
                </label>
                <span className="text-fg-muted">
                  {addSelected.size} selected
                </span>
                {addSelected.size > 0 && (
                  <button
                    type="button"
                    onClick={() => setAddSelected(new Set())}
                    className="text-fg-muted hover:text-fg"
                  >
                    Clear
                  </button>
                )}
              </div>
              <div className="border border-border rounded max-h-72 overflow-y-auto bg-bg">
                {filtered.length === 0 ? (
                  <div className="px-3 py-4 text-xs text-fg-muted">
                    {q ? "No matches." : "Every active user is already a member."}
                  </div>
                ) : (
                  <ul className="divide-y divide-border">
                    {filtered.map((u) => (
                      <li key={u.id}>
                        <label className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-surface-2">
                          <input
                            type="checkbox"
                            checked={addSelected.has(u.id)}
                            onChange={() => toggleOne(u.id)}
                          />
                          <span className="flex-1 truncate">
                            {u.display_name || u.email}
                            <span className="text-fg-muted text-xs ml-2">{u.email}</span>
                          </span>
                          <span className="text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-surface-2 text-fg-muted">
                            {u.role}
                          </span>
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="submit"
                  disabled={addingSaving || addSelected.size === 0}
                  className="btn-primary btn btn-sm disabled:opacity-60"
                >
                  {addingSaving
                    ? "Adding…"
                    : `Add ${addSelected.size || ""} member${addSelected.size === 1 ? "" : "s"}`}
                </button>
              </div>
            </form>
          );
        })()}

        {(project.members || []).length === 0 ? (
          <p className="text-sm text-fg-dim px-5 py-4">
            No members yet. All Admins have implicit access.
          </p>
        ) : (
          <>
          {rolesEditing && (() => {
            const ids = [...roleSelected];
            return (
              <div className="flex flex-wrap items-center gap-2 px-5 py-3 border-b border-border bg-brand/5 text-xs">
                <span className="font-medium text-fg">
                  {ids.length ? `${ids.length} selected` : "Tick members to change several at once"}
                </span>
                <label htmlFor="batch-role" className="sr-only">Project override for selected members</label>
                <select
                  id="batch-role"
                  value={batchRole}
                  onChange={(e) => setBatchRole(e.target.value)}
                  disabled={!ids.length}
                  className="border border-border-strong rounded px-1.5 py-1 text-xs bg-surface disabled:opacity-50"
                >
                  <option value="">None (use global)</option>
                  {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
                <button
                  type="button"
                  disabled={!ids.length}
                  onClick={() => setDraft(ids, { role_override: batchRole })}
                  className="btn-secondary btn btn-sm text-xs disabled:opacity-50"
                >
                  Set override
                </button>
                <button
                  type="button"
                  disabled={!ids.length}
                  onClick={() => setDraft(ids, { is_agent: true })}
                  className="btn-secondary btn btn-sm text-xs disabled:opacity-50"
                >
                  Make agents
                </button>
                <button
                  type="button"
                  disabled={!ids.length}
                  onClick={() => setDraft(ids, { is_agent: false })}
                  className="btn-secondary btn btn-sm text-xs disabled:opacity-50"
                >
                  Not agents
                </button>
              </div>
            );
          })()}
          <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-border">
            <thead className="bg-surface-2">
              <tr>
                {rolesEditing && (
                  <th className="pl-5 py-2 w-8">
                    <input
                      type="checkbox"
                      aria-label="Select all members"
                      checked={roleSelected.size > 0 && roleSelected.size === (project.members || []).length}
                      ref={(el) => { if (el) el.indeterminate = roleSelected.size > 0 && roleSelected.size < (project.members || []).length; }}
                      onChange={(e) => setRoleSelected(e.target.checked ? new Set((project.members || []).map((m) => m.user_id)) : new Set())}
                    />
                  </th>
                )}
                <th className="px-5 py-2 text-left text-xs font-medium text-fg-muted uppercase tracking-wide">
                  User
                </th>
                <th className="px-5 py-2 text-left text-xs font-medium text-fg-muted uppercase tracking-wide">
                  Global Role
                </th>
                <th className="px-5 py-2 text-left text-xs font-medium text-fg-muted uppercase tracking-wide">
                  Project Override
                </th>
                <th className="px-5 py-2 text-left text-xs font-medium text-fg-muted uppercase tracking-wide">
                  Effective
                </th>
                <th
                  className="px-5 py-2 text-left text-xs font-medium text-fg-muted uppercase tracking-wide"
                  title="Eligible for ticket assignment within this project"
                >
                  Agent
                </th>
                <th className="px-5 py-2"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {(project.members || []).map((m) => {
                const d = rolesEditing ? draftOf(m) : { role_override: m.role_override || "", is_agent: !!m.is_agent };
                const changed = rolesEditing && ((d.role_override || null) !== (m.role_override || null) || d.is_agent !== !!m.is_agent);
                return (
                <tr key={m.user_id} className={changed ? "bg-amber-500/10" : "hover:bg-surface-2"}>
                  {rolesEditing && (
                    <td className="pl-5 py-3">
                      <input
                        type="checkbox"
                        aria-label={`Select ${m.display_name}`}
                        checked={roleSelected.has(m.user_id)}
                        onChange={(e) => setRoleSelected((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(m.user_id); else next.delete(m.user_id);
                          return next;
                        })}
                      />
                    </td>
                  )}
                  <td className="px-5 py-3">
                    <div className="text-sm font-medium text-fg">
                      {m.display_name}
                    </div>
                    <div className="text-xs text-fg-dim">{m.email}</div>
                  </td>
                  <td className="px-5 py-3">
                    <RolePill role={m.global_role} />
                  </td>
                  <td className="px-5 py-3">
                    {rolesEditing ? (
                      <select
                        value={d.role_override}
                        onChange={(e) => setDraft([m.user_id], { role_override: e.target.value })}
                        aria-label={`Project override for ${m.display_name}`}
                        className="border border-border-strong rounded px-1.5 py-1 text-xs bg-surface focus:outline-none focus:ring-1 focus:ring-brand/40"
                      >
                        <option value="">None (use global)</option>
                        {ROLES.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                    ) : m.role_override ? (
                      <RolePill role={m.role_override} />
                    ) : (
                      <span className="text-xs text-fg-dim">—</span>
                    )}
                  </td>
                  <td className="px-5 py-3">
                    <RolePill role={d.role_override || m.global_role} />
                  </td>
                  <td className="px-5 py-3">
                    <input
                      type="checkbox"
                      checked={d.is_agent}
                      onChange={(e) => rolesEditing
                        ? setDraft([m.user_id], { is_agent: e.target.checked })
                        : toggleAgent(m.user_id, e.target.checked)}
                      aria-label={`Agent: ${m.display_name}`}
                      title="Eligible for ticket assignment within this project"
                    />
                  </td>
                  <td className="px-5 py-3 text-right">
                    {!rolesEditing && (
                      <button
                        onClick={() => removeMember(m.user_id)}
                        className="text-xs text-fg-dim hover:text-red-500 transition-colors"
                      >
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          {rolesEditing && (() => {
            const n = changedMembers().length;
            return (
              <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-3 border-t border-border">
                <span className="mr-auto text-xs text-fg-muted">
                  {n ? `${n} member${n === 1 ? "" : "s"} changed` : "No changes yet"}
                </span>
                <button onClick={cancelRoleEdit} disabled={savingRoles} className="btn-secondary btn btn-sm">
                  Cancel
                </button>
                <button onClick={saveRoleEdits} disabled={savingRoles || !n} className="btn-primary btn btn-sm disabled:opacity-50">
                  {savingRoles ? "Saving…" : `Save changes${n ? ` (${n})` : ""}`}
                </button>
              </div>
            );
          })()}
          </>
        )}
      </div>

      {project.status === "archived" && user?.role === "Admin" && (
        <DeleteProjectCard project={project} onDeleted={() => navigate("/projects")} />
      )}
    </PageShell>
  );
}

// Admin-only, archived projects only. Shows what goes with the project
// and asks for its prefix before deleting everything for good.
function DeleteProjectCard({ project, onDeleted }) {
  const [open, setOpen] = useState(false);
  const [counts, setCounts] = useState(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);

  async function start() {
    setOpen(true);
    setTyped("");
    setCounts(null);
    try {
      setCounts((await api.get(`/api/projects/${project.id}/purge`)).counts);
    } catch (e) {
      toast.error(e.message);
    }
  }

  async function confirmDelete() {
    setBusy(true);
    try {
      await api.post(`/api/projects/${project.id}/purge`, { confirm: typed });
      toast.success(`${project.prefix} deleted`);
      onDeleted();
    } catch (e) {
      toast.error(e.message);
      setBusy(false);
    }
  }

  const n = (k, one, many) => (counts?.[k] ? `${counts[k]} ${counts[k] === 1 ? one : many}` : null);
  const lines = counts ? [
    n("tickets", "ticket", "tickets"),
    n("comments", "comment", "comments"),
    n("attachments", "attachment (files are deleted too)", "attachments (files are deleted too)"),
    n("time_entries", "time entry", "time entries"),
    n("kb_articles", "knowledge base article", "knowledge base articles"),
    n("companies", "project-scoped company", "project-scoped companies"),
    n("members", "membership", "memberships"),
  ].filter(Boolean) : [];
  const matches = typed.trim().toUpperCase() === project.prefix.toUpperCase();

  return (
    <div className="bg-surface border border-red-500/40 rounded-lg shadow-sm p-5 space-y-3">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="font-semibold text-red-700 dark:text-red-300">Delete project permanently</h2>
          <p className="text-sm text-fg-muted mt-0.5">
            Removes this project and every ticket in it, with their history. This can't be undone.
          </p>
        </div>
        {!open && (
          <button type="button" onClick={start} className="btn btn-sm bg-red-600 text-white hover:bg-red-700">
            Delete project…
          </button>
        )}
      </div>
      {open && (
        <div className="space-y-3 border-t border-border pt-3">
          {!counts ? (
            <p className="text-sm text-fg-dim">Counting what will be deleted…</p>
          ) : (
            <>
              <p className="text-sm text-fg">This will permanently delete:</p>
              <ul className="list-disc pl-5 text-sm text-fg">
                {lines.length ? lines.map((l) => <li key={l}>{l}</li>) : <li>The project (it has no tickets)</li>}
                <li>Its forms, custom fields, schedules, SLA and assignment rules</li>
              </ul>
              <p className="text-xs text-fg-muted">
                Tickets in other projects that were blocked by one of these lose that link. Export anything you need first.
              </p>
              <label className="block text-sm text-fg">
                Type <span className="font-mono font-semibold">{project.prefix}</span> to confirm
                <input
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  autoFocus
                  className="mt-1 block w-48 border border-border-strong rounded-md px-3 py-1.5 text-sm font-mono bg-surface"
                />
              </label>
              <div className="flex gap-2">
                <button type="button" onClick={() => setOpen(false)} className="btn btn-secondary btn-sm">Cancel</button>
                <button
                  type="button"
                  onClick={confirmDelete}
                  disabled={!matches || busy}
                  className="btn btn-sm bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
                >
                  {busy ? "Deleting…" : `Delete ${project.prefix} and ${counts.tickets} ticket${counts.tickets === 1 ? "" : "s"}`}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// Admin: turn off statuses this project doesn't use. Starting statuses stay
// on; external statuses only matter when the project uses an external vendor.
function ProjectStatusesField({ disabledIds, usage, hasVendor, onChange }) {
  const { internal = [], external = [] } = useStatuses();
  const off = new Set(disabledIds);
  const countFor = (kind, name) => usage.find((u) => u.kind === kind && u.name === name)?.n || 0;
  const toggle = (id, on) => {
    const next = new Set(off);
    if (on) next.delete(id); else next.add(id);
    onChange([...next]);
  };
  const group = (kind, title, list) => {
    const terminals = list.filter((s) => s.is_terminal);
    return (
      <fieldset className="min-w-0">
        <legend className="text-xs font-semibold uppercase tracking-wide text-fg-dim">{title}</legend>
        <ul className="mt-1.5 space-y-1">
          {list.map((s) => {
            const on = !off.has(s.id);
            const n = countFor(kind, s.name);
            // Last closing status left on can't be turned off.
            const lastClosing = s.is_terminal && on && terminals.filter((t) => !off.has(t.id)).length === 1;
            const locked = s.is_initial || lastClosing;
            return (
              <li key={s.id} className="flex flex-wrap items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  id={`status_on_${s.id}`}
                  checked={on}
                  disabled={locked}
                  onChange={(e) => toggle(s.id, e.target.checked)}
                  className="h-4 w-4 rounded border-border-strong text-brand focus:ring-brand/40 disabled:opacity-60"
                />
                <label htmlFor={`status_on_${s.id}`} className={on ? "text-fg" : "text-fg-dim line-through"}>
                  <span className="mr-1.5 inline-block h-2 w-2 rounded-full align-middle" style={{ background: s.color }} />
                  {s.name}
                </label>
                {s.is_initial && <span className="text-[11px] text-fg-dim">starting status, always on</span>}
                {!s.is_initial && lastClosing && <span className="text-[11px] text-fg-dim">last closing status, stays on</span>}
                {!on && n > 0 && (
                  <span className="text-[11px] text-amber-700 dark:text-amber-300">
                    {n} ticket{n === 1 ? "" : "s"} still in it (they keep it until moved)
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </fieldset>
    );
  };
  return (
    <div className="rounded-md border border-border p-3 space-y-3">
      <div>
        <p className="text-sm font-medium text-fg">Statuses used in this project</p>
        <p className="text-[11px] text-fg-muted mt-0.5">
          Untick statuses this project doesn&apos;t need. They&apos;re hidden from the status pickers, board and bulk
          updates here, and can&apos;t be picked. Rules that move tickets on their own (reply handling, auto-close)
          still use their configured statuses.
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {group("internal", "Internal", internal)}
        {hasVendor ? (
          group("external", "External vendor", external)
        ) : (
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-fg-dim">External vendor</p>
            <p className="mt-1.5 text-xs text-fg-muted">
              Off: this project doesn&apos;t use an external vendor, so external statuses aren&apos;t shown. Tick the
              external vendor setting above to use them.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

// Workstreams of a project that numbers its work by workstream: add,
// rename, and delete empty ones. The letter can't change once issued.
function WorkstreamsCard({ project, canManage, onChange }) {
  const list = project.workstreams || [];
  const [renaming, setRenaming] = useState(null); // { id, title }
  const [adding, setAdding] = useState(false);

  async function rename() {
    try {
      onChange(await api.patch(`/api/projects/${project.id}/workstreams/${renaming.id}`, { title: renaming.title }));
      setRenaming(null);
      toast.success("Workstream renamed");
    } catch (e) {
      toast.error(e.message);
    }
  }
  async function remove(w) {
    if (!window.confirm(`Delete workstream ${w.code} · ${w.title}?`)) return;
    try {
      onChange(await api.delete(`/api/projects/${project.id}/workstreams/${w.id}`));
      toast.success("Workstream deleted");
    } catch (e) {
      toast.error(e.message);
    }
  }

  return (
    <div className="bg-surface border border-border rounded-lg shadow-sm">
      <div className="flex items-center justify-between px-5 py-3 border-b border-border">
        <h2 className="font-medium text-fg">Workstreams</h2>
        {!adding && (
          <button onClick={() => setAdding(true)} className="btn-secondary btn btn-sm text-xs">+ Add workstream</button>
        )}
      </div>
      {adding && (
        <div className="px-5 py-3 border-b border-border bg-surface-2/40">
          <NewWorkstreamForm
            projectId={project.id}
            idPrefix="card-ws"
            onCreated={(w) => { onChange([...list, w].sort((a, b) => a.code.length - b.code.length || a.code.localeCompare(b.code))); setAdding(false); }}
            onCancel={() => setAdding(false)}
          />
        </div>
      )}
      {list.length === 0 ? (
        <p className="px-5 py-4 text-sm text-fg-dim">No workstreams yet. Add the first one, or add one while filing a ticket.</p>
      ) : (
        <ul className="divide-y divide-border">
          {list.map((w) => (
            <li key={w.id} className="flex flex-wrap items-center gap-3 px-5 py-2.5">
              <span className="w-10 font-mono text-sm font-semibold text-fg">{w.code}</span>
              {renaming?.id === w.id ? (
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  <label htmlFor={`ws-rename-${w.id}`} className="sr-only">Title for {w.code}</label>
                  <input
                    id={`ws-rename-${w.id}`}
                    value={renaming.title}
                    maxLength={80}
                    onChange={(e) => setRenaming({ ...renaming, title: e.target.value })}
                    onKeyDown={(e) => { if (e.key === "Enter") rename(); if (e.key === "Escape") setRenaming(null); }}
                    className="min-w-0 flex-1 border border-border-strong rounded px-2 py-1 text-sm bg-surface"
                  />
                  <button onClick={rename} className="text-xs text-brand hover:underline">Save</button>
                  <button onClick={() => setRenaming(null)} className="text-xs text-fg-dim">Cancel</button>
                </span>
              ) : (
                <span className="min-w-0 flex-1 text-sm text-fg">{w.title}</span>
              )}
              <span className="text-xs text-fg-muted">
                {w.ticket_count} ticket{w.ticket_count === 1 ? "" : "s"} · {w.next_ref ? `next ${w.next_ref}` : "full"}
              </span>
              {canManage && renaming?.id !== w.id && (
                <span className="flex gap-3">
                  <button onClick={() => setRenaming({ id: w.id, title: w.title })} className="text-xs text-brand hover:underline">Rename</button>
                  {w.ticket_count === 0 && (
                    <button onClick={() => remove(w)} className="text-xs text-fg-dim hover:text-red-500">Delete</button>
                  )}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
