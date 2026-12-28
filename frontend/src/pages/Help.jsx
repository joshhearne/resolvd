import { useState } from "react";
import { useAuth } from "../context/AuthContext";
import PageShell from "../components/PageShell";
import HelpScreenshot from "../components/HelpScreenshot";

// ── Constants ─────────────────────────────────────────────────────────────────

const ALL_ROLES = ["Admin", "Manager", "Tech", "Submitter", "Viewer", "Support"];
const PRIV = ["Admin", "Manager"];
const HANDLER = ["Admin", "Manager", "Tech"];

const ROLE_COLOR = {
  Admin:     "bg-purple-100 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300 border-purple-300 dark:border-purple-800",
  Manager:   "bg-blue-100 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border-blue-300 dark:border-blue-800",
  Tech:      "bg-sky-100 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border-sky-300 dark:border-sky-800",
  Submitter: "bg-green-100 dark:bg-green-950/40 text-green-700 dark:text-green-300 border-green-300 dark:border-green-800",
  Viewer:    "bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-gray-600",
  Support:   "bg-amber-100 dark:bg-amber-950/40 text-amber-700 dark:text-amber-400 border-amber-300 dark:border-amber-800",
};

// ── Role pill ─────────────────────────────────────────────────────────────────

function RolePill({ role }) {
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold border ${ROLE_COLOR[role] || "bg-surface-2 text-fg border-border"}`}>
      {role}
    </span>
  );
}

// ── Access banners ────────────────────────────────────────────────────────────

function FullAccess() {
  return (
    <div className="flex items-center gap-2 text-xs text-green-700 dark:text-green-400 bg-green-50 dark:bg-green-950/30 border border-green-200 dark:border-green-900/50 rounded-md px-3 py-2 mb-4">
      <span className="text-base">✓</span>
      Your role has full access to this section.
    </div>
  );
}

function PartialAccess({ note }) {
  return (
    <div className="flex items-start gap-2 text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/50 rounded-md px-3 py-2 mb-4">
      <span className="text-base mt-0.5">⚠</span>
      <span>{note}</span>
    </div>
  );
}

function NoAccess({ note }) {
  return (
    <div className="flex items-start gap-2 text-xs text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 rounded-md px-3 py-2 mb-4">
      <span className="text-base mt-0.5">✕</span>
      <span>{note}</span>
    </div>
  );
}

function OverrideNote() {
  return (
    <p className="text-xs text-fg-muted italic mt-3 border-t border-border pt-3">
      Exception: if an Admin assigned you a role override on a specific project (e.g. Manager), you gain elevated permissions within that project only — your global role is unchanged elsewhere.
    </p>
  );
}

// ── Feature row ───────────────────────────────────────────────────────────────

// roles: array of role names, or the string "all"
function Feature({ name, roles, note }) {
  const isAll = roles === "all" ||
    (Array.isArray(roles) && ALL_ROLES.every(r => roles.includes(r)));

  return (
    <div className="flex items-start justify-between gap-3 py-2 border-b border-border last:border-0">
      <div className="flex-1 min-w-0">
        <span className="text-sm text-fg font-medium">{name}</span>
        {note && <p className="text-xs text-fg-muted mt-0.5 break-words">{note}</p>}
      </div>
      <div className="flex flex-col sm:flex-row sm:flex-wrap items-end sm:items-center gap-1 flex-shrink-0 sm:justify-end">
        {isAll
          ? <span className="text-xs text-fg-muted italic whitespace-nowrap">All roles</span>
          : (Array.isArray(roles) ? roles : [roles]).map(r => <RolePill key={r} role={r} />)
        }
      </div>
    </div>
  );
}

// ── Sections ──────────────────────────────────────────────────────────────────

function SectionOverview({ role }) {
  return (
    <div className="space-y-4">
      <p className="text-sm text-fg leading-relaxed">
        Internal issue-tracking system for managing requests, vendor communications, and support workflows.
        Access and capabilities depend on your global role, which may be further adjusted per-project by an Admin.
      </p>

      <h3 className="text-sm font-semibold text-fg">Role Summary</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-xs border-collapse">
          <thead>
            <tr className="bg-surface-2">
              <th className="border border-border px-3 py-2 text-left font-semibold text-fg">Role</th>
              <th className="border border-border px-3 py-2 text-left font-semibold text-fg">Description</th>
            </tr>
          </thead>
          <tbody>
            {[
              ["Admin",     "Full system access including user management, encryption, and all admin settings."],
              ["Manager",   "Full ticket and project access; most admin settings. Cannot manage users or encryption."],
              ["Tech",      "Handler tier (v0.7.0). Edit any ticket in their projects, manage inventory assets, edit Knowledge Base articles, post handler-only notes, receive escalation pages. No org-config access."],
              ["Submitter", "Can submit tickets, comment, and view their own submissions plus tickets they follow. Sees a personal dashboard instead of the team dashboard. A project role override (e.g. Tech) or agent flag opens that one project's full board."],
              ["Viewer",    "Read-only access to tickets. Cannot submit, comment, or take any action."],
              ["Support",   "Read-only access gated by a time-limited grant issued by an Admin. Every access is audit-logged."],
            ].map(([r, desc]) => (
              <tr key={r} className="hover:bg-surface-2/50">
                <td className="border border-border px-3 py-2 align-top"><RolePill role={r} /></td>
                <td className="border border-border px-3 py-2 text-fg-muted">{desc}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h3 className="text-sm font-semibold text-fg pt-1">Capability Matrix</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-xs border-collapse">
          <thead>
            <tr className="bg-surface-2">
              <th className="border border-border px-3 py-2 text-left font-semibold text-fg">Capability</th>
              {["Admin","Manager","Tech","Submitter","Viewer","Support"].map(r => (
                <th key={r} className="border border-border px-2 py-2 text-center font-semibold text-fg">{r}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[
              ["View tickets",              "✓","✓","✓","✓ (own)","✓","✓ (grant)"],
              ["Submit tickets",            "✓","✓","✓","✓","✗","✗"],
              ["Comment",                   "✓","✓","✓","✓","✗","✗"],
              ["Internal notes (handler)",  "✓","✓","✓","✗","✗","✗"],
              ["Change status",             "✓","✓","✓","✗","✗","✗"],
              ["Assign tickets",            "✓","✓","✓","✗","✗","✗"],
              ["Edit Knowledge Base",       "✓","✓","✓","✗","✗","✗"],
              ["Manage inventory assets",   "✓","✓","✓","✗","✗","✗"],
              ["Track time on tickets",     "✓","✓","✓","✗","✗","✗"],
              ["Approve billable time",     "✓","✓","✗","✗","✗","✗"],
              ["Log maintenance",           "✓","✓","✓","✗","✗","✗"],
              ["Edit status pages",         "✓","✓","✗","✗","✗","✗"],
              ["Vendor contact management", "✓","✓","✗","✗","✗","✗"],
              ["Send vendor emails",        "✓","✓","✗","✗","✗","✗"],
              ["Manage projects",           "✓","✓","✗","✗","✗","✗"],
              ["Admin panel",               "✓","partial","✗","✗","✗","✗"],
              ["User management",           "✓","✗","✗","✗","✗","✗"],
              ["Encryption settings",       "✓","✗","✗","✗","✗","✗"],
            ].map(([cap, ...vals]) => (
              <tr key={cap} className="hover:bg-surface-2/50">
                <td className="border border-border px-3 py-1.5 text-fg">{cap}</td>
                {vals.map((v, i) => (
                  <td key={i} className={`border border-border px-2 py-1.5 text-center ${
                    v.startsWith("✓") ? "text-green-600 dark:text-green-400" :
                    v === "✗" ? "text-red-500 dark:text-red-400" :
                    "text-amber-600 dark:text-amber-400"
                  }`}>{v}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="bg-surface-2 border border-border rounded-lg p-3 text-xs text-fg-muted space-y-1">
        <p className="font-semibold text-fg">Project-level role overrides</p>
        <p>
          An Admin can assign a <em>role_override</em> to any user on a specific project (e.g. give a Submitter Tech-level access within one project).
          The override only applies to that project — your global role is unchanged elsewhere.
          Valid project override roles: Admin, Manager, Tech, Submitter, Viewer.
        </p>
        <p>
          A separate <em>Agent</em> flag on each project member controls ticket assignability and access to handler-only features
          (Notes, escalation rotation, agent-mentions). Setting the override to Tech auto-ticks Agent; you can untick it afterwards
          if a Tech-level member should not receive assignments on this project.
        </p>
      </div>

      <div className="bg-surface-2 border border-border rounded-lg p-3 text-xs text-fg-muted space-y-1">
        <p className="font-semibold text-fg">Submitters see their own tickets (v0.11.0)</p>
        <p>
          A Submitter sees tickets they submitted plus tickets they follow, and lands on <em>My Dashboard</em>:
          My open tickets, Waiting on me, Resolved / closed, Following (open), My submissions, Following, and recent
          updates on their tickets. No team-wide counts or SLA analytics. The ticket list has My submissions and
          Following toggles instead of Mine.
        </p>
      </div>

      {role === "Admin" && (
        <div className="bg-surface-2 border border-border rounded-lg p-3 text-xs text-fg-muted space-y-1">
          <p className="font-semibold text-fg">Check what a role sees: View as (v0.11.0)</p>
          <p>
            Admin → Users → a user's row menu → <em>View as this user</em> shows Resolvd exactly as that user sees it.
            Use <em>Release</em> on the bar at the bottom of the screen to switch back. Works for active non-Admin users;
            see Admin Panel for the limits.
          </p>
        </div>
      )}

      <div className="bg-surface-2 border border-border rounded-lg p-3 text-xs text-fg-muted space-y-1">
        <p className="font-semibold text-fg">Support role &amp; JIT access</p>
        <p>
          Support users cannot access any ticket data until an Admin issues a time-limited access grant via Admin → Support.
          Every view is recorded in the audit log. Grants expire automatically; Admins can revoke them early.
        </p>
      </div>
    </div>
  );
}

function SectionDashboard({ role }) {
  return (
    <div className="space-y-4">
      {["Viewer","Support"].includes(role)
        ? <PartialAccess note="You can view the dashboard but most widgets show data you have read-only access to." />
        : <FullAccess />
      }
      <p className="text-sm text-fg leading-relaxed">
        The Dashboard is your home screen — a live grid of status tiles, priority distribution chart,
        SLA card, Active alerts widget, My tasks card, Time-in-status report, plus Recent Activity and Pending Review.
        (v0.10.0) Every number on the page is a link: status tiles, priority bars, MTD breach cards, and the SLA
        cards each open the ticket list pre-filtered to exactly that set.
      </p>
      <HelpScreenshot src="/help/dashboard-overview.png?v=2" alt="Dashboard with status tiles, priority distribution, SLA card, and active alerts widget" />

      <h3 className="text-sm font-semibold text-fg pt-1">Global filters (v0.7.0)</h3>
      <p className="text-sm text-fg leading-relaxed">
        A single <b>Filters</b> button at the top-right opens a modal that drives <em>every</em> module on the page.
        Date range (7 / 30 / 60 / 90 / 180 / 365 / all-time), projects multi-select, internal-status multi-select.
        Selection persists across reloads. Active filters render as chips above the modules with × quick-clear
        and a Reset link. Replaces the old per-module date pickers.
      </p>

      <div className="space-y-0">
        <Feature name="Status tiles (Open / In Progress / etc.)" roles="all" note="(v0.10.0) Tiles are buckets, not 1:1 statuses — In Progress also counts Acknowledged; Awaiting Input adds On Hold + External Escalation; Flagged for Review adds Reopened; Closed adds Resolved. Ticket-list presets use the same sets." />
        <Feature name="Clickable drill-downs" roles="all" note="(v0.10.0) Priority bars, MTD breach cards, and SLA cards link to the ticket list with ?active=1 / ?sla=open|breached|mtd_response|mtd_resolve so the number and the list always agree." />
        <Feature name="My tasks card" roles="all" note="(v0.10.0) Overdue / Due today / Tomorrow from your personal tasks, with an inline complete checkbox. See Schedules + Tasks." />
        <Feature name="Vendor wait — per-vendor breakdown" roles={HANDLER} note="(v0.10.0) Hover the Vendor wait stat for each vendor's share; a pulsing dot marks vendors with a ticket currently paused on them." />
        <Feature name="Priority distribution bar chart" roles="all" />
        <Feature name="SLA — Month to date card" roles="all" note="MTD breach counts, currently breached, open w/ SLA clock, per-project breakdown. (v0.10.0) Live counts exclude closed legacy tickets and no longer double-count a ticket owing both response and resolve. (v0.11.0) Adds ticket lists with owner: Breached now, Due soon, Paused right now, Late this month. See SLA tracker." />
        <Feature name="My Dashboard (Submitters)" roles={["Submitter"]} note="(v0.11.0) Submitters get their own dashboard instead of the team view: their open tickets, tickets waiting on them, resolved / closed, tickets they follow, and recent updates on their tickets." />
        <Feature name="Active alerts widget" roles={HANDLER} note="Top 8 firing alerts from configured monitoring sources." />
        <Feature name="Time-in-status report" roles="all" note="Total + average + entry count per status, sourced from status_change audit." />
        <Feature name="Recent activity feed" roles="all" />
        <Feature name="Pending Review tile" roles={HANDLER} note="Tickets waiting on a handler review before close. Bypasses the dashboard status filter." />
        <Feature name="Global filter modal" roles="all" note="Date range, projects, statuses — applies to every module on the page." />
        <Feature name="Filter persistence" roles="all" note="Selection survives reload via localStorage.resolvd.dashboardFilters.v1." />
      </div>
      <div className="bg-surface-2 border border-border rounded-lg p-3 text-xs text-fg-muted space-y-1">
        <p className="font-semibold text-fg">Project scope intersection</p>
        <p>
          Submitter / Viewer requested <code>project_id</code> filters are intersected with their
          <code>project_members</code> set on the server — they can never widen past their access tier.
          Admin / Manager see everything by default.
        </p>
      </div>
    </div>
  );
}

function SectionTicketList({ role }) {
  const isHandler = HANDLER.includes(role);
  return (
    <div className="space-y-4">
      {isHandler
        ? <FullAccess />
        : role === "Submitter"
          ? <PartialAccess note="You can view tickets you submitted. Tickets in projects you're not a member of won't appear." />
          : <PartialAccess note="Read-only. You can view tickets you have access to but cannot take actions." />
      }
      <p className="text-sm text-fg leading-relaxed">
        The ticket list landing page is filter-driven (v0.7.0). The sidebar is your <b>Recently opened</b>
        history; the header is your filter surface. Default view: active (not Closed) · last 60 days · sort
        priority P1 → P5.
      </p>
      <HelpScreenshot src="/help/ticket-list-filters.png" alt="Ticket list with Mine quick-toggle, Filters modal button, breadcrumb chip summary, and Recently opened rail" />

      <h3 className="text-sm font-semibold text-fg pt-1">Header surface</h3>
      <div className="space-y-0">
        <Feature name="Mine quick-toggle" roles="all" note="One-click filter to tickets assigned to you, across every project + priority. Server resolves the `me` sentinel — saved-view URLs stay user-portable." />
        <Feature name="Filters modal" roles="all" note="Date range, projects multi, statuses multi, priorities multi, plus toggles: Mine / Active only / Flagged / Has fix / No fix. Sort selector for priority / updated / created." />
        <Feature name="Breadcrumb chip summary" roles="all" note="Plain-English line above the table describing the active filter set (e.g. 'Active · last 60d · all projects · P1/P2 reset')." />
        <Feature name="Saved views dropdown" roles="all" note="Save current filter set under a name, recall + delete from the dropdown." />
        <Feature name="Search by title / ref" roles="all" />
        <Feature name="+ New Ticket" roles={["Admin","Manager","Tech","Submitter"]} />
        <Feature name="Column picker" roles="all" note="Toggle ref / title / priority / internal / external / vendor ref / alert ref / blocker / flagged / updated columns. Per-user preference." />
        <Feature name="Bulk Edit (status / assignee / project)" roles={["Admin"]} note="Select up to 500 rows, change fields in one action. Per-ticket transaction so one failure doesn't roll back the batch." />
        <Feature name="Bulk reply (same comment to many tickets)" roles={HANDLER} note="Mirror of bulk-status flow. Each post goes through the regular comment pipeline — @mentions resolve, follower notifications fire." />
      </div>

      <h3 className="text-sm font-semibold text-fg pt-1">Recently opened rail</h3>
      <p className="text-sm text-fg leading-relaxed">
        The left rail is a per-user log of the last 20 tickets you opened, deduped by id. Populated on row
        click <em>and</em> on ticket-detail mount, so deep-links from email or dashboard also fill the history.
        On mobile it lives behind a hamburger drawer.
      </p>

      <h3 className="text-sm font-semibold text-fg pt-1">URL deep-link presets</h3>
      <p className="text-sm text-fg leading-relaxed">
        Dashboard tiles + email links still work — <code>?preset=open|in_progress|awaiting_mot|pending_review|flagged|closed|mine|sla_breached</code> overlays the matching filter set once, then the URL param is stripped so subsequent filter changes don't re-overlay.
      </p>

      {!isHandler && <OverrideNote />}
    </div>
  );
}

function SectionNewTicket({ role }) {
  const canSubmit = ["Admin","Manager","Tech","Submitter"].includes(role);
  return (
    <div className="space-y-4">
      {canSubmit
        ? <FullAccess />
        : <NoAccess note="Your role cannot submit tickets. Viewer and Support roles have read-only access." />
      }
      {canSubmit && <>
        <p className="text-sm text-fg leading-relaxed">
          Submit a new ticket via <strong>+ New Ticket</strong> in the nav or the global <strong>New</strong> menu in the header. Title, description, impact, and urgency are the required inputs — the system computes a priority score automatically.
          (v0.10.0) Projects with custom forms add a <strong>Category → Form</strong> picker; the form decides which custom fields appear and which are required. See the Forms + Fields section.
        </p>
        <HelpScreenshot src="/help/new-ticket-form.png?v=3" alt="New ticket form with project picker, title, description, attachment dropzone, and impact / urgency selects" />
        <div className="space-y-0">
          <Feature name="Submit ticket" roles={["Admin","Manager","Tech","Submitter"]} />
          <Feature name="Markdown in description" roles={["Admin","Manager","Tech","Submitter"]} note="Full GFM: bold, italic, code blocks, lists, tables." />
          <Feature name="Set impact / urgency" roles={["Admin","Manager","Tech","Submitter"]} note="Determines computed priority P1–P5." />
          <Feature name="Attach files on creation" roles={["Admin","Manager","Tech","Submitter"]} />
          <Feature name="Duplicate detection" roles={["Admin","Manager","Tech","Submitter"]} note="System warns if a similar open ticket already exists." />
          <Feature name="Select project" roles={HANDLER} note="Submitters are scoped to projects they belong to." />
          <Feature name="Assign to a user" roles={PRIV} note="The Assignee picker on New Ticket lists the project's agents (plus Admins, Managers and Techs). Project members with an Admin or Manager role override get it too. Techs can only take the ticket themselves; Submitters cannot set the assignee at creation." />
          <Feature name="File on behalf of someone" roles={PRIV} note="The submitter list only shows active members of the chosen project. Project members with an Admin or Manager role override can file on behalf too." />
          <Feature name="Pick a category + form" roles={["Admin","Manager","Tech","Submitter"]} note="(v0.10.0) Only shown when the project has forms. The category's default form is pre-selected. Agent-only fields stay hidden from the submitter; sensitive fields are masked once saved." />
          <Feature name="Deep-linkable new-ticket URLs" roles={["Admin","Manager","Tech","Submitter"]} note="(v0.10.0) /tickets/new/<project-prefix>/<category-slug>/<form-slug>?<field-slug>=<value> pre-selects the form and pre-fills fields. Admin → Forms has a shareable-link builder." />
          <Feature name="Computed fields" roles="all" note="(v0.10.0) Formula fields (e.g. a UPN derived from first + last name + domain) are evaluated on create — nothing to type." />
        </div>
        <OverrideNote />
      </>}
    </div>
  );
}

function SectionTicketDetail({ role }) {
  const isPriv = PRIV.includes(role);
  const canComment = ["Admin","Manager","Tech","Submitter"].includes(role);
  return (
    <div className="space-y-4">
      {isPriv
        ? <FullAccess />
        : canComment
          ? <PartialAccess note="You can view and comment. Status changes, vendor actions, and several fields are Admin/Manager only." />
          : <PartialAccess note="Read-only access. You can view tickets and comments but cannot post or take actions." />
      }
      <HelpScreenshot src="/help/ticket-detail-comments.png?v=2" alt="Ticket detail comment area with markdown composer, attach + canned-response controls, and a thread of vendor + internal comments" />

      <h3 className="text-sm font-semibold text-fg">Tabs (v0.7.0)</h3>
      <p className="text-sm text-fg leading-relaxed">
        Ticket detail is tabbed. <b>Comments</b> + the metadata sidebar are visible to anyone with access.
        <b> Notes</b> (handler-only — see the Notes section), <b>Runbook</b> (handler-only, see Knowledge Base),
        and <b>Resolution</b> appear for handlers (Admin / Manager / Tech globally, or anyone with a handler
        role override / Agent flag on the ticket's project).
        <b> Activity</b> shows the audit log. Knowledge-base suggestions surface on the Resolution tab (local KB) and
        in the Trove KB block (when the integration is on) when an article matches the ticket title.
      </p>

      <h3 className="text-sm font-semibold text-fg">Comments</h3>
      <div className="space-y-0">
        <Feature name="Read comments" roles="all" />
        <Feature name="Post a comment" roles={["Admin","Manager","Tech","Submitter"]} note="Supports markdown and @mentions." />
        <Feature name="@mention a user" roles={["Admin","Manager","Tech","Submitter"]} note="Dropdown scoped to project members. Triggers in-app and email notification." />
        <Feature name="Attach files to comment" roles={["Admin","Manager","Tech","Submitter"]} />
        <Feature name="Preview image attachments inline" roles="all" note="Image attachments render as thumbnails on the comment and Attachments tab. Click to open a fullscreen lightbox (Esc / click outside / × to close, Download button bottom-right)." />
        <Feature name="Vendor reply attachments" roles="all" note="Files attached to inbound vendor replies (subject [PREFIX-N]) are persisted to the ticket and linked to the reply comment, same as user-uploaded files. Vendor-attached files inherit the per-vendor pill color: image thumbs get a colored border, file pills get the full vendor color, and the Attachments tab shows a 'from VendorName' tag matching the comment header. Submitter-only inbound replies (matched via the admin queue) follow the same path." />
        <Feature name="Comment signature" roles="all" note="Optional sign-off appended to your comments, configured at Account Settings → Preferences → Comment signature. Markdown supported, 2000 char cap. Scope: vendor-visible comments only (default — keeps internal threads clean) or all comments. Separated from the body by a single blank line. Empty signature is a no-op even if the toggle is on." />
      </div>

      <HelpScreenshot src="/help/ticket-detail-image-lightbox.png" alt="Fullscreen image lightbox over a ticket — filename label top-left, Download button bottom-right, close × top-right" caption="Click any image attachment to open it fullscreen." />

      <HelpScreenshot src="/help/ticket-detail-edit-comment.png" alt="A comment in edit mode — textarea with the existing body, Save / Cancel buttons, hint text explaining AI provenance is cleared and vendor outbound is not re-sent" caption="Author / handler can edit a posted comment in-place." />

      <div className="space-y-0">
        <Feature name="Mark comment vendor-visible" roles={HANDLER} note="(v0.9.0) Any project handler can share a comment with the attached vendor contacts — same gate as Notes. Previously Admin / Manager only." />
        <Feature name="Insert canned response" roles={["Admin","Manager","Tech","Submitter"]} note="📋 popover next to the composer. Tags like {ticket.ref}, {submitter.firstName} render server-side at insert time." />
        <Feature name="Post & <any status>" roles={HANDLER} note="(v0.10.0) The Post & menu lists every internal status the ticket can transition to, including custom ones, and falls back to the full list when no transitions are configured. Admins curate it per status via the Post & menu toggle in Admin → Statuses." />
        <Feature name="Scope with knowledge (brief)" roles={HANDLER} note="(v0.10.0) Button on the composer assembles what the user reported, what the team said, your draft, project context, and matched Trove KB articles into a reviewable brief. Builds without AI by default; rewrite with AI when AI Assist allows it. Admin-managed noise rules keep SLA notices, moves, merges, and auto-replies out." />
        <Feature name="Insert KB link" roles={HANDLER} note="Button under the comment box. Search Trove KB and local articles, open the document in a new tab, then narrow the link: a page number (PDFs, digits only) and/or a search term to highlight. PDFs link to the original file with #page=N&search=term (Trove KB serves imported PDFs at /original; local articles use their attached PDF); web articles get a #:~:text= highlight. Insert writes a markdown link titled with the article name. Internal articles are flagged because the submitter can't open them." />
        <Feature name="Target KB links (AI)" roles={HANDLER} note="Appears when your reply (or the brief's Reply) contains KB links. Pick which links to refine and add context per link; AI points each one at the exact page and phrase, optionally rewriting a procedure as numbered steps with a link per step. The AI never writes URLs: the server reads the real document (PDFs page by page), verifies every page and phrase, corrects a wrong page to where the phrase is, drops anything it can't find, and unlinks any link that wasn't in your reply." />
        <Feature name="PDF links in knowledge briefs" roles={HANDLER} note="Matched Trove KB articles that were imported from a PDF link to the PDF itself. Each included article has optional Page / Search term fields, so Build writes narrowed links." />
        <Feature name="Source PDF on local KB articles" roles={HANDLER} note="KB editor → Source PDF: attach, replace or remove a PDF (e.g. a vendor manual). It shows on the article page and makes the article linkable as a PDF with page and search anchors. Stored like ticket attachments (encrypted at rest in standard mode); readable by anyone who can read the article." />
        <Feature name="Show original email" roles={HANDLER} note="(v0.10.0) Inbound descriptions and comments keep the stripped source (signature, quoted history, M365 banners) behind a lazy-fetched toggle." />
        <Feature name="Edit a posted comment" roles={["Admin","Manager","Tech","Submitter"]} note="Author can edit own; Admin / Manager can edit anyone's. System comments and inbound vendor replies are locked. The Edit action only appears on the most recent non-system comment — once anyone posts a reply, the prior comment is frozen (post a follow-up correction instead). Editing clears AI provenance and is audited as comment_edited. The '(edited)' indicator only appears once a non-author has either viewed the original in the UI or been fanned out to via email — quick edits before anyone sees the comment stay silent. Vendor outbound is not re-sent." />
        <Feature name="Mute / delete comments" roles={PRIV} note="Muting hides vendor replies without deleting." />
      </div>

      <HelpScreenshot src="/help/ticket-detail-meta.png?v=2" alt="Ticket detail metadata panel — internal + external status, priority, assignee, followers, vendor contacts, blockers, and follow-up reminders" />
      <h3 className="text-sm font-semibold text-fg">Status &amp; Fields</h3>
      <div className="space-y-0">
        <Feature name="View status and all metadata" roles="all" />
        <Feature name="Edit title and description" roles={["Admin","Manager","Tech","Submitter"]} note="Submitters can only edit tickets they submitted." />
        <Feature name="Edit impact / urgency" roles={["Admin","Manager","Tech","Submitter"]} />
        <Feature name="Change internal status" roles={HANDLER} />
        <Feature name="One-click advance status" roles={HANDLER} note="Advances to the next logical status in the workflow." />
        <Feature name="Change external / vendor status" roles={HANDLER} />
        <Feature name="Priority override" roles={HANDLER} note="Manually pin priority regardless of computed score." />
        <Feature name="Assign ticket" roles={HANDLER} note="(v0.10.0) Inline picker on the ticket header: assign to me, change, clear. Pool matches the project's assignment-policy pool." />
        <Feature name="Custom Fields card" roles={HANDLER} note="(v0.10.0) Form fields captured at create plus agent-only fields handlers fill in. Per-field or save-all. Sensitive values are revealed only to the handler editing them." />
        <Feature name="Trove KB block (when enabled)" roles="all" note="(v0.10.0) Linked articles (title + collection snapshotted), title-based suggestions from the project's mapped collection, search-to-link, and a Resolution draft built from matched passages + runbook steps. Internal articles are visible to project handlers only." />
        <Feature name="Time tracker" roles={HANDLER} note="(v0.11.0) When time tracking is on, a timer bar sits under Follow in the ticket header: start / pause / resume, Log work with a required note (private by default), and Log & <status> to log and move the ticket at once. See Time + Billing." />
        <Feature name="External status advances on vendor ref" roles="all" note="(v0.11.0) The first time a vendor ticket ref is saved on a ticket still in the initial external status (e.g. Unacknowledged), the external status moves to its next transition (or Acknowledged). A Mirror mapping carries the internal status along when transitions allow. Choosing an external status yourself in the same save wins. Admins can turn this off under Admin → Statuses → Workflow automation." />
        <Feature name="Vendor-reply auto-status" roles="all" note="(v0.10.0) On externally-engaged tickets an inbound vendor ack moves the external status to In Progress; a 'completed / resolved' reply moves external to Resolved and internal to Pending Review. Internal status is otherwise untouched so the ticket stays on your queue." />
        <Feature name="Print consumable delivery label" roles={HANDLER} note="(v0.10.0) Pick a consumable from the ticket (auto-matched from the alert tag or ticket text; ↻ Rescan re-runs the match). First print allocates one unit and logs the movement; reprints don't decrement. Refused at zero stock with a restock prompt." />
        <Feature name="Set blocker" roles={HANDLER} note="Block on another ticket or flag as awaiting team input." />
        <Feature name="Auto-resume on inbound reply" roles="all" note="A ticket in an `awaiting_input` status automatically transitions to `in_progress` when any inbound email reply lands on it (vendor reply or matched inbound queue entry). Audited as status_change_auto. (v0.10.0) Out-of-office auto-replies are excluded: they land as muted comments with no status change or fanout." />
        <Feature name="[REF] reply routing" roles="all" note="(v0.10.0) Any inbound mail carrying the ticket reference ([ACME-0042]) — vendor contact or internal participant — is appended to that ticket. An admin-set staleness threshold decides when an old ref falls through to a new ticket instead. Settings under Admin → Statuses." />
        <Feature name="Schedule follow-up reminder" roles={HANDLER} />
        <Feature name="Link asset (Inventory)" roles={HANDLER} note="Surfaces the asset hostname in place of an opaque id and feeds cross-project history on the asset detail page." />
        <Feature name="Resolution summary" roles={HANDLER} note="One-line summary captured at close time. Drives the 'Fix applied' ticket-list filter together with linked KB articles." />
      </div>

      <h3 className="text-sm font-semibold text-fg">Vendor &amp; Contacts</h3>
      <div className="space-y-0">
        <Feature name="View attached vendor contacts" roles={HANDLER} />
        <Feature name="Attach / detach contacts" roles={HANDLER} />
        <Feature name="Notify vendor manually" roles={HANDLER} note="Sends a new-ticket or status email to all attached contacts." />
        <Feature name="Auto-mute vendor replies toggle" roles={PRIV} />
      </div>

      <h3 className="text-sm font-semibold text-fg">Followers, Merge &amp; Move</h3>
      <div className="space-y-0">
        <Feature name="Follow / unfollow ticket" roles={["Admin","Manager","Tech","Submitter"]} note="Followers receive email on new comments." />
        <Feature name="Manage followers (add/remove others)" roles={HANDLER} />
        <Feature name="CC followers when creating a ticket" roles="all" note="The New Ticket form has a CC / Followers picker. CC'd users are added as followers and get an 'Added as a follower' notification (its own row in the notifications matrix; also fires when an agent adds a follower from the ticket page). When the project restricts followers to members, only project members (and Admins) can be picked; Admin filers can CC anyone. You (and the submitter, when filing on behalf) appear as automatic follower chips; remove a chip to leave that person off." />
        <Feature name="Apply / change form on an existing ticket" roles={HANDLER} note="Apply form… (ticket header, or the Request type card on tickets filed without one) converts a ticket to a request type. Pick project → category → form and optionally fill fields; if the form belongs to another project the ticket moves there (new ref, vendor contacts detached). The original title and description are kept. A system note records the conversion and move and quotes the form's template text. Required fields left blank can be filled later from Custom Fields. Audited as form_applied." />
        <Feature name="Add individual custom fields to a ticket" roles={HANDLER} note="'+ Add field' on the Custom Fields card attaches any shared ticket field, or one local to the ticket's project, without applying a form (works on tickets with or without one). Added fields are marked (added), are never required, and can be removed again with × (which clears the value). Audited as custom_field_added / custom_field_removed." />
        <Feature name="Move ticket to another project" roles={["Admin","Manager","Tech","Submitter"]} note="Re-issues a new ref from the target project." />
        <Feature name="Merge ticket into another" roles={["Admin"]} note="Reassigns all comments and history then closes this ticket." />
        <Feature name="Delete ticket" roles={["Admin"]} />
      </div>

      {!isPriv && <OverrideNote />}
    </div>
  );
}

function SectionProjects({ role }) {
  const isPriv = PRIV.includes(role);
  return (
    <div className="space-y-4">
      {isPriv
        ? <FullAccess />
        : <NoAccess note="The Projects section is not accessible with your current global role. Project membership controls which tickets you can see and submit — ask an Admin if you need to be added." />
      }
      {isPriv && <>
        <p className="text-sm text-fg leading-relaxed">
          Projects group tickets into logical workstreams. Each has its own reference prefix, member list, and optionally an external vendor workflow.
        </p>
        <HelpScreenshot src="/help/project-list.png" alt="Projects page with member counts, ticket counts, and the New project action" />
        <div className="space-y-0">
          <Feature name="View all projects" roles={PRIV} />
          <Feature name="Create / archive project" roles={PRIV} />
          <Feature name="Set project prefix and name" roles={PRIV} note="E.g. 'IT' → tickets become IT-0001, IT-0002…" />
          <Feature name="Manage project members" roles={PRIV} note="Add users; optionally assign a role override and/or Agent flag per user." />
          <Feature name="Statuses used in a project" roles={["Admin"]} note="Project settings, Edit. Untick internal or external statuses the project doesn't need: they're hidden from the ticket's status pickers (including Post & … and Log & …), the Plan board and bulk updates for that project, and picking one is refused. Starting statuses and the last closing status stay on. A ticket already in a turned-off status keeps it until it's moved, and the settings show how many tickets are still in each one. External statuses only show when the project uses an external vendor; turn that off to drop external status completely. Rules that move tickets on their own (reply handling, auto-close) still use their configured statuses." />
          <Feature name="Set role override per member" roles={PRIV} note="Valid overrides: Admin, Manager, Tech, Submitter, Viewer. Elevates or restricts access within this project only. To change members already added, click Edit roles on the Members card: each row gets an override select and an Agent box, and ticking rows lets you set an override or make them agents (or not) all at once. Changed rows are highlighted, and Save changes saves them together (nothing is saved if any row fails); Cancel discards them." />
          <Feature name="Mark member as Agent" roles={PRIV} note="Eligible for ticket assignment, agent-mentions, escalation rotation, and handler-only features (e.g. Notes) on this project. Tech overrides auto-tick this." />
          <Feature name="Enable external vendor workflow" roles={PRIV} note="Unlocks external status field and vendor email features on all tickets in this project." />
          <Feature name="Hide tickets from other agents" roles={PRIV} note="Project setting. Agents and other members see only tickets assigned to them, plus tickets they submitted or follow — in the ticket list, search, dashboard, SLA card, calendar and asset history. Admins and Managers, and members given an Admin or Manager role override on the project, still see every ticket. Adding someone as a follower shares that one ticket with them." />
          <Feature name="Use for project management" roles={PRIV} note="Project setting. Runs the project as planned work instead of a ticket queue: tickets get a start date as well as a due date (dates can be in the future), tickets can block each other, and the project gets a Plan page with a board and a timeline. Response and resolution SLA timers are off on these projects, and turning the setting on clears them from open tickets. The project can also set the unit that Time needed is entered in (minutes, hours or days); left on Org default, it uses the unit set in Admin, Time Tracking." />
          <Feature name="Workstreams" roles="all" note="Project setting on a project-management project: Number work by workstream. A workstream is a code of 1 or 2 letters and a title (A · Site prep, B · Network…), and each one has its own ticket numbers: one letter gives PLAN-A001 to PLAN-A999, two letters give PLAN-AA01 to PLAN-AA99. On New Ticket, Workstream is required: with none yet you add the first one there, with one it's picked for you, with several you choose, and + New workstream… adds another. Agents add workstreams; project Admins and Managers rename them or delete empty ones on the project's Workstreams card (the letter can't change once used). Changing a ticket's workstream (project Admins and Managers, on the ticket's Priority & Scheduling card) renumbers it from the new workstream and notes the old number on the ticket. Tickets filed before workstreams were turned on, or created by email, alerts or schedules, keep the plain numbers (PLAN-0001) until given one. Email replies thread on either kind of number. Moving a ticket to another project drops its workstream." />
          <Feature name="Filter the plan by workstream" roles="all" note="On the Plan page, the Workstream menu shows one workstream (or work with none) on the board and timeline, for everyone who can open the plan; it's remembered per project. With All workstreams, the timeline keeps each workstream's tickets together (A before B)." />
          <Feature name="Priority & Scheduling" roles="all" note="On a project-management project, the ticket's Priority card becomes Priority & Scheduling. Impact and Urgency are sliders from 1 (less) to 5 (more), and together they set the Priority slider (5 and 5 gives P1, 1 and 1 gives P5). Drag Priority to override it: Impact and Urgency grey out while the override is in place, and Use impact × urgency goes back to the worked-out value. Agents filing the ticket set the sliders; afterwards only project Admins and Managers (global role or project role override) change them, and everyone else sees them locked. The card also holds the start date, due date and Time needed. If no start date is given, work starts today. A ticket needs a due date or a Time needed; with only Time needed, the due date is worked out in business time on the project's working hours. Moving the start date keeps the time needed, so the due date moves with it." />
          <Feature name="Slipping dates" roles={PRIV} note="When a ticket's start or due date moves later on a project-management project, every ticket waiting on it that would now start before it's due is pushed back, keeping its own time needed (start slips 3 business days, due slips 3 business days), and so on down the chain. Completed tickets are never moved. Each move is recorded on the pushed ticket's audit log, and a message lists the tickets that moved." />
          <Feature name="Plan: board and timeline" roles="all" note="Open from Projects (Techs see the projects they belong to, each opening its Plan), the project's Plan button, or a ticket's Dependencies card. Project Admins and Managers see every ticket; everyone else sees only their own (assigned to or submitted by them). A blocking or waiting ticket that isn't theirs still shows, anonymized: its ref, whether it's complete, and how it links to their work, with no title, status, assignee or dates. Board: one column per status; agents drag cards to change status. Timeline: a bar per ticket from its start date to its due date, labelled with its time needed, with arrows from each blocking ticket to the work waiting on it (red when the waiting work is planned to start before its blocker ends). Project Admins and Managers can drag a bar to move its dates (the time needed is kept, so the due date moves with it) or drag its right edge to change only the due date; with the keyboard, arrow keys move a focused bar a day and Shift+arrow moves its due date. Work waiting on it is pushed back the same way as on the ticket. Tickets with no dates are listed under Not scheduled. Completed tickets older than two weeks are hidden unless you tick Show all completed. Visibility follows the ticket list." />
          <Feature name="Blocking and waiting tickets" roles={PRIV} note="On a ticket in a project-management project, the Dependencies card lists what it is blocked by and what is waiting on it. Project Admins and Managers (global role or project role override) add links and remove them. Click Add and pick from the recent tickets in the project, or type part of a title or ref to search. After linking, you are offered to line up the dates: start the waiting ticket once its blocker is due, or finish the blocker before the waiting ticket starts (both keep the time needed). Keep the dates as they are leaves them alone. Moving a ticket to another project removes its links; links stay within the project and can't loop. While a blocker isn't complete (Resolved or Closed), the blocked ticket can only stay in its starting status or be closed: moving it to In Progress or any other working status is refused, on the ticket, the board and in bulk updates. When the last blocker completes, the waiting ticket's assignee is notified that it can start." />
          <Feature name="Delete an archived project" roles={["Admin"]} note="Archive the project first. Its settings page then shows Delete project permanently: it lists how many tickets, comments, attachments, time entries and KB articles go with it, and you type the project prefix to confirm. Everything in the project is deleted, including uploaded files; tickets in other projects that were blocked by one of its tickets lose that link. This can't be undone, so export first if you need a record." />
        </div>
      </>}
    </div>
  );
}

function SectionAdmin({ role }) {
  const isAdmin = role === "Admin";
  const isManager = role === "Manager";
  return (
    <div className="space-y-4">
      {isAdmin
        ? <FullAccess />
        : isManager
          ? <PartialAccess note="Managers can access most Admin sections. User management, authentication settings, encryption, and support grants are Admin-only." />
          : <NoAccess note="The Admin panel requires Admin or Manager role." />
      }
      {(isAdmin || isManager) && <>
        <p className="text-sm text-fg leading-relaxed">
          System-wide configuration. The left-rail nav groups sections by area
          — <strong>People</strong>, <strong>Workflow</strong>, <strong>Integrations</strong>,
          <strong>Site</strong>, <strong>Data</strong> — and collapses into a hamburger
          drawer on mobile. Some sub-sections are Admin-only even for Managers. (v0.10.0) A search box above
          the nav filters pages by label, group, or keyword alias (try <code>OOO</code>, <code>blocklist</code>,
          <code>oauth</code>, <code>recurring</code>).
        </p>
        <HelpScreenshot src="/help/admin-left-rail-nav.png?v=2" alt="Admin panel left-rail navigation grouped into People, Workflow, Integrations, Site, and Data" />
        <div className="space-y-0">
          <Feature name="Users — invite, deactivate, reset passwords" roles={["Admin"]} note="Manager role cannot manage other users. (v0.10.0) Bulk select bar (refresh from directory, enable, disable), bulk Entra import, and auto-provision via Graph then Google Directory. auth_settings.allow_email_unknown_users gates the local fallback. (v0.12.0) Disabled accounts are hidden behind a Show disabled toggle; a user with ticket history can't be deleted, so disable them instead." />
          <Feature name="Users — View as this user" roles={["Admin"]} note="(v0.11.0) From a user's row menu, see Resolvd exactly as that user does (role, projects, dashboard). Active non-Admin users only. A bar at the bottom shows who you're viewing as, with Release to switch back. Password, MFA, profile, preference and calendar changes are blocked while viewing as someone, start and release are audited, and it ends on its own after 2 hours." />
          <Feature name="Time tracking — timers, work notes, billing" roles={["Admin"]} note="(v0.11.0) Enable, auto-start, discard and warning rules, work-note visibility, timesheet lock, work types, export. With MSP mode on, also billable rules, rate cards, bill types and utilization. See Time + Billing." />
          <Feature name="On-call rotations" roles={PRIV} note="(v0.11.0) Rotations, shift length, handoff, overrides. See On-call rotations." />
          <Feature name="Statuses — Workflow automation" roles={["Admin"]} note="(v0.11.0) Advance external status when a vendor ref is added (on by default). The first time a vendor ticket ref is saved on a ticket still in the initial external status, it moves to that status's next transition, or to Acknowledged when none is drawn. If a Mirror mapping links the new external status to an internal one, the internal status follows when its transitions allow. Picking an external status by hand in the same save wins." />
          <Feature name="Inbound — likely unblocks hint" roles={PRIV} note="(v0.11.0) When reviewing an unmatched message, the detail pane lists waiting tickets it probably answers: ticket ref in the subject, the vendor's ref, or the sender is a contact on the ticket. Use fills in the ticket; matching moves the ticket out of its waiting status." />
          <Feature name="Branding — MSP mode + default project" roles={["Admin"]} note="(v0.11.0) Customer companies (MSP mode), off by default, turns on customer companies, contracts and billing. Default project sets the org-wide project preselected on New Ticket; users can override it in Account → Preferences." />
          <Feature name="Forms / Fields — categories, forms, custom fields" roles={["Admin"]} note="(v0.10.0) Project-scoped category → form → field model. Per-form required flags, agent-only + sensitive fields, multiselect, computed (formula) fields, {field.<slug>} tags, deep-link builder. See the Forms + Fields section." />
          <Feature name="Schedules — recurring ticket templates" roles={["Admin"]} note="(v0.10.0) Daily / weekly / monthly / yearly presets or raw cron, timezone-aware, with an end condition. Each fire creates a real ticket; optionally starts a runbook run. See Schedules + Tasks." />
          <Feature name="Trove KB — knowledge base integration" roles={["Admin"]} note="(v0.10.0) Optional. Base URL, public URL, API key, per-collection Internal / Public / Hidden, webhook secret, hourly collection sync, Check for changes now, noise rules for briefs. Replace local KB is a separate, optional step — the built-in KB keeps working beside it. See Knowledge Base." />
          <Feature name="Import — tickets from another system" roles={PRIV} note="Admin → Import → Tickets. One CSV row per ticket (title required; old_id, description, status, priority, submitter and assignee emails, created_at, resolved_at optional). Import everything into one project, or route each row by a project column holding the #TAG. Keep old numbers turns old_id INC-4521 into HELP-4521; rows without an old_id, or every row with Number everything fresh, are numbered from one start number (default 1001), skipping numbers already used. A per-project start is available but rarely needed. The old ID stays on the ticket (shown next to Source) and is searchable, and rows already imported with the same old_id are skipped, so re-uploading is safe. Imported tickets send no notifications and start no SLA timers; new tickets carry on after the highest imported number." />
          <Feature name="Dedup-omit rules — drop noisy inbound" roles={PRIV} note="(v0.10.0) Regex / literal rules that keep known-noise inbound mail from creating or touching tickets." />
          <Feature name="Companies — vendor / customer / internal directories" roles={PRIV} note="Three kinds: vendors keep project-scoped contacts; customers link to projects via a join table; internal companies model your org with members + auto-add domains for SSO first-login." />
          <Feature name="Statuses — workflow status configuration" roles={PRIV} note="Semantic tags, transitions, sort order. (v0.10.0) Per-status Post & menu toggle, [REF] reply-routing staleness threshold, and OOO suppression live here too." />
          <Feature name="Canned responses — reusable comment templates" roles={PRIV} note="Tag substitution ({ticket.ref}, {submitter.name}, etc) rendered server-side; project-scoped picker. (v0.9.0) Body editor is the same MarkdownEditor as the comment composer — write/preview tabs, formatting toolbar, AI rewrite. Hyperlinks via [label](url) render at display time." />
          <Feature name="Email Templates render markdown" roles={PRIV} note="(v0.9.0) Vendor outbound runs the template body through marked with a paragraph/list/heading/anchor allowlist; anchors get target=_blank + rel=noopener noreferrer. Raw HTML is sanitized out." />
          <Feature name="Merge tickets — search-driven duplicate consolidation" roles={PRIV} note="Two-slot picker by ref/title/description, swap-winner toggle, project locks to first pick." />
          <Feature name="Email Templates — outbound vendor email content" roles={PRIV} />
          <Feature name="Email Backends — SMTP / Graph / Gmail with project scope" roles={PRIV} note="Many-to-many account-to-project scoping for helpdesk routing." />
          <Feature name="Inbound email — parse replies into comments" roles={PRIV} />
          <Feature name="Inbound — agent-forwarded submissions" roles={PRIV} note="When an internal agent forwards an external email into a scoped inbox, Resolvd unwraps the forwarded headers and treats the inner sender as the submitter — not the forwarding agent. The agent becomes the auto-assignee and an audit entry records who forwarded on whose behalf. Standard `Begin forwarded message:` / `Forwarded message` / `Original Message` markers are detected. Inner sender must already be an active internal user; #PREFIX in the outer subject still routes the project." />
          <Feature name="Inbound — default landing project on multi-scope inboxes" roles={["Admin"]} note="Pick a fallback project for prefix-less mail when an inbox serves several projects. Auto-routes there instead of dropping to the manual queue. Single-scope inboxes already auto-route; the picker only appears when an inbox has 2+ approved + recv-enabled scopes." />
          <Feature name="Inbound — match by ticket ref" roles={PRIV} note="(v0.9.0) Admin → Inbound queue match flow accepts either a numeric id or a ticket reference (ACME-0042). Case-insensitive, ignores leading #." />
          <Feature name="Auto-provision Submitter accounts" roles={PRIV} note="(v0.9.0) Unknown senders arriving via inbound email or alert integrations mint a default Submitter user instead of falling to the manual queue. When Entra is configured, Graph /users/{email} populates display_name + entra_oid + upn so SSO works immediately. Vendor-domain senders are declined and land as contacts." />
          <Feature name="Label printer — Zebra :9100" roles={["Admin"]} note="(v0.9.0) Admin → Site → Label printer. Single-row config (host / port / dpi / media / top-offset / property-line). Print test button. Drives the Print label actions on asset + consumable detail pages. Raw TCP open with 800ms post-write hold." />
          <Feature name="Alert sources — Zabbix / Action1 / generic webhook" roles={PRIV} note="Registry-driven add form. Capabilities picker per source: alerts / inventory / software / vulnerabilities / companies. Tabular field-map editor for generic intake." />
          <Feature name="SLA policies — response + resolve targets" roles={PRIV} note="Per-priority defaults; per-project overrides. Default targets seeded P1 30m/4h … P5 1d/7d." />
          <Feature name="Business-hours policies" roles={PRIV} note="Per-project work windows (tz / days / start / end). SLA pauses outside business hours." />
          <Feature name="Escalation policies" roles={PRIV} note="Per-priority + per-project step chains on SLA triggers. Multi-action steps (notify_role / notify_assignee / reassign_role / reassign_agent / bump_priority). See the Escalation chains section." />
          <Feature name="Assignment policies" roles={PRIV} note="Per-project auto-assign on ticket create + on escalation reassign_agent. Round-robin / least-open-tickets / fixed." />
          <Feature name="Asset types" roles={PRIV} note="Per-type field schemas for Inventory (laptop / server / printer / generic). Sensitive fields land in the encrypted column." />
          <Feature name="Software aliases — canonical product names" roles={PRIV} note="Maps 'M365 Apps' / 'Office 365' / 'Microsoft 365 Apps for Enterprise' to one canonical product so reports don't fragment." />
          <Feature name="Custom fields" roles={PRIV} note="Per-entity (ticket / asset / consumable) custom fields: text / number / select / multiselect / date / boolean. Values stored separately keyed by entity id. (v0.10.0) Ticket fields moved under Forms / Fields; Assets / Fields and consumable defs stay here." />
          <Feature name="AI Assist — provider, model, project context" roles={PRIV} note="BYO-AI org config + per-user keys; rewrite surfaces on comments, descriptions, canned responses." />
          <Feature name="Authentication — MFA policy, SSO / Azure AD" roles={["Admin"]} />
          <Feature name="Branding — logo, site name, colors, locale defaults" roles={PRIV} />
          <Feature name="System health — scheduler heartbeats + DB / queue stats" roles={PRIV} note="Auto-refreshes every 30s; shows ok / stale / error / never_ran per scheduled job. Build info card at the top displays the running version / commit / built-at." />
          <Feature name="System health — Updates" roles={["Admin"]} note="(v0.11.0) Channel: Production (installs each new release at the update hour), Development (installs the latest dev build each night, for test and staging servers), or Manual (never updates on its own; the panel shows the commands to run). Update hour (server time; a short restart happens), Update now (picked up within 10 minutes), running vs. latest available version, last check, Recent updates (Updated / Rolled back / Failed), and a preview of what's coming in the next update. Automatic updates need the host updater: run sudo deploy/install-updater.sh from the Resolvd folder on the server. The panel warns if it isn't installed or hasn't checked in." />
          <Feature name="Login security — failed-login forensics" roles={["Admin"]} note="Raw + per-IP / per-email aggregates. Backed by the per-IP block + dwell timer + honeypot pipeline." />
          <Feature name="Support — issue JIT access grants" roles={["Admin"]} note="Time-limited read grants for Support role users." />
          <Feature name="Export — full data export" roles={PRIV} />
          <Feature name="Encryption — field-level encryption keys" roles={["Admin"]} />
        </div>
        {isAdmin && (
          <HelpScreenshot src="/help/admin-updates.png" alt="Admin → System health → Updates panel with channel, update hour, running and latest versions, recent updates, and the coming-in-next-update preview" />
        )}
      </>}
    </div>
  );
}

function SectionNotifications({ role }) {
  const canAct = ["Admin","Manager","Tech","Submitter"].includes(role);
  return (
    <div className="space-y-4">
      {canAct
        ? <FullAccess />
        : <PartialAccess note="You will receive in-app notifications if mentioned, but cannot post comments that would generate them for others." />
      }
      <p className="text-sm text-fg leading-relaxed">
        Notifications fan out across three channels — in-app (the bell tray), email, and browser push — for each event type: new ticket, assignment, mention, comment, status change, pending review, follow-up reminder, and added as a follower. A matrix in <strong>Account → Preferences → Notifications</strong> lets you toggle each channel per event independently.
      </p>
      <HelpScreenshot src="/help/notifications-matrix.png?v=2" alt="Account → Preferences → Notifications — 6 event rows × 3 channel columns (in-app, email, push). Pending review and follow-up rows are greyed (always on)." />
      <p className="text-sm text-fg leading-relaxed">
        <strong>Pending review</strong> and <strong>follow-up reminder</strong> rows are locked-on: in-app + email always fire and bypass the digest cadence below. They're action-required events that shouldn't be silently batched.
      </p>
      <h3 className="text-sm font-semibold text-fg mt-3">Email digest cadence</h3>
      <p className="text-sm text-fg leading-relaxed">
        A dropdown next to the matrix picks how email notifications get delivered:
      </p>
      <ul className="text-sm text-fg leading-relaxed list-disc ml-5 space-y-0.5">
        <li><strong>Instant</strong> (default) — each event sends immediately.</li>
        <li><strong>Hourly</strong> — buffered, flushed at the next top-of-hour as one digest grouped by ticket.</li>
        <li><strong>12 hours</strong> — buffered, flushed at the next 00:00 / 12:00 in your local timezone.</li>
        <li><strong>Daily</strong> — buffered, flushed at 09:00 user-local.</li>
        <li><strong>Off</strong> — notification emails suppressed entirely; in-app + push still fire if those cells are on.</li>
      </ul>
      <p className="text-sm text-fg leading-relaxed">
        Empty buckets are skipped — no email at the boundary if nothing happened. Pending-review and follow-up bypass the cadence and always email instantly.
      </p>
      <HelpScreenshot src="/help/notification-tray.png" alt="Notification tray dropdown showing rows for all 6 event types" />

      <h3 className="text-sm font-semibold text-fg">Digest cadence + delivery hour</h3>
      <div className="space-y-0">
        <Feature name="Email digest cadence" roles="all" note="Instant / Hourly / 12h / Daily / Off. Daily groups events by ticket into a single email at your preferred local hour." />
        <Feature name="Daily digest delivery hour" roles="all" note="Pick the 24-hour local hour the daily digest fires (defaults to 09:00). Honors your timezone override if set." />
      </div>
      <div className="space-y-0">
        <Feature name="Per-event channel matrix" roles="all" note="Per-event toggles for in-app / email / push. Account → Preferences → Notifications." />
        <Feature name="Email digest cadence" roles="all" note="Instant / hourly / 12h / daily / off. Pending review + follow-up bypass." />
        <Feature name="In-app tray with all 6 event types" roles="all" note="Bell icon. Mention rows scroll-and-flash to the specific comment. (v0.10.0) Mention emails deep-link to the response too." />
        <Feature name="New-ticket fanout to Admins / Managers" roles={PRIV} note="(v0.10.0) Every create path — form, inbound email, alert promotion — notifies active Admins and Managers. In-app on, email off by default." />
        <Feature name="Browser push (opt-in)" roles="all" note="Requires permission per device. Mention defaults on; other events default off." />
        <Feature name="What's new after an update" roles="all" note="A pop-up lists what changed in the update: new features (blue), improvements (green), fixes (orange). It stays in the bell as &quot;Resolvd was updated&quot;. Admins, Managers and Techs see every change; everyone else sees only the changes that affect them." />
        <Feature name="Unlogged-time warning" roles={HANDLER} note="(v0.11.0) One in-app notification when your ticket timer has run past the admin-set limit with no work logged." />
        <Feature name="Prepaid block alerts" roles={PRIV} note="(v0.11.0) MSP mode. Notifies Admins and Managers when a customer's prepaid block reaches the set percentage, and again when it's used up." />
        <Feature name="Status page email alerts" roles="all" note="(v0.11.0) Subscribe on a status page for up / down alerts and page changes. See Status + Maintenance." />
        <Feature name="Mark all read" roles="all" />
        <Feature name="Auto-follow on comment + mention" roles={["Admin","Manager","Tech","Submitter"]} note="Posting a comment subscribes you to the ticket; being mentioned subscribes you." />
      </div>
    </div>
  );
}

function SectionSla({ role }) {
  const canManage = role === "Admin";
  return (
    <div className="space-y-4">
      {canManage ? <FullAccess /> : <PartialAccess note="You can see the SLA dashboard scoped to your projects. Tuning policies and managing breaches is Admin-only." />}
      <p className="text-sm text-fg leading-relaxed">
        Two clocks run on every ticket: <strong>response</strong> (closes when someone other than the submitter posts a non-system comment) and <strong>resolve</strong> (closes when the ticket reaches a resolved state). Targets come from the <code className="bg-surface px-1 rounded text-xs">sla_policies</code> table — an org-default per priority, with optional project-specific overrides.
      </p>
      <h3 className="text-sm font-semibold text-fg mt-3">Default targets</h3>
      <table className="text-sm border border-border rounded overflow-hidden">
        <thead className="bg-surface-2 text-xs text-fg-muted">
          <tr><th className="px-3 py-1 text-left">Priority</th><th className="px-3 py-1 text-left">Response</th><th className="px-3 py-1 text-left">Resolve</th></tr>
        </thead>
        <tbody className="divide-y divide-border">
          <tr><td className="px-3 py-1">P1</td><td className="px-3 py-1">30 min</td><td className="px-3 py-1">4 hrs</td></tr>
          <tr><td className="px-3 py-1">P2</td><td className="px-3 py-1">1 hr</td><td className="px-3 py-1">8 hrs</td></tr>
          <tr><td className="px-3 py-1">P3</td><td className="px-3 py-1">4 hrs</td><td className="px-3 py-1">24 hrs</td></tr>
          <tr><td className="px-3 py-1">P4</td><td className="px-3 py-1">8 hrs</td><td className="px-3 py-1">72 hrs</td></tr>
          <tr><td className="px-3 py-1">P5</td><td className="px-3 py-1">1 day</td><td className="px-3 py-1">7 days</td></tr>
        </tbody>
      </table>
      <p className="text-sm text-fg leading-relaxed">
        Tune them at <strong>Admin → SLA policies</strong>. A project override beats the org default for that priority.
      </p>
      <h3 className="text-sm font-semibold text-fg mt-3">Pause on blocker</h3>
      <p className="text-sm text-fg leading-relaxed">
        Both clocks pause when the ticket transitions into a status tagged <code className="bg-surface px-1 rounded text-xs">awaiting_input</code> or <code className="bg-surface px-1 rounded text-xs">on_hold</code> — vendor / customer wait time doesn't count against you. Resume on transition out shifts due-ats forward by the paused duration.
      </p>
      <h3 className="text-sm font-semibold text-fg mt-3">Business hours, locations + holidays (v0.11.0)</h3>
      <p className="text-sm text-fg leading-relaxed">
        Business-hours policies live on <b>Admin → SLA policies → Business hours</b> and are pinned to an SLA policy via
        its <b>Business hours</b> column. A policy can cover the org, one project, or a <b>location</b>: a location row
        overrides the pinned hours for tickets at that site (24/7 SLA policies stay 24/7). Open <b>Holidays</b> on a
        policy to add the days it's closed; SLA clocks and escalation delays skip them like a weekend.
      </p>
      <HelpScreenshot src="/help/sla-holidays.png" alt="Admin → SLA policies → Business hours with the Holidays editor open: a date holiday, a weekday rule, a multi-day span and an early close" />
      <ul className="text-sm text-fg leading-relaxed list-disc ml-5 space-y-0.5">
        <li><strong>On a date</strong>, optionally <strong>Every year</strong>, or a <strong>Weekday rule</strong> for holidays that move (e.g. the last Monday of May).</li>
        <li><strong>Closed all day</strong> for one or more days (e.g. Thanksgiving Thursday + Friday), or <strong>Early close</strong>: open as usual until the time you set, closed after.</li>
        <li><strong>Observed</strong> moves a Saturday holiday to the Friday before and a Sunday holiday to the Monday after.</li>
        <li>Everyone can subscribe to the holiday list from <strong>Account Settings → Calendar</strong>.</li>
      </ul>

      <h3 className="text-sm font-semibold text-fg mt-3">Breach + dashboard card</h3>
      <p className="text-sm text-fg leading-relaxed">
        A 5-minute scheduler flips the breached flag, stamps the breach timestamp, and fans out a notification (in-app + immediate email; bypasses digest cadence) to the assignee, followers, and submitter. The Dashboard <strong>SLA — Month to date</strong> card shows MTD response/resolve breach counts, current breaches, open clocks, plus a per-project breakdown. Admin/Manager see all projects; Submitter/Viewer see only their member projects.
      </p>
      <HelpScreenshot src="/help/sla-breach-card.png?v=2" alt="Dashboard SLA card — MTD breach stats and per-project breakdown table" />
      <div className="space-y-0">
        <Feature name="View SLA dashboard card" roles="all" note="Scoped to projects you can access." />
        <Feature name="Configure SLA policies" roles={["Admin"]} note="Admin → SLA policies. Per-priority defaults + project overrides." />
        <Feature name="Breach notifications" roles="all" note="Assignee, followers, and submitter receive in-app + immediate email on breach." />
        <Feature name="Pause-on-blocker" roles="all" note="Vendor / customer wait time excluded from the clock automatically." />
        <Feature name="Handler self-reply counts as first response" roles="all" note="(v0.10.0) When the submitter is also a handler (alert-promoted tickets), their reply still closes the response clock." />
        <Feature name="No response breach during Resolved grace" roles="all" note="(v0.10.0) Tickets that resolved before a manual reply no longer trip the response breach every tick." />
        <Feature name="Submitter breach notifications are opt-in" roles={["Admin"]} note="(v0.10.0) auth_settings.sla_notify_submitter_default is off by default; per-priority chains can opt in with a notify_submitter action." />
        <Feature name="Inbound + alert tickets stamp SLA on create" roles="all" note="(v0.10.0) Email- and alert-created tickets get their SLA policy and assignment inside the create transaction, honoring business hours." />
        <Feature name="SLA card ticket lists" roles="all" note="(v0.11.0) The card lists what's stuck and who has it: Breached now (most overdue first), Due soon (response within 1h, resolve within 4h), Paused right now (vendor or internal waits, longest first), and Late this month (each breached clock and how late). Closed and resolved tickets are left out. Pause totals count only waits that are happening now." />
        <Feature name="Holidays + per-location hours" roles={["Admin"]} note="(v0.11.0) Admin → SLA policies → Business hours. Date or weekday-rule holidays, observed dates, multi-day spans, early closes; location rows override project / org hours." />
        <Feature name="Breach notifications (webhooks)" roles={["Admin"]} note="(v0.11.0) Admin → SLA policies → Breach notifications. Post to Slack, Microsoft Teams, PagerDuty, or any JSON endpoint when a ticket breaches (Response breached, Resolve breached) or is at risk (Response at risk, Resolve at risk), filtered by project and priority. Send test and a delivery log per webhook. PagerDuty incidents resolve automatically when the ticket is resolved. Generic webhooks can be signed with a secret." />
      </div>
    </div>
  );
}

function SectionAiAssist({ role }) {
  const isAdmin = role === "Admin";
  const eligibleForEli5 = ["Admin", "Manager"].includes(role);
  return (
    <div className="space-y-4">
      <FullAccess />
      <p className="text-sm text-fg leading-relaxed">
        Resolvd ships an integration surface for AI text rewriting. You bring the API key — your org's, or your personal one. A ✨ AI button shows up on every composer: internal comment, vendor comment, ticket title, ticket description, canned response body, project description, admin email templates.
      </p>
      <h3 className="text-sm font-semibold text-fg mt-3">Per-user setup</h3>
      <p className="text-sm text-fg leading-relaxed">
        Go to <strong>Account → Preferences → AI Assist</strong>. Pick a provider (OpenAI, Anthropic, Ollama), follow the helper banner's link to the provider's key console, paste the key, pick a model (or hit <strong>Refresh from provider</strong> to fetch the live model list), and toggle <strong>Enable AI Assist</strong>. Test connection verifies everything works.
      </p>
      <HelpScreenshot src="/help/ai-prefs-card.png?v=2" alt="Account → Preferences → AI Assist card — provider dropdown, helper banner with provider console link, endpoint + model + masked API key, default tone/verbosity, Test connection button" />
      <h3 className="text-sm font-semibold text-fg mt-3">Using the rewrite button</h3>
      <p className="text-sm text-fg leading-relaxed">
        Type a draft, click ✨ AI, pick tone (neutral / formal / friendly / polite / apologetic / terse / funny) and verbosity (short / functional / verbose), hit <strong>Rewrite</strong>. Preview shows side-by-side with the original; <strong>Apply</strong> commits, <strong>Re-roll</strong> generates a new variant, <strong>Cancel</strong> discards.
      </p>
      <HelpScreenshot src="/help/ai-rewrite-modal.png?v=2" alt="AI rewrite modal — provider/model/token badge in the header, tone + verbosity selectors, side-by-side original / rewritten panes, Apply / Re-roll / Cancel" />
      {eligibleForEli5 && (
        <p className="text-sm text-fg leading-relaxed">
          <strong>ELI5 mode</strong> (Admin/Manager only) — rewrites for a non-technical reader: replaces jargon, expands acronyms on first use, explains technical concepts in plain terms.
        </p>
      )}
      <h3 className="text-sm font-semibold text-fg mt-3">Usage badge + clipboard</h3>
      <p className="text-sm text-fg leading-relaxed">
        After posting a comment or ticket description with an AI rewrite applied, a compact ✨ AI pill renders inline next to the timestamp. Hover for the full readout — provider, model, tokens, tone, verbosity, project context flag. Click to copy the metadata block to your clipboard.
      </p>
      <HelpScreenshot src="/help/ai-badge-popover.png?v=2" alt="Compact AI badge in comment header showing a popover with provider/model/tokens/tone/verbosity readout" />
      {isAdmin && (
        <>
          <h3 className="text-sm font-semibold text-fg mt-3">Admin org-managed AI</h3>
          <p className="text-sm text-fg leading-relaxed">
            <strong>Admin → Integrations → AI Assist</strong> is a three-section page:
          </p>
          <ul className="text-sm text-fg leading-relaxed list-disc ml-5 space-y-1">
            <li><strong>Integration</strong> — set an org provider/endpoint/model + encrypted org API key. Test connection.</li>
            <li><strong>Permissions</strong> — enable feature org-wide, lock users to org config (forces every user onto the same provider), or allow user BYOK (personal credentials override the org config). Picks the usage badge disclosure tier (author + Admin / Admin only / all internal users — vendors never see).</li>
            <li><strong>Project contexts</strong> — pick a project, paste a markdown glossary (sites, integrations, lingo). Up to 8000 chars. Gets prepended to every AI rewrite fired from a ticket in that project so the model knows your project's terms verbatim.</li>
          </ul>
          <HelpScreenshot src="/help/admin-ai-integration.png?v=2" alt="Admin → AI Assist → Integration pane — provider dropdown, console deep link, endpoint + model picker, masked API key, Lock + BYOK toggles, Test connection" />
          <HelpScreenshot src="/help/admin-ai-permissions.png?v=2" alt="Admin → AI Assist → Permissions pane — enabled, lock-to-org, allow BYOK, project context toggle, disclosure audience dropdown" />
          <HelpScreenshot src="/help/admin-ai-project-contexts.png?v=2" alt="Admin → AI Assist → Project contexts — master-detail view with project list on left, markdown context editor on right" />
        </>
      )}
      <div className="space-y-0">
        <Feature name="AI rewrite on any composer" roles="all" note="✨ AI button on comments, ticket title/description, canned responses, project description, admin email templates." />
        <Feature name="Tone + verbosity selectors" roles="all" note="7 tones × 3 verbosities. Default values configurable in Account Preferences." />
        <Feature name="ELI5 mode" roles={["Admin","Manager"]} note="Rewrites for non-technical readers. Restricted to Admin/Manager." />
        <Feature name="Project context glossary" roles="all" note="Admin-authored per-project markdown blob ships with rewrites in that project's tickets." />
        <Feature name="Usage disclosure badge" roles="all" note="Inline ✨ AI pill on AI-rewritten posts. Hover for details, click to copy." />
        <Feature name="Publish my AI usage" roles="all" note="Per-user opt-in to make own AI badge org-wide visible — for cost transparency when on personal keys." />
        <Feature name="Lifetime AI token ledger" roles="all" note="Small 3-cell card on Account → Preferences → AI Assist showing total calls, input tokens, output tokens across your comments + tickets. Snapshot at apply time — edits / deletes don't subtract." />
        <Feature name="Admin org AI integration" roles={["Admin"]} note="Admin → Integrations → AI Assist. Configure org provider + lock + audience tier." />
      </div>
    </div>
  );
}

function SectionSecurity({ role }) {
  const isAdmin = role === "Admin";
  return (
    <div className="space-y-4">
      {isAdmin ? <FullAccess /> : <PartialAccess note="Login protections apply to everyone. Forensics views are Admin-only." />}
      <p className="text-sm text-fg leading-relaxed">
        Login protections layer in front of the password check:
      </p>
      <ul className="text-sm text-fg leading-relaxed list-disc ml-5 space-y-1">
        <li><strong>Argon2id</strong> hashing on every stored password.</li>
        <li><strong>Per-user lockout</strong> — 8 failed attempts locks the account for 15 minutes.</li>
        <li><strong>IP rate limit</strong> — 8 login attempts per 15-minute window per IP. Successful logins don't count against the budget.</li>
        <li><strong>Persistent IP blocking</strong> — an IP with 20+ failures in 24 hours is refused for 1 hour past its most recent failure. Catches credential stuffing that rotates across rate-limit windows.</li>
        <li><strong>Bot detection</strong> — invisible honeypot field on the login form + sub-800ms form-dwell timer. Either trip refuses with the same 429 a rate limit would return (no bot-distinguishable feedback).</li>
        <li><strong>Session regeneration</strong> on every successful login — closes the session fixation gap.</li>
        <li><strong>Response security headers</strong> — Content-Security-Policy, HSTS (when behind HTTPS), X-Frame-Options DENY, Referrer-Policy, Permissions-Policy.</li>
      </ul>
      {isAdmin && (
        <>
          <h3 className="text-sm font-semibold text-fg mt-3">Forensics endpoints</h3>
          <p className="text-sm text-fg leading-relaxed">
            Two admin-only endpoints expose the <code className="bg-surface px-1 rounded text-xs">login_attempts</code> audit trail:
          </p>
          <ul className="text-sm text-fg leading-relaxed list-disc ml-5 space-y-0.5">
            <li><code className="bg-surface px-1 rounded text-xs">GET /api/security/login-attempts?since=&amp;limit=</code> — raw recent log</li>
            <li><code className="bg-surface px-1 rounded text-xs">GET /api/security/login-attempts/summary</code> — per-IP + per-email aggregates, sorted by failures DESC</li>
          </ul>
          <p className="text-sm text-fg leading-relaxed">
            A dedicated Admin → Security page is coming next — for now, hit the endpoints directly when investigating an incident.
          </p>
        </>
      )}
      <div className="space-y-0">
        <Feature name="Argon2id password hashing" roles="all" />
        <Feature name="8-failure lockout per account" roles="all" note="15-minute auto-unlock." />
        <Feature name="IP rate limit + persistent block" roles="all" note="8/15min window + 20-failures/24h block." />
        <Feature name="Honeypot + form dwell bot detection" roles="all" />
        <Feature name="Login attempt forensics" roles={["Admin"]} note="GET /api/security/login-attempts and /summary." />
      </div>
    </div>
  );
}

function SectionMentions({ role }) {
  const canComment = ["Admin","Manager","Tech","Submitter"].includes(role);
  return (
    <div className="space-y-4">
      {canComment
        ? <FullAccess />
        : <PartialAccess note="You can receive mention notifications but cannot post comments to trigger mentions for others." />
      }
      <p className="text-sm text-fg leading-relaxed">
        Type <code className="bg-surface px-1 rounded text-brand text-xs">@</code> in any comment box to trigger the mention autocomplete.
        Results are scoped to members of the ticket's project.
      </p>
      <HelpScreenshot src="/help/mentions-autocomplete.png" alt="Comment composer with @mention autocomplete dropdown filtered to project members" />
      <div className="space-y-0">
        <Feature name="Trigger @mention autocomplete" roles={["Admin","Manager","Tech","Submitter"]} note="Scoped to current project's members." />
        <Feature name="Arrow keys / Enter / Right arrow to select" roles={["Admin","Manager","Tech","Submitter"]} />
        <Feature name="Receive mention notification" roles="all" />
        <Feature name="Auto-follow on mention" roles={["Admin","Manager","Tech","Submitter"]} note="Mentioned user is automatically added as a ticket follower." />
      </div>
    </div>
  );
}

function SectionMarkdown({ role }) {
  const canEdit = ["Admin","Manager","Tech","Submitter"].includes(role);
  return (
    <div className="space-y-4">
      {canEdit
        ? <FullAccess />
        : <PartialAccess note="Markdown is rendered when you view comments and descriptions, but you cannot post or edit." />
      }
      <p className="text-sm text-fg leading-relaxed">
        Comments and descriptions support GitHub Flavored Markdown. The editor has Write and Preview tabs plus a formatting toolbar with keyboard shortcuts.
      </p>
      <HelpScreenshot src="/help/markdown-toolbar.png?v=2" alt="Markdown comment composer with formatting toolbar (bold, italic, code, list, link, attach)" />
      <h3 className="text-sm font-semibold text-fg pt-1">Keyboard shortcuts</h3>
      <div className="grid grid-cols-2 gap-x-6 gap-y-0 text-xs">
        {[
          ["Bold","Ctrl+B"],
          ["Italic","Ctrl+I"],
          ["Inline code","Ctrl+`"],
          ["Post comment","Ctrl+Enter"],
        ].map(([label, shortcut]) => (
          <div key={label} className="flex justify-between border-b border-border py-1.5">
            <span className="text-fg">{label}</span>
            <code className="text-fg-muted font-mono">{shortcut}</code>
          </div>
        ))}
      </div>
      <h3 className="text-sm font-semibold text-fg pt-2">Toolbar-only tools</h3>
      <p className="text-xs text-fg-muted">Code block, Heading, Bullet list, Numbered list, Blockquote, Link.</p>
      <p className="text-xs text-fg-muted mt-1">
        On mobile the toolbar shows Bold, Italic, Code, Code Block, and Bullet List only. Full toolbar at <code className="font-mono">sm:</code> breakpoint and wider.
      </p>
      <HelpScreenshot src="/help/markdown-rendered.png" alt="Comment rendered after submission — bold, italic, code, lists, links, and embedded attachments" />
      <p className="text-xs text-fg-muted">
        Supported: <strong className="text-fg">**bold**</strong>, <em className="text-fg">_italic_</em>,{" "}
        <code className="bg-surface px-1 rounded text-brand">`code`</code>, fenced code blocks, #&nbsp;headings, lists, &gt;&nbsp;blockquotes, tables, [links](url).
      </p>
    </div>
  );
}

function SectionSupport({ role }) {
  const isAdmin = role === "Admin";
  return (
    <div className="space-y-4">
      {isAdmin
        ? <FullAccess />
        : role === "Support"
          ? <PartialAccess note="Your access is read-only and requires an active time-limited grant. Every view is audit-logged." />
          : <NoAccess note="Support grant management is Admin-only. If you have the Support role, ask an Admin to issue a grant." />
      }
      <p className="text-sm text-fg leading-relaxed">
        The Support role provides tightly controlled read-only access for external support personnel. Access is granted just-in-time by an Admin, expires automatically, and every ticket view is recorded.
      </p>
      <HelpScreenshot src="/help/admin-support-grants.png" alt="Admin Support grants page — pending requests, active grants with expiry timers, and the issue-grant action" />
      <div className="space-y-0">
        <Feature name="Issue support grant (set duration + scope)" roles={["Admin"]} />
        <Feature name="Revoke active grant early" roles={["Admin"]} />
        <Feature name="View audit log of support reads" roles={["Admin"]} />
        <Feature name="Read tickets within grant scope" roles={["Support"]} note="Requires an active, non-expired grant. Revoked grants block access immediately." />
      </div>
    </div>
  );
}

function SectionAccount({ role }) {
  return (
    <div className="space-y-4">
      <FullAccess />
      <p className="text-sm text-fg leading-relaxed">
        Access via your avatar menu (top right) → Account Settings.
      </p>
      <HelpScreenshot src="/help/account-settings.png" alt="Account settings with Profile, Password, MFA, and Preferences tabs" />
      <div className="space-y-0">
        <Feature name="Profile — name, display name, avatar" roles="all" />
        <Feature name="Password — change password" roles="all" note="Not available if SSO is your only login method." />
        <Feature name="MFA — enroll TOTP authenticator" roles="all" note="May be required by your Admin's policy." />
        <Feature name="Preferences — behavior toggles" roles="all" note="Compact mode, Ctrl+Enter to post, auto-follow on comment, email notification preferences." />
        <Feature name="Preferences — comment signature" roles="all" note="Markdown sign-off appended to your comments; scope vendor-only (default) or all. 2000-char cap with a live counter." />
        <Feature name="Sessions + SSO return" roles="all" note="(v0.10.0) Sessions are a 30-day rolling window instead of a fixed 8 hours. After a Microsoft login you land on the page you asked for, not the dashboard." />
        <Feature name="Preferences — default project" roles={["Admin","Manager","Tech","Submitter"]} note="(v0.11.0) The project preselected when you create a new ticket. Leave it on Organization default to follow the Admin's choice (Admin → Branding → Default project), or pick a project to use your own." />
        <Feature name="Calendar — calendar feeds" roles="all" note="(v0.11.0) Subscribe to scheduled work and holidays in Outlook or Google Calendar. See below." />
      </div>

      <h3 className="text-sm font-semibold text-fg pt-1">Calendar feeds (v0.11.0)</h3>
      <p className="text-sm text-fg leading-relaxed">
        <b>Account Settings → Calendar</b> gives you read-only calendar links for maintenance windows, recurring tickets,
        and company holidays. Click <b>Create my calendar links</b>, then copy a link into Outlook (Calendar → Add
        calendar → Subscribe from web) or Google Calendar (Other calendars → + → From URL). Outlook and Google decide how
        often to refresh, usually every few hours (Google can take up to a day), so check Resolvd for last-minute changes.
      </p>
      <HelpScreenshot src="/help/account-calendar.png" alt="Account Settings → Calendar with My scheduled work, project calendars, holiday calendars, and How to subscribe" />
      <div className="space-y-0">
        <Feature name="My scheduled work" roles="all" note="Maintenance windows and recurring tickets assigned to you." />
        <Feature name="All scheduled work" roles={HANDLER} note="Every project." />
        <Feature name="Project calendars" roles="all" note="One feed per project you're a member of (Admins and Managers get every active project)." />
        <Feature name="Holiday calendars" roles="all" note="Holidays and early closes from each business-hours policy that has them." />
        <Feature name="Make new links / Turn off" roles="all" note="The links work without signing in, so treat them like a password. Make new links cuts off every calendar using the old ones; Turn off disables them." />
      </div>
    </div>
  );
}

// ── Section registry ──────────────────────────────────────────────────────────

function SectionNotes({ role }) {
  const isHandler = HANDLER.includes(role);
  return (
    <div className="space-y-4">
      {isHandler
        ? <FullAccess />
        : <PartialAccess note="Notes are handler-tier. You'll see the Notes tab on tickets in projects where an Admin has given you a Tech / Manager / Admin role override OR ticked the Agent flag for you. Otherwise the tab is hidden." />}
      <p className="text-sm text-fg leading-relaxed">
        Every ticket carries a <b>Notes</b> tab visible only to handlers — global Admin / Manager / Tech, or any user
        elevated on the ticket's project (role override of Admin / Manager / Tech, or the Agent flag).
        Notes never reach the submitter or vendor — they're a triage / shift-handoff scratchpad separate from the
        comment thread.
      </p>
      <div className="space-y-0">
        <Feature name="Post handler-only note" roles={HANDLER} note="Also available to lower-tier users with a project-level handler override or Agent flag on the ticket's project." />
        <Feature name="@mention project agents" roles={HANDLER} note="Mentions resolve only against active agents on the ticket's project." />
        <Feature name="Read notes" roles={HANDLER} note="Plus per-project handler overrides + Agent-flagged members on the ticket's project." />
        <Feature name="Edit a posted note" roles={HANDLER} note="Author edits own; Admin / Manager can edit anyone's. Always shows an '(edited)' indicator on change — no distribution gating because notes are handler-only by definition. Audited as note_edited." />
        <Feature name="Notes visible to submitter / vendor" roles={[]} note="Never. By design — notes don't fan out via email or push to non-handlers." />
      </div>
    </div>
  );
}

function SectionConsumables({ role }) {
  const isHandler = HANDLER.includes(role);
  return (
    <div className="space-y-4">
      {isHandler ? <FullAccess /> : <NoAccess note="Consumables is handler-only — same as Inventory." />}
      <p className="text-sm text-fg leading-relaxed">
        <b>Consumables</b> tracks supply inventory — toner, drums, batteries, spare keyboards, anything
        interchangeable that Inventory shouldn't store per-serial. Stock changes always run UPDATE + ledger INSERT in
        the same transaction so every adjustment carries actor + reason + timestamp.
      </p>
      <HelpScreenshot src="/help/consumables-list.png?v=2" alt="Consumables list with low-stock chips and archive toggle" />
      <div className="space-y-0">
        <Feature name="View consumables list" roles={HANDLER} note="Search box, low-stock chip, archive toggle, per-vendor counts." />
        <Feature name="Create / edit / archive a consumable" roles={HANDLER} note="part_no unique. vendor_company_id links to a vendor for reorder context." />
        <Feature name="Adjust stock with reason + note" roles={HANDLER} note="POST /:id/move atomic; reasons: received / issued / returned / disposed / count_correction / loss. ticket_id optional — link an issuance back to the ticket that consumed it." />
        <Feature name="Per-item ledger" roles={HANDLER} note="Newest-first list of every movement. Append-only — corrections happen via a new count_correction row, not by editing history." />
        <Feature name="Low-stock badge + comment" roles={HANDLER} note="Red chip when current_stock <= low_stock_threshold. (v0.10.0) Crossing the line during a ticket dispatch posts a 🟡 system comment on that ticket." />
        <Feature name="Print consumable label" roles={HANDLER} note="Zebra :9100. Lead line = part_no, vendor on the property line, QR encodes /consumables/<id> deep-link. (v0.10.0) A standalone shelf label prints the location line for bin / shelf marking." />
        <Feature name="Allocation on delivery-label print" roles={HANDLER} note="(v0.10.0) Printing a delivery label from a ticket locks the row, decrements by 1, and logs a movement with host + date. Reprints log a zero-delta movement. At zero stock the print is refused (409), a system comment lands on the ticket, and Admins get a restock notification." />
        <Feature name="Restock workflow" roles={HANDLER} note="(v0.10.0) purchase_url, vendor_part_no, is_metered, reorder_qty, and location per consumable. The restock notification carries the right CTA — purchase link for self-serve, vendor contact copy for metered. Two canned responses are seeded under consumable_restock with {consumable.*} / {vendor.*} tags." />
        <Feature name="Alert-time stock match" roles={HANDLER} note="(v0.10.0) Alert ingest matches a part.number tag against consumables at promotion time and posts a system comment for unmatched / out-of-stock / low cases before anyone tries to print." />
      </div>
    </div>
  );
}

function SectionInventory({ role }) {
  const isHandler = HANDLER.includes(role);
  return (
    <div className="space-y-4">
      {isHandler ? <FullAccess /> : <NoAccess note="Inventory is handler-only (v0.9.0). Ask an Admin to grant you Tech or a project-level role override / Agent flag if you need access." />}
      <p className="text-sm text-fg leading-relaxed">
        <b>Inventory</b> is Resolvd's CMDB-lite — every managed endpoint (laptop, server, printer, network device)
        appears as an <b>asset</b> with per-type fields. Tickets can link to an asset so its hostname appears in
        place of an opaque ID and so cross-project history per endpoint shows up on the asset detail page.
      </p>
      <HelpScreenshot src="/help/inventory-list.png" alt="Inventory list with asset types, last-seen badges, and the offline filter" />
      <div className="space-y-0">
        <Feature name="View inventory list" roles={HANDLER} />
        <Feature name="Filter offline (>14 days no check-in)" roles={HANDLER} />
        <Feature name="Create / edit / archive assets" roles={HANDLER} />
        <Feature name="Per-type field schemas" roles={HANDLER} note="Admin → Asset types defines which fields each type carries (laptop, server, printer, generic)." />
        <Feature name="On-demand software sync" roles={HANDLER} note="Computer-type assets sourced from Action1 expose a 'Pull software inventory now' button on the asset detail page." />
        <Feature name="Asset tag" roles={HANDLER} note="Operator-facing inventory ID (v0.9.0) distinct from the OS hostname. Admin-owned, survives RMM syncs (COALESCE on update). Printed as the lead line on asset labels." />
        <Feature name="Custody log — check-out / check-in" roles={HANDLER} note="Per-asset possession trail (v0.9.0). One row per check-out / check-in pair with separate holder + actor + free-text notes. Partial unique index enforces one active checkout per asset. linked_user_id auto-tracks the active holder." />
        <Feature name="Print asset label" roles={HANDLER} note="Zebra :9100 raw TCP. Lead line = asset_tag, hostname only if distinct, then property-line. QR encodes the inventory deep-link so an iPhone scan opens the right row. Configure via Admin → Site → Label printer." />
        <Feature name="Cross-project ticket history" roles={HANDLER} note="Asset detail lists every ticket that linked this asset, across every project the viewer has access to." />
        <Feature name="Vulnerability + patch counts" roles={HANDLER} note="Pulled from the source's reports endpoint when the source has the 'vulnerabilities' capability enabled." />
        <Feature name="CSV export" roles={HANDLER} />
        <Feature name="Bulk actions" roles={HANDLER} note="(v0.12.0) Tick assets in the list to set their type or company together. Admins and Managers can also delete them, or convert them to manual assets." />
        <Feature name="Assets from a removed integration" roles={["Admin", "Manager"]} note="(v0.12.0) Assets whose integration was removed or disabled are marked Source removed; pick Integration removed in the source filter to list them. Delete them, or convert them to manual so every field is editable and no sync matches them again." />
      </div>
      <div className="bg-surface-2 border border-border rounded-lg p-3 text-xs text-fg-muted space-y-1">
        <p className="font-semibold text-fg">Action1 / generic RMM sync</p>
        <p>
          Action1 sources with the <em>Feed inventory module</em> capability turned on poll their REST API for endpoint
          inventory. Hudu-style org→company mapping handles the MSP silo case where one Action1 tenant feeds multiple
          Resolvd companies. <em>Software-name normalization</em> via Admin → Software aliases keeps reports from
          fragmenting across "Microsoft 365 Apps for Enterprise" / "M365" / "Office 365".
        </p>
      </div>
    </div>
  );
}

function SectionKb({ role }) {
  const isHandler = HANDLER.includes(role);
  return (
    <div className="space-y-4">
      {isHandler ? <FullAccess /> : <PartialAccess note="You can read published local articles in projects you're a member of, and public Trove KB collections if the integration is on. Authoring, internal collections, briefs, and the Trove KB staff UI are handler / Admin only." />}
      <p className="text-sm text-fg leading-relaxed">
        Resolvd ships a <b>built-in Knowledge Base</b>: per-project rich-text articles on the BlockNote editor with
        version history, tags, agent-only visibility, and runbook checklists. (v0.10.0) It can also read
        <a href="https://trove-kb.com/" target="_blank" rel="noopener noreferrer" className="text-brand underline"> Trove KB</a>,
        our documentation platform, as an optional integration. Three ways to run it: local only (the default — nothing
        changes on upgrade), local and Trove KB <em>side by side</em>, or Trove KB only after an Admin runs
        <b> Replace local KB</b>. Either way, Resolvd keeps the ticket-side state: links, runbook step progress,
        resolution drafts, briefs.
      </p>
      <HelpScreenshot src="/help/kb-index.png?v=3" alt="Knowledge Base landing page listing local project KBs, with Trove KB collections above when the integration is on" />

      <h3 className="text-sm font-semibold text-fg">Built-in KB</h3>
      <div className="space-y-0">
        <Feature name="Browse project articles" roles="all" />
        <Feature name="Tag filter chips (AND across tags)" roles="all" />
        <Feature name="Create / edit / archive articles" roles={HANDLER} />
        <Feature name="Agent-only article visibility" roles={HANDLER} note="Toggle on an article to restrict both read AND write to project handlers — same gate as Notes. Non-handlers don't see the article in lists, suggestions, or ticket links. Only a global Admin can delete an agent-only article." />
        <Feature name="Runbook kind (checklist articles)" roles={HANDLER} note="Set Kind=Runbook to mark an article as a step-by-step checklist. Any @canned:<title> token inside a step becomes a clickable pill on the ticket Runbook tab. Boxes persist per ticket so handoffs resume where the last handler left off." />
        <Feature name="Version history + restore" roles={HANDLER} note="Every save snapshots a version with optional change_summary; restore writes a fresh version marked 'Restored from vN'." />
        <Feature name="Promote ticket to KB" roles={HANDLER} note="Drafts a new article seeded from the ticket title + description + resolution_summary. Lands in the local KB, or in Trove KB as an internal-only draft when the project is mapped to a collection." />
        <Feature name="Suggested article on ticket open" roles="all" note="pg_trgm ranker over title + tags + keywords. Auto-surfaces high-confidence matches; manual picker for the long tail." />
      </div>

      <h3 className="text-sm font-semibold text-fg">Trove KB integration (v0.10.0, optional)</h3>
      <p className="text-sm text-fg leading-relaxed">
        Configure at <b>Admin → Integrations → Trove KB</b>: base URL, API key, per-collection Internal / Public / Hidden.
        Trove KB owns that content; Resolvd reads it over REST and decides who sees what. Project ↔ collection mapping
        lives in <b>Admin → AI Assist → Project contexts</b>.
      </p>
      <div className="space-y-0">
        <Feature name="Browse collections" roles="all" note="Collections appear on /kb above the local project cards. A collection opens to a category / subcategory rail with counts, an Articles / Runbooks type filter, cards-or-list view remembered per browser, sort, and a scoped search. Articles render as Markdown at /kb/article/<id>." />
        <Feature name="Favorites + helpful votes" roles="all" note="Stored under your email in Trove KB, so a star here is the same star on the public Trove KB site. /kb lists My favorites." />
        <Feature name="Link Trove KB articles to a ticket" roles="all" note="Trove KB block on the ticket: title-based suggestions from the project's mapped collection, search-to-link. Title + collection are snapshotted so the ticket still reads right if Trove KB is down." />
        <Feature name="Resolution draft" roles={HANDLER} note="Extractive digest per linked article — matched passage, link, runbook steps — with an AI summary on top when you may use AI Assist." />
        <Feature name="Knowledge briefs" roles={HANDLER} note="Scope with knowledge on the comment composer. Every run is stored with its inputs + output. Internal articles never leak into a vendor-visible reply. Admin-managed noise rules keep SLA notices, moves, merges, and auto-replies out." />
        <Feature name="Runbooks from Trove KB" roles={HANDLER} note="kind: runbook articles carry steps with stable ids; step state is per ticket. A step's canned field becomes the 📋 pill. Schedules can start a run on every fire." />
        <Feature name="Runbooks inside runbooks" roles={HANDLER} note="A Trove KB runbook step that is only a link to another runbook opens into that runbook's steps on the ticket Runbook tab, indented and numbered 2.1, 2.2…, as deep as Trove KB nests them. Tick the steps one by one, or tick the linked step to tick them all; the run completes when every step is done. Each nested step keeps its own state, even when one small runbook appears twice." />
        <Feature name="Replace local KB (optional)" roles={["Admin"]} note="Shows a plan first — each local article's twin in Trove KB, links, runs, step coverage — then moves links and runbook progress, archives local articles, and hides the local KB. Local tables stay one release for rollback. Skip it to keep both." />
        <Feature name="Links into the Trove KB staff UI" roles={["Admin"]} note="Edit / manage buttons open Trove KB directly. Everyone else stays inside Resolvd." />
      </div>
      <div className="bg-surface-2 border border-border rounded-lg p-3 text-xs text-fg-muted space-y-1">
        <p className="font-semibold text-fg">Who sees what (Trove KB)</p>
        <p>
          Project handlers see <em>Internal</em> + <em>Public</em> collections; everyone else sees Public collections
          only, and only articles Trove KB confirms are public. Strict mode (default on) hides a collection from
          non-handlers until Trove KB says it's public. New public collections auto-map Public when the toggle is on;
          a Hidden choice is never undone. Trove KB posts signed webhooks that drop Resolvd's 60-second cache;
          collections sync hourly and on demand.
        </p>
      </div>
      <div className="bg-surface-2 border border-border rounded-lg p-3 text-xs text-fg-muted space-y-1">
        <p className="font-semibold text-fg">Tags vs. keywords (built-in KB)</p>
        <p>
          <em>Tags</em> surface as filter chips on the KB index and are meant for human navigation
          ("network", "printer", "VPN"). <em>Keywords</em> don't show as chips but boost the
          suggestion ranker's similarity score — use them for SKU codes, model numbers, error
          strings that shouldn't clutter the chip row but are searchable signal.
        </p>
      </div>
    </div>
  );
}

function SectionForms({ role }) {
  const isAdmin = role === "Admin";
  const isHandler = HANDLER.includes(role);
  return (
    <div className="space-y-4">
      {isAdmin
        ? <FullAccess />
        : isHandler
          ? <PartialAccess note="Handlers fill agent-only fields on tickets and use {field.*} tags in canned responses. Designing categories, forms, and fields is Admin-only." />
          : <PartialAccess note="You'll see a Category → Form picker on New Ticket when your project has forms. Admins design them." />}
      <p className="text-sm text-fg leading-relaxed">
        (v0.10.0) <b>Forms</b> let a project ask different questions for different kinds of request.
        The model is <b>Category → Form → Field</b>, scoped per project: a field is required only on the forms
        that opt in, so a mandatory HR field never bleeds into a DevOps ticket. Configure at
        <b> Admin → Forms / Fields</b>.
      </p>
      <HelpScreenshot src="/help/admin-forms.png" alt="Admin → Forms with a category, its forms, and the field list including a computed field" />
      <div className="space-y-0">
        <Feature name="Categories + forms per project" roles={["Admin"]} note="Each category can name a default form, auto-selected on New Ticket. Forms carry a default title / description." />
        <Feature name="Field definitions" roles={["Admin"]} note="Project-local with tag-prefixed slugs (hr-username) and a collision guard. Soft-archive only. Types: text / number / date / bool / select / multiselect." />
        <Feature name="Agent-only fields" roles={HANDLER} note="Hidden from the submitter's form; handlers fill them on the ticket's Custom Fields card, per field or save-all." />
        <Feature name="Sensitive fields" roles={HANDLER} note="Masked after save; revealed only to the handler editing or composing with them." />
        <Feature name="{field.<slug>} tags" roles={HANDLER} note="Resolve in canned responses and vendor email templates (hyphen-tolerant, HTML-escaped in HTML templates). Tag pickers insert at the caret and expose a project-scoped Custom fields chip group." />
        <Feature name="Deep links" roles="all" note="/tickets/new/<prefix>/<category>/<form>?<field>=<value> — resolves left to right; selects pre-fill by 1-based option number. Shareable-link builder on the admin page." />
        <Feature name="Computed fields" roles={["Admin"]} note="A safe formula over {field.*}, {ticket.*}, {submitter.*}, {assignee.*}, {actor.*}. Functions: slice left right upper lower cap pad trim len digits replace match concat default if datepart; ~ concatenates. No eval, no globals. Evaluated on create and via Recompute. Live preview in the editor." />
        <Feature name="Generated passwords" roles={["Admin"]} note="Random generators for memorable passwords: word(min,max) picks a word of that many letters from the built-in word library, num(n) gives n digits, special(n) n symbols from !@#$%&*?-+= (or special(n, &quot;chars&quot;)), rand(a,b) an integer, pick(a,b,…) one option. upper(s,n) / lower(s,n) change only the first n characters (0 or omitted = all). minlen(expr, min[, max]) re-rolls expr until its length fits, e.g. minlen(upper(word(4,8),1) ~ word(4,8) ~ num(2) ~ special(1), 12) → Maplecanyon47#. Generated values stay put on Recompute; use ↻ New on the field to roll a fresh one." />
      </div>
      <div className="bg-surface-2 border border-border rounded-lg p-3 text-xs text-fg-muted space-y-1">
        <p className="font-semibold text-fg">Example — derive a UPN for HR onboarding</p>
        <pre className="whitespace-pre-wrap font-mono text-[11px] text-fg">{'lower(left({field.hr-first-name}, 1) ~ {field.hr-last-name}) ~ "@" ~ {field.hr-domain}'}</pre>
      </div>
    </div>
  );
}

function SectionSchedules({ role }) {
  const isAdmin = role === "Admin";
  return (
    <div className="space-y-4">
      {isAdmin ? <FullAccess /> : <PartialAccess note="Personal tasks are available to everyone. Recurring ticket schedules are configured by Admins." />}
      <p className="text-sm text-fg leading-relaxed">
        (v0.10.0) Two kinds of recurring work. <b>Schedules</b> create real tickets on a cadence — monthly patch
        windows, quarterly access reviews, weekly backup checks. <b>Tasks</b> are your own to-do list: no fanout,
        no SLA, optionally pinned to a ticket.
      </p>
      <h3 className="text-sm font-semibold text-fg">Recurring ticket schedules</h3>
      <HelpScreenshot src="/help/admin-ticket-schedules.png" alt="Admin → Schedules listing recurring ticket templates with cadence, next fire, and last run" />
      <div className="space-y-0">
        <Feature name="Create a schedule" roles={["Admin"]} note="Admin → Schedules. Presets: daily / weekly / monthly by day / monthly nth weekday / yearly, or a raw cron expression. Timezone-aware. End: indefinite, after N fires, or until a date." />
        <Feature name="Template" roles={["Admin"]} note="Project, title, description, impact, urgency, optional assignee + requestor, contacts, followers (auto-added every fire), and a Trove KB runbook that starts a run on every fire." />
        <Feature name="Every fire is a first-class ticket" roles="all" note="Ref, SLA policy, contacts, deduped followers, audit. ticket_schedule_runs is the ledger (ok / error). A failed fire still advances next_fire_at so a broken template never busy-loops." />
        <Feature name="Fire now" roles={["Admin"]} note="Materialize a ticket immediately to test the template." />
      </div>
      <h3 className="text-sm font-semibold text-fg">Personal tasks</h3>
      <HelpScreenshot src="/help/tasks-page.png" alt="Tasks page with pending / completed / cancelled chips and a recurring task" />
      <div className="space-y-0">
        <Feature name="Create a task" roles="all" note="/tasks, or the global New menu in the header, or from a ticket page (the task carries the ticket ref). Title + body are encrypted at rest." />
        <Feature name="One-off or recurring" roles="all" note="A single due date, or the same presets as schedules. Reschedule and skip from the row." />
        <Feature name="Dashboard My tasks card" roles="all" note="Overdue / Due today / Tomorrow with an inline complete checkbox." />
        <Feature name="Private by design" roles="all" note="Owner-scoped. Nobody is notified; tasks never appear on tickets or in audit." />
      </div>
    </div>
  );
}

function SectionAlerts({ role }) {
  const isHandler = HANDLER.includes(role);
  return (
    <div className="space-y-4">
      {isHandler ? <FullAccess /> : <PartialAccess note="You can view the Alerts page if it appears in your nav, but cannot manage rules or sources." />}
      <p className="text-sm text-fg leading-relaxed">
        The <b>Alerts</b> page is the deduped state-machined view of every alert ingested from a configured
        monitoring source. Distinct from the immutable per-event audit log — one row per
        <code>(source, external_event_id)</code> pair, transitioning <code>firing</code> → <code>recovered</code> as
        the vendor fires + clears. (v0.10.0) A fourth state, <code>acknowledged</code>, means a human has the alert's
        ticket in hand — it drops off the default Problems board without rewriting the ticket.
      </p>
      <div className="space-y-0">
        <Feature name="View alerts list + state" roles={HANDLER} />
        <Feature name="Drill into alert detail" roles={HANDLER} note="Linked ticket (if promoted), source-mapped asset, raw payload." />
        <Feature name="Promote alert → ticket manually" roles={HANDLER} />
        <Feature name="Acknowledge / unacknowledge" roles={HANDLER} note="(v0.10.0) Flips automatically when the alert's ticket leaves Open (single or bulk). A refire of the same event_id flips it back to firing. State dropdown → chip toggles on the Alerts page, plus bulk Acknowledge / Unacknowledge." />
        <Feature name="Promotion delay per source" roles={PRIV} note="(v0.10.0) Integration-wide delay before a firing alert becomes a ticket, so flapping alerts that recover inside the window never open one." />
        <Feature name="Dedup note on new pairs" roles={HANDLER} note="(v0.10.0) A new (source, event) pair lists recent tickets from the same submitter and flags rows where the same consumable was already dispatched." />
        <Feature name="Auto-promotion via alert rules" roles={PRIV} note="Admin / Manager configure rules per source: severity threshold + optional title regex → promote_ticket / notify_only / ignore." />
        <Feature name="Dashboard 'Active alerts' widget" roles={HANDLER} note="Top 8 firing alerts on the dashboard for quick triage." />
      </div>

      <h3 className="text-sm font-semibold text-fg">Uptime Kuma + monitored items (v0.11.0)</h3>
      <p className="text-sm text-fg leading-relaxed">
        Uptime Kuma is a built-in integration (<b>Admin → Integrations</b>). Kuma posts DOWN / UP events to the source's
        webhook URL: DOWN opens a ticket, UP resolves it, and Kuma sends nothing during its own maintenance windows. With a
        Kuma API key and <b>Poll live status from Kuma</b> ticked, Resolvd also reads live state and uptime about once a
        minute, which feeds status pages and monitored-item discovery.
      </p>
      <HelpScreenshot src="/help/alerts-kuma.png" alt="Admin → Integrations → Uptime Kuma source with the setup box and the Monitored items table showing state, uptime, service and project pin" />
      <div className="space-y-0">
        <Feature name="Uptime Kuma setup" roles={PRIV} note="Attach the Kuma webhook notification to individual monitors, not groups, or a group and its child will each open a ticket. Optional Kuma web URL adds Open in Uptime Kuma links." />
        <Feature name="Monitored items" roles={PRIV} note="Discovered automatically the first time an alert arrives for them. The table shows state, last seen, 24h uptime, alert count, service, and project, with a filter (All items, Not in a service, Services, Components, Not up). Forget removes an item until its next alert." />
        <Feature name="Services + components" roles={PRIV} note="Kuma groups are services; components join them automatically on their first alert, or set them here. Mark a component primary so it going down takes the service down." />
        <Feature name="Project pins" roles={PRIV} note="Pin an item to a project to send its tickets there instead of the source default. A pin beats any rule's project override; a service's pin covers its components unless they have their own." />
        <Feature name="Maintenance suppresses tickets" roles={HANDLER} note="While a Resolvd maintenance window covers an item, its alerts are recorded but don't open tickets. See Status + Maintenance." />
      </div>
      <div className="bg-surface-2 border border-border rounded-lg p-3 text-xs text-fg-muted space-y-1">
        <p className="font-semibold text-fg">Integration registry</p>
        <p>
          Built-in adapters: Zabbix (webhook + optional REST backfill), Action1 (REST poll + 429 retry + token bucket),
          Uptime Kuma (webhook + optional live-status poll).
          Anything else uses the generic webhook intake with a tabular field-map editor — map inbound JSON paths
          to Resolvd ticket fields with optional value-map lookups. No code change required to onboard a new vendor.
        </p>
      </div>
    </div>
  );
}

function SectionEscalations({ role }) {
  const isPriv = PRIV.includes(role);
  return (
    <div className="space-y-4">
      {isPriv
        ? <FullAccess />
        : <PartialAccess note="You may receive escalation pages (notify_role / reassign_role / reassign_agent) but only Admin / Manager configure the chains." />
      }
      <p className="text-sm text-fg leading-relaxed">
        <b>Escalation chains</b> fire on the four SLA triggers — <code>warning_response</code>, <code>warning_resolve</code>,
        <code>breach_response</code>, <code>breach_resolve</code> — and run per-priority + per-project step
        chains with multi-action steps. Configure at <b>Admin → Escalation policies</b>.
      </p>
      <div className="space-y-0">
        <Feature name="Configure escalation policies" roles={PRIV} />
        <Feature name="notify_role / notify_assignee / notify_user" roles="all" note="DMs the targeted user(s). notify_role is scoped to the ticket's project so Org-Wide steps don't broadcast across every project." />
        <Feature name="reassign_role / reassign_user" roles={PRIV} note="Sets assigned_to to a role's first active agent on the project, or a specific user." />
        <Feature name="reassign_agent (assignment policy)" roles={PRIV} note="Defers to the project's assignment policy — round-robin / lowest-case-load — excluding the current assignee. Falls back to any other active agent if no policy or pool is empty." />
        <Feature name="Notify on-call / Reassign to on-call" roles={PRIV} note="(v0.11.0) Page everyone currently on call, or assign the ticket to whoever is on call, from a project's rotation or the org-wide one. See On-call rotations." />
        <Feature name="bump_priority (cascade-safe)" roles={PRIV} note="Raises urgency by N tiers (clamped to a floor). Snapshots original priority into escalation_priority_snapshot so a bumped P3 → P2 still matches P3 chain rows on the next tick — no cascade into the new tier's chain." />
      </div>
      <div className="bg-surface-2 border border-border rounded-lg p-3 text-xs text-fg-muted space-y-1">
        <p className="font-semibold text-fg">Additive matching</p>
        <p>
          Org-Wide (project_id NULL) steps and project-scoped steps both apply if both exist — different from
          <em> sla_policies</em> / <em> assignment_policies</em> which pick one or the other. Use <code>priority_op</code>
          (`=`, `&lt;`, `&gt;`, `&lt;=`, `&gt;=`) to cover priority ranges with a single row.
          <code>delay_minutes</code> is the grace after the trigger before the step fires. (v0.10.0) When the
          policy pins business hours, the delay walks through the window — a 30-minute step on a 4:55 PM breach
          fires the next business morning, not at 5:25 PM.
        </p>
      </div>
    </div>
  );
}

function SectionTime({ role }) {
  const isAdmin = role === "Admin";
  const isPriv = PRIV.includes(role);
  const isHandler = HANDLER.includes(role);
  return (
    <div className="space-y-4">
      {isAdmin
        ? <FullAccess />
        : isPriv
          ? <PartialAccess note="Managers track time, see any tech's timesheet, approve billable time, and edit customer contracts. The settings at Admin → Time tracking (rules, work types, rate cards, bill types) are Admin-only." />
          : isHandler
            ? <PartialAccess note="You can run timers, log work on tickets, and see your own timesheet. Billing, approvals, and settings are Admin / Manager only." />
            : <NoAccess note="Time tracking is for handlers (Admin, Manager, Tech). It doesn't appear on tickets for your role." />}
      <p className="text-sm text-fg leading-relaxed">
        (v0.11.0) Handlers run a timer while they work a ticket and log the time with a note describing what they did.
        An Admin turns it on at <b>Admin → Time tracking</b> (<b>Enable time tracking</b>). Your logged time lives on
        the <b>Time</b> page in the left rail.
      </p>
      <HelpScreenshot src="/help/time-tracking.png" alt="Ticket page with the timer bar docked under Follow, and the Log work panel open with start, duration, stop, work type and note" />

      <h3 className="text-sm font-semibold text-fg">Timer on the ticket</h3>
      <div className="space-y-0">
        <Feature name="Timer bar" roles={HANDLER} note="On desktop it sits under the Follow button in the ticket header; on smaller screens it shows inline. Start timer, Pause, Resume, Log work, Discard, plus a running total of time logged on the ticket. Starting a timer pauses any other timer you have running." />
        <Feature name="Auto-start" roles={HANDLER} note="Admin-controlled: a timer can start when you take a ticket (assign it to yourself) and/or when you open one. Only fires when you're solo on the ticket: it's unassigned or yours, and nobody else has a timer running on it. The bar shows 'auto-started'." />
        <Feature name="Pauses on hold or resolve" roles={HANDLER} note="Moving the ticket to an on-hold or resolved status pauses the timer, and the bar says why. Nothing resumes it automatically, not even a requester reply; resume it when you pick the ticket back up." />
        <Feature name="Untouched timers are discarded" roles={HANDLER} note="Depending on the admin setting, leaving a ticket without changing its status or logging work throws the timer away (auto-started timers only, all timers, or never). Otherwise the clock keeps running after you leave." />
        <Feature name="Header timer pill" roles={HANDLER} note="Shows your running timer, or how many are paused, so a clock left on another ticket is never out of sight." />
        <Feature name="Unlogged-time warning" roles={HANDLER} note="After the admin-set number of minutes with no work logged, the bar turns amber and you get one in-app notification." />
      </div>

      <h3 className="text-sm font-semibold text-fg">Logging work</h3>
      <div className="space-y-0">
        <Feature name="Log work panel" roles={HANDLER} note="Start, duration, and stop: fill in any two and the third is worked out. A note is required (the admin sets a minimum length) and has the ✨ AI rewrite button. Pick a work type if the admin has defined any." />
        <Feature name="Log & <status>" roles={HANDLER} note="Next to the Log button, the same status menu as Post &: log the time and move the ticket in one step." />
        <Feature name="Private by default" roles={HANDLER} note="Work notes are saved as private notes only handlers can see, so they never reach the requester or vendors. The admin picks the default (private note or public comment) and whether techs can choose per entry or only Admins and Managers can." />
        <Feature name="Overlapping time" roles={HANDLER} note="Logging time that overlaps your other entries warns and asks you to confirm, is blocked, or is allowed, depending on the admin setting." />
        <Feature name="Edit / delete entries" roles={HANDLER} note="Click the logged total on the timer bar to see every entry. You can edit and delete your own; Admins and Managers can edit anyone's, and Admins can delete anyone's. Entries older than the timesheet lock (or approved) show 🔒 and only Admins and Managers can change them." />
      </div>

      <h3 className="text-sm font-semibold text-fg">Time page</h3>
      <div className="space-y-0">
        <Feature name="Timesheet" roles={HANDLER} note="One week at a time (Monday start) with ‹ › and a date picker. Totals for the week, billable time, and entry count; entries grouped by day with Non-billable, Pending, Approved, Invoiced, and Public pills." />
        <Feature name="See another tech's timesheet" roles={PRIV} note="A person picker next to the week (defaults to Me)." />
        <Feature name="Approvals tab" roles={PRIV} note="Only when MSP mode is on. One queue for billable time across every ticket: By ticket or By entry, date range, Waiting for approval / Approved, not invoiced, ticket state (Resolved / closed, Still open, Any status), tech, and customer. Select rows and Approve (or Un-approve). 'Review / edit on ticket' opens the ticket." />
        <Feature name="Time on this asset" roles={HANDLER} note="Inventory → asset detail shows time logged on tickets linked to the asset: last 30 days, last 90 days, all time, a by-month chart, and a per-tech breakdown. With billing on, Admins and Managers also see the amount billed to date." />
        <Feature name="Export time (CSV)" roles={["Admin"]} note="Admin → Time tracking → Export time. Every entry that ended in the range, with logged and billable minutes. Ticket-minimum top-ups are their own rows. With MSP mode on, it can be limited to approved time, and contract fees due in the range (flat or monthly) are added as their own rows." />
      </div>

      <h3 className="text-sm font-semibold text-fg">Billing (MSP mode)</h3>
      <p className="text-sm text-fg leading-relaxed">
        Billing settings show only when <b>Customer companies (MSP mode)</b> is on in <b>Admin → Branding</b> (off by default).
        Billable rules, rate cards, and bill types live on <b>Admin → Time tracking</b>; contracts live on each customer
        at <b>Admin → Companies → (customer) → Billing</b>. Billable is separate from visibility: a public note isn't
        automatically billable, and a private one isn't excluded from billing.
      </p>
      <HelpScreenshot src="/help/billing.png" alt="Admin → Time tracking billing cards: billable hours rules with preview, rate cards with after-hours and weekend multipliers, and bill types" />
      <div className="space-y-0">
        <Feature name="Billable hours rules" roles={["Admin"]} note="Whether new entries start billable; round each session to an increment (up, nearest, or down); minimum per session; minimum per ticket, once per ticket or once per day of work; currency. A preview shows how sample sessions bill. When the rules change, either re-price all time not yet invoiced or keep each entry at the rules in force when it was logged." />
        <Feature name="Work types" roles={["Admin"]} note="Optional labels techs pick when logging (Remote, Onsite, Travel…). With MSP mode on, a type decides whether new entries of that type start billable, and rate cards can price types differently." />
        <Feature name="Rate cards" roles={["Admin"]} note="A base rate per hour, an after-hours multiplier (time that starts outside the ticket's business hours), and a weekend multiplier (non-working days). Overrides price a work type, a tech, or a tech doing a work type; the most specific match wins. The first card is the default; customers without a contract use it." />
        <Feature name="Bill types" roles={["Admin"]} note="Hourly (billable time × the rate card), Prepaid block (draws down a block of hours; the rest bills as overage), Covered (tracked and counted but bills at $0), Non-billable. Each can carry an external code for an accounting system." />
        <Feature name="Products" roles={["Admin"]} note="Card on Admin → Time tracking. What you resell (RMM, MDR, email security, backup…): name, code (the item code in Xero), unit (seat, device, user…), monthly or one-time, your cost and your list price, with the margin shown. A product a contract has used is retired rather than deleted." />
        <Feature name="Customer prices" roles={PRIV} note="On a customer's Billing tab. Give the customer their own price for a product, e.g. a legacy rate they kept. It beats the list price on every contract of theirs, shows the margin at that price, and can carry a note. 'Back to list price' removes it." />
        <Feature name="Products on contracts" roles={PRIV} note="Add products to a contract with a quantity. Each line shows the price the customer pays (marked 'customer' when it's their own price), the total, your cost and the margin, with monthly totals. Monthly products bill on the contract's monthly day, one-time products once on the day they're added. A quantity or price change applies from the next charge; what was already invoiced keeps the quantity and price it was billed at. Removing an invoiced line ends it today instead of deleting it. Product charges appear on Xero invoices (quantity × price, with the product's item code) and as rows in the time export; cost never leaves Resolvd." />
        <Feature name="Contracts per customer" roles={PRIV} note="Name, bill type, rate card, external reference, start and end dates, notes, active. Prepaid block contracts add block hours and whether the block resets every month or never (one block for the whole term). Any contract can carry a fee: a one-time flat fee (billed on the start date) or a monthly fee (billed on the start date's day each month). Pair a flat fee with a Covered bill type for fixed-price project work — time is still tracked but costs the customer nothing — or a monthly fee with a Prepaid block for a managed-hours plan. The contract in force is marked, and block contracts show usage (Nearly used, Used up). Tickets bill to a customer when their project is linked to it, or when the ticket is pointed there directly." />
        <Feature name="Several contracts per customer" roles={PRIV} note="Each contract has a Ticket time setting: 'Bills tickets by default' (time on any of the customer's tickets that don't pick another contract), 'Only tickets that pick it' (a website block, a project) or 'No ticket time' (products and fees only; prepaid blocks always take ticket time). The contract tickets fall back to is marked Ticket default. If several bill tickets by default, the one with the latest start wins and the Billing tab warns you." />
        <Feature name="Pick a ticket's contract" roles={PRIV} note="In the ticket's entries list, next to Bills to: Customer default, any of the customer's contracts that take ticket time, or No contract (standard rate). All of the ticket's time re-prices under the choice. When a customer has more than one contract that can take time and the ticket hasn't picked, it's highlighted so you can check it. A picked contract that has ended stops pricing new time, which falls back to the customer default." />
        <Feature name="Billing on the ticket" roles={PRIV} note="In the ticket's entries list: who the time bills to (Bills to), billable and covered minutes and the amount after rules, rate card and contract, a billable checkbox per entry, and approve / unapprove per entry or for the whole ticket." />
        <Feature name="Approval" roles={["Admin"]} note="Optional: billable time needs Admin / Manager approval. Approved time locks for techs." />
        <Feature name="Prepaid block alert" roles={PRIV} note="Admins and Managers get one notification per block period when a customer's block reaches the set percentage, and another when it's used up (0 = only when used up)." />
        <Feature name="Xero connection" roles={["Admin"]} note="Card on Admin → Time tracking → Xero invoices. Register a Web app at developer.xero.com with the redirect URI shown, paste its client ID and secret, then Connect to Xero and pick the organisation. Check confirms the organisation, its base currency, and that the tax rate exists. Once connected, Preview a range and Push to Xero: each customer's invoice is created (as a draft, or approved if you choose), its time locks under Xero's invoice number, and its fees are recorded. An invoice Xero rejects is reported with Xero's reason and left unbilled, so pushing again sends only that one. Recently created invoices link straight to Xero. Disconnect any time; invoices already in Xero stay." />
        <Feature name="Xero invoices" roles={["Admin"]} note="Card on Admin → Time tracking. A CSV for Xero's sales-invoice import of everything not yet invoiced: billable time from the date range (in arrears, default last month) and contract fees and products due through the chosen month (in advance, default this month, catching up anything missed in the last year), so customers with no tickets still get their recurring charges. One invoice per customer, with a line per ticket for billed time (after-hours and overage time on their own lines), ticket minimums, and contract fees. Covered time and time inside a prepaid block bill $0 and are left off. Set the sales account code, tax rate, where the bill type code goes (item or account code), date format, due days, and the invoice prefix and next number. Preview shows each invoice and its total. After the import works, 'mark as invoiced' locks that time and records the fees so they never export again; Undo reverses it if the import failed." />
        <Feature name="Timesheets & utilization" roles={["Admin"]} note="Card on Admin → Time tracking: per tech, entries, logged, billable, non-billable, utilization, and the billed amount for a date range (defaults to last week)." />
      </div>
    </div>
  );
}

function SectionStatusPages({ role }) {
  const isPriv = PRIV.includes(role);
  const isHandler = HANDLER.includes(role);
  return (
    <div className="space-y-4">
      {isPriv
        ? <FullAccess />
        : isHandler
          ? <PartialAccess note="You can see every status page you have access to, including staff-only pages, and log maintenance. Creating and editing status pages, and deleting maintenance, is Admin / Manager only." />
          : <PartialAccess note="You can see status pages open to everyone (and any limited to projects you belong to), and subscribe to email alerts. Staff-only pages and the Maintenance log are for Admin / Manager / Tech." />}
      <p className="text-sm text-fg leading-relaxed">
        (v0.11.0) <b>Status</b> in the left rail shows curated pages of the services you monitor, with their live state.
        Items come from a monitoring integration such as Uptime Kuma (see Alerts). <b>Maintenance</b> is the log of
        planned work on those items.
      </p>

      <h3 className="text-sm font-semibold text-fg">Status pages</h3>
      <HelpScreenshot src="/help/status-pages.png" alt="Status page with the overall banner, services and components with 14-day history bars, active incidents, scheduled maintenance, and past outages" />
      <div className="space-y-0">
        <Feature name="View a status page" roles="all" note="A banner at the top (e.g. All systems operational), then sections of services. Each service shows its state, response time, TLS certificate expiry, and 24-hour / 30-day uptime, and expands to show its components. Pages refresh every minute." />
        <Feature name="14-day history bars" roles="all" note="One bar per service and component showing the last 14 days." />
        <Feature name="Active incidents, maintenance, outage history" roles="all" note="Active incidents (with their ticket, or 'No ticket yet'), scheduled and in-progress maintenance, and a list of past outages, incidents and maintenance. Outages that recovered without becoming a ticket are marked No ticket." />
        <Feature name="Components roll up into services" roles="all" note="A primary component down takes its service down; any other component down is a partial outage." />
        <Feature name="Subscribe to email alerts" roles="all" note="Subscribe on any page you can see. Choose Up / down alerts (a service or component goes down or recovers) and/or Page changes (a new service is added). Alerts are sent from Resolvd's mail server, so if that system is down, emails can't go out." />
        <Feature name="Create / edit pages" roles={PRIV} note="Name, URL slug, description, Visible to (Everyone, or Staff only: Admin, Manager, Tech), optional Limit to project members, and the items on the page. Drag to reorder sections and items; a display name overrides the monitor name." />
        <Feature name="Limit to project members" roles={PRIV} note="When any project is ticked, only members of those projects see the page (Admins and Managers always do). Combines with Visible to. The page header shows which projects it's limited to." />
      </div>

      <h3 className="text-sm font-semibold text-fg">Maintenance windows</h3>
      <HelpScreenshot src="/help/maintenance.png" alt="Maintenance page with In progress / Scheduled / Completed tabs and the Log maintenance form" />
      <div className="space-y-0">
        <Feature name="Maintenance log" roles={HANDLER} note="In progress, Scheduled, and Completed tabs. While a window is active, alerts for its items are recorded but don't open tickets." />
        <Feature name="Log maintenance" roles={HANDLER} note="Title, starts / ends (End now on an existing window), optional related ticket, project calendar, scheduled techs, affected items, plan / reason, and What was done (Markdown, fill in as you go or afterwards)." />
        <Feature name="Shown on status pages" roles="all" note="A window appears on every status page that carries one of its items, with its plan and What was done notes." />
        <Feature name="On calendars" roles={HANDLER} note="Windows go on the project calendar feed and on the calendar feeds of the scheduled techs. Subscribe opens Account Settings → Calendar." />
        <Feature name="Delete a window" roles={PRIV} />
      </div>
    </div>
  );
}

function SectionOnCall({ role }) {
  const isPriv = PRIV.includes(role);
  return (
    <div className="space-y-4">
      {isPriv
        ? <FullAccess />
        : <PartialAccess note="You may be paged or assigned tickets while you're on call, but only Admin / Manager set up rotations." />}
      <p className="text-sm text-fg leading-relaxed">
        (v0.11.0) <b>On-call rotations</b> decide who escalations reach out of hours. Configure at
        <b> Admin → On-call rotations</b>. Members take turns, one shift each, starting at the first handoff.
      </p>
      <HelpScreenshot src="/help/oncall.png" alt="Admin → On-call rotations with a rotation's members, who is on call now, upcoming shifts, and overrides" />
      <div className="space-y-0">
        <Feature name="Create a rotation" roles={PRIV} note="Name, scope (one project, or Org-wide for any project without its own rotation), shift length (Daily, Weekly, Every 2 weeks, or a number of hours), first handoff (member 1 starts here, in your local time), and members in rotation order." />
        <Feature name="On call now + upcoming shifts" roles={PRIV} note="Each rotation shows who is on call and the next shifts." />
        <Feature name="Overrides" roles={PRIV} note="Put someone else on call for a window (swaps, leave cover), with an optional note." />
        <Feature name="Notify on-call / Reassign to on-call" roles={PRIV} note="Escalation step actions (Admin → Escalations). A project's own rotations answer for its tickets; otherwise the org-wide ones do. With several rotations in a scope (primary and secondary), notify pages everyone on call and reassign picks the first." />
        <Feature name="Nobody on call" roles="all" note="A step with nobody on call waits and retries until someone is." />
      </div>
    </div>
  );
}

const SECTIONS = [
  { id: "overview",       label: "Overview & Roles",    icon: "🗺" },
  { id: "dashboard",      label: "Dashboard",            icon: "🏠" },
  { id: "ticket-list",    label: "Ticket List",          icon: "📋" },
  { id: "new-ticket",     label: "New Ticket",           icon: "➕" },
  { id: "ticket-detail",  label: "Ticket Detail",        icon: "🎫" },
  { id: "notes",          label: "Notes (handler-only)", icon: "📝" },
  { id: "projects",       label: "Projects",             icon: "📁" },
  { id: "inventory",      label: "Inventory + Assets",   icon: "🖥" },
  { id: "consumables",    label: "Consumables",          icon: "🧰" },
  { id: "kb",             label: "Knowledge Base",       icon: "📚" },
  { id: "forms",          label: "Forms + Fields",       icon: "🧾" },
  { id: "schedules",      label: "Schedules + Tasks",    icon: "🔁" },
  { id: "time",           label: "Time + Billing",       icon: "⌛" },
  { id: "status-pages",   label: "Status + Maintenance", icon: "📶" },
  { id: "alerts",         label: "Alerts",               icon: "🚨" },
  { id: "admin",          label: "Admin Panel",          icon: "⚙" },
  { id: "notifications",  label: "Notifications",        icon: "🔔" },
  { id: "sla",            label: "SLA tracker",          icon: "⏱" },
  { id: "escalations",    label: "Escalation chains",    icon: "⛓" },
  { id: "oncall",         label: "On-call rotations",    icon: "📟" },
  { id: "ai-assist",      label: "AI Assist",            icon: "✨" },
  { id: "mentions",       label: "@Mentions",            icon: "@" },
  { id: "markdown",       label: "Markdown Formatting",  icon: "✏" },
  { id: "security",       label: "Login security",       icon: "🛡" },
  { id: "support-role",   label: "Support Access",       icon: "🔐" },
  { id: "account",        label: "Account Settings",     icon: "👤" },
];

function renderSection(id, role) {
  switch (id) {
    case "overview":      return <SectionOverview role={role} />;
    case "dashboard":     return <SectionDashboard role={role} />;
    case "ticket-list":   return <SectionTicketList role={role} />;
    case "new-ticket":    return <SectionNewTicket role={role} />;
    case "ticket-detail": return <SectionTicketDetail role={role} />;
    case "notes":         return <SectionNotes role={role} />;
    case "projects":      return <SectionProjects role={role} />;
    case "inventory":     return <SectionInventory role={role} />;
    case "consumables":   return <SectionConsumables role={role} />;
    case "kb":            return <SectionKb role={role} />;
    case "forms":         return <SectionForms role={role} />;
    case "schedules":     return <SectionSchedules role={role} />;
    case "time":          return <SectionTime role={role} />;
    case "status-pages":  return <SectionStatusPages role={role} />;
    case "alerts":        return <SectionAlerts role={role} />;
    case "admin":         return <SectionAdmin role={role} />;
    case "notifications": return <SectionNotifications role={role} />;
    case "sla":           return <SectionSla role={role} />;
    case "escalations":   return <SectionEscalations role={role} />;
    case "oncall":        return <SectionOnCall role={role} />;
    case "ai-assist":     return <SectionAiAssist role={role} />;
    case "mentions":      return <SectionMentions role={role} />;
    case "markdown":      return <SectionMarkdown role={role} />;
    case "security":      return <SectionSecurity role={role} />;
    case "support-role":  return <SectionSupport role={role} />;
    case "account":       return <SectionAccount role={role} />;
    default:              return null;
  }
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default function Help() {
  const { user } = useAuth();
  const role = user?.role || "Submitter";
  const [active, setActive] = useState("overview");

  const activeSection = SECTIONS.find(s => s.id === active);

  return (
    <PageShell variant="standard" className="space-y-4">
      <div>
        <h1 className="text-xl font-bold text-fg">Help &amp; Documentation</h1>
        <p className="text-xs text-fg-muted mt-0.5">
          Content shown for your role: <RolePill role={role} />
        </p>
      </div>

      <div className="flex flex-col md:flex-row gap-4 items-start">
        {/* Sidebar */}
        <nav className="w-full md:w-48 flex-shrink-0 bg-surface border border-border rounded-lg overflow-hidden">
          {SECTIONS.map(s => (
            <button
              key={s.id}
              onClick={() => setActive(s.id)}
              className={`w-full flex items-center gap-2 px-3 py-2.5 text-sm text-left transition-colors border-b border-border last:border-0 ${
                active === s.id
                  ? "bg-brand/10 text-brand font-medium"
                  : "text-fg-muted hover:bg-surface-2 hover:text-fg"
              }`}
            >
              <span className="text-base w-5 text-center">{s.icon}</span>
              {s.label}
            </button>
          ))}
        </nav>

        {/* Content */}
        <div className="flex-1 min-w-0 bg-surface border border-border rounded-lg p-5">
          <h2 className="text-base font-bold text-fg mb-4 flex items-center gap-2">
            <span>{activeSection?.icon}</span>
            {activeSection?.label}
          </h2>
          {renderSection(active, role)}
        </div>
      </div>
    </PageShell>
  );
}
