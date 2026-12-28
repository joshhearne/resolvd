const { pool } = require('./pool');
const { DEFAULT_NOTIFICATION_PREFS, DEFAULT_EMAIL_DIGEST } = require('../services/notificationPrefs');

async function initSchema() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        entra_oid TEXT UNIQUE,
        display_name TEXT,
        email TEXT,
        upn TEXT,
        role TEXT NOT NULL DEFAULT 'Viewer',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        last_login TIMESTAMPTZ
      )
    `);

    // Multi-provider auth columns (idempotent — safe to run on existing DBs)
    await client.query(`ALTER TABLE users ALTER COLUMN entra_oid DROP NOT NULL`).catch(() => {});
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_provider TEXT NOT NULL DEFAULT 'entra'`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT UNIQUE`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_updated_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_secret TEXT`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS invited_by INTEGER REFERENCES users(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_provider TEXT`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_count INTEGER NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_picture_filename TEXT`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS invite_tokens (
        id SERIAL PRIMARY KEY,
        token_hash TEXT UNIQUE NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'Viewer',
        invited_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        intended_provider TEXT NOT NULL DEFAULT 'local',
        expires_at TIMESTAMPTZ NOT NULL,
        accepted_at TIMESTAMPTZ,
        accepted_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_invite_email ON invite_tokens(email)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id SERIAL PRIMARY KEY,
        token_hash TEXT UNIQUE NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_pwreset_user ON password_reset_tokens(user_id)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_mfa_recovery_user ON mfa_recovery_codes(user_id)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS auth_settings (
        id INTEGER PRIMARY KEY DEFAULT 1,
        entra_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        entra_allow_personal BOOLEAN NOT NULL DEFAULT FALSE,
        google_enabled BOOLEAN NOT NULL DEFAULT FALSE,
        google_workspace_domain TEXT,
        google_allow_consumer BOOLEAN NOT NULL DEFAULT FALSE,
        local_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        mfa_required_roles TEXT NOT NULL DEFAULT '',
        email_backend TEXT NOT NULL DEFAULT 'graph',
        smtp_host TEXT,
        smtp_port INTEGER,
        smtp_user TEXT,
        smtp_password TEXT,
        smtp_secure BOOLEAN NOT NULL DEFAULT TRUE,
        smtp_from TEXT,
        google_mail_from TEXT,
        invite_ttl_hours INTEGER NOT NULL DEFAULT 168,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT auth_settings_single CHECK (id = 1)
      )
    `);
    await client.query(`INSERT INTO auth_settings (id) VALUES (1) ON CONFLICT DO NOTHING`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS projects (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        prefix TEXT UNIQUE NOT NULL,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        ticket_counter INTEGER NOT NULL DEFAULT 0,
        created_by INTEGER REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS project_members (
        id SERIAL PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role_override TEXT,
        added_by INTEGER REFERENCES users(id),
        added_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(project_id, user_id)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS tickets (
        id SERIAL PRIMARY KEY,
        project_id INTEGER REFERENCES projects(id),
        internal_ref TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        submitted_by INTEGER REFERENCES users(id),
        assigned_to INTEGER REFERENCES users(id),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        impact INTEGER NOT NULL DEFAULT 2,
        urgency INTEGER NOT NULL DEFAULT 2,
        computed_priority INTEGER NOT NULL DEFAULT 3,
        priority_override INTEGER,
        effective_priority INTEGER NOT NULL DEFAULT 3,
        internal_status TEXT NOT NULL DEFAULT 'Open',
        external_status TEXT NOT NULL DEFAULT 'Unacknowledged',
        external_ticket_ref TEXT,
        external_updated_at TIMESTAMPTZ,
        blocker_type TEXT,
        blocked_by_ticket INTEGER REFERENCES tickets(id),
        internal_blocker_note TEXT,
        flagged_for_review BOOLEAN NOT NULL DEFAULT FALSE,
        review_note TEXT
      )
    `);

    // Migrate existing tickets table if project_id column missing
    await client.query(`
      ALTER TABLE tickets ADD COLUMN IF NOT EXISTS project_id INTEGER REFERENCES projects(id)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS comments (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id),
        body TEXT NOT NULL,
        is_internal BOOLEAN NOT NULL DEFAULT TRUE,
        is_system BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id),
        action TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        note TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS saved_views (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        filters JSONB NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS attachments (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id),
        filename TEXT NOT NULL,
        original_name TEXT NOT NULL,
        mimetype TEXT,
        size INTEGER,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_attachments_ticket ON attachments(ticket_id)`);
    await client.query(`ALTER TABLE attachments ADD COLUMN IF NOT EXISTS comment_id INTEGER REFERENCES comments(id) ON DELETE SET NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_attachments_comment ON attachments(comment_id)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS branding (
        id INTEGER PRIMARY KEY DEFAULT 1,
        site_name TEXT NOT NULL DEFAULT 'Resolvd',
        tagline TEXT NOT NULL DEFAULT 'Track every issue. Close every loop.',
        logo_filename TEXT,
        primary_color TEXT NOT NULL DEFAULT '#16a34a',
        show_powered_by BOOLEAN NOT NULL DEFAULT TRUE,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT single_row CHECK (id = 1)
      )
    `);
    await client.query(`INSERT INTO branding (id) VALUES (1) ON CONFLICT DO NOTHING`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS logo_on_dark BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS accent_override_enabled BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS phonetic_readback_enabled BOOLEAN NOT NULL DEFAULT TRUE`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS logo_designed_for TEXT NOT NULL DEFAULT 'light' CHECK (logo_designed_for IN ('light','dark'))`);
    // Custom favicon doubles as the PWA / iOS home-screen icon. Stored as
    // a filename in UPLOADS_DIR; served at /api/branding/favicon.
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS favicon_filename TEXT`);
    // Per-mode branding. primary_color (with accent_override_enabled) is the
    // light-mode accent; the dark-mode accent and both text-on-accent colors
    // are optional (NULL = derived from the other mode / auto black-or-white).
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS accent_dark TEXT`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS accent_fg_light TEXT`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS accent_fg_dark TEXT`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS logo_dark_filename TEXT`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS favicon_dark_filename TEXT`);
    // Custom footer credit shown alongside (or instead of) "Powered by".
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS footer_name TEXT`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS footer_url TEXT`);
    // Localization controls (admin-set, applies org-wide). UI uses these
    // to render dates/times; reports always use ISO regardless of style.
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS date_style TEXT NOT NULL DEFAULT 'iso' CHECK (date_style IN ('iso','us','eu'))`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS time_style TEXT NOT NULL DEFAULT 'iso' CHECK (time_style IN ('iso','12h'))`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'UTC'`);
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS has_external_vendor BOOLEAN NOT NULL DEFAULT TRUE`);
    // Optional default assignee for new tickets in this project. Cleared
    // (SET NULL) when the user is deleted; eligibility (submitter+ role)
    // is enforced at write time, not by the FK.
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS default_assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL`);
    // Private tickets: agents on this project see only tickets assigned to
    // them (plus their own submissions and tickets they follow). Admin /
    // Manager, globally or by project role override, still see them all.
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS private_tickets BOOLEAN NOT NULL DEFAULT FALSE`);
    // Ticket import: the ticket's id in the system it came from. Kept for
    // search and so re-importing the same file skips what's already here.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS legacy_ref TEXT`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_legacy_ref ON tickets(project_id, legacy_ref) WHERE legacy_ref IS NOT NULL`);
    // Project management mode: the project is planned work rather than a
    // support queue. Tickets get a planned start (start_at) next to due_at,
    // and can block one another (ticket_dependencies: blocker → blocked).
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS project_management BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS start_at TIMESTAMPTZ`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_dependencies (
        id SERIAL PRIMARY KEY,
        blocker_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        blocked_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (blocker_id, blocked_id),
        CHECK (blocker_id <> blocked_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_dependencies_blocked ON ticket_dependencies(blocked_id)`);
    // Priority & Scheduling (project-management projects). Impact and
    // urgency on a 5-step "less → more" scale; they drive the 1–5
    // priority (services/priorityMatrix.js). The legacy 3-step
    // impact/urgency columns are kept in step so other views still read.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS impact_level SMALLINT`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS urgency_level SMALLINT`);
    await client.query(`DO $$ BEGIN
      ALTER TABLE tickets ADD CONSTRAINT tickets_impact_level_check CHECK (impact_level BETWEEN 1 AND 5);
    EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    await client.query(`DO $$ BEGIN
      ALTER TABLE tickets ADD CONSTRAINT tickets_urgency_level_check CHECK (urgency_level BETWEEN 1 AND 5);
    EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    // Time needed, in business time (services/schedule.js).
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS estimate_value NUMERIC(10,2)`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS estimate_unit TEXT`);
    await client.query(`DO $$ BEGIN
      ALTER TABLE tickets ADD CONSTRAINT tickets_estimate_unit_check CHECK (estimate_unit IN ('minutes','hours','days'));
    EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    // Default unit for time needed: per project (NULL = org default), and
    // org-wide on time_tracking_settings (added with that table below).
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS estimate_default_unit TEXT`);
    // Statuses this project doesn't use (status ids; see services/projectStatuses.js).
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS disabled_status_ids INTEGER[] NOT NULL DEFAULT '{}'`);
    // Workstreams: lettered sub-series of ticket numbers (services/workstreams.js).
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS workstreams_enabled BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS project_workstreams (
        id SERIAL PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        code TEXT NOT NULL CHECK (code ~ '^[A-Z]{1,2}$'),
        title TEXT NOT NULL,
        counter INTEGER NOT NULL DEFAULT 0,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (project_id, code)
      )
    `);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS workstream_id INTEGER REFERENCES project_workstreams(id) ON DELETE SET NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_workstream ON tickets(workstream_id) WHERE workstream_id IS NOT NULL`);
    await client.query(`DO $$ BEGIN
      ALTER TABLE projects ADD CONSTRAINT projects_estimate_default_unit_check CHECK (estimate_default_unit IN ('minutes','hours','days'));
    EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    // Per-project mention/follower scope overrides. NULL means "inherit
    // the org-wide default from branding". TRUE/FALSE explicitly overrides
    // it for this project. Admins (global role) bypass the gate either way.
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS restrict_followers_to_members BOOLEAN`);
    await client.query(`ALTER TABLE projects ALTER COLUMN restrict_followers_to_members DROP NOT NULL`);
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS restrict_mentions_to_members BOOLEAN`);
    // When TRUE, every newly-activated user (SSO first login or invite
    // acceptance) is automatically added as a project member. Useful for
    // org-wide queues like the helpdesk / incident project where every
    // employee should be able to file or follow.
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS auto_add_new_users BOOLEAN NOT NULL DEFAULT FALSE`);

    // BYO-AI project context: admin-authored markdown that gets prepended
    // to the AI rewrite system prompt for tickets in this project. Lets
    // the model speak the project's lingo (sites, integrations, glossary)
    // without the user having to rewrite every reference. Per-project
    // toggle so admins can disable it on noisy projects without losing
    // the authored content.
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS ai_context_md TEXT`);
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS ai_context_enabled BOOLEAN NOT NULL DEFAULT TRUE`);

    // Ticket-asset linking. Off by default — admins opt in per project.
    // asset_company_ids = empty array means "any asset", non-empty
    // restricts pickable assets to those companies (MSP isolation).
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS allow_asset_linking BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS asset_company_ids INTEGER[] NOT NULL DEFAULT '{}'::int[]`);
    // Global defaults (admin panel). Apply when a project hasn't set its
    // own value. Defaults TRUE so a fresh install is locked down.
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS default_restrict_followers BOOLEAN NOT NULL DEFAULT TRUE`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS default_restrict_mentions BOOLEAN NOT NULL DEFAULT TRUE`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS default_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL`);
    // Per-user QoL preferences stored as JSONB. Free-form so we can add
    // new toggles without schema migrations. Frontend reads via /auth/me.
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS preferences JSONB NOT NULL DEFAULT '{}'::jsonb`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_followers (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(ticket_id, user_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_followers_ticket ON ticket_followers(ticket_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_followers_user ON ticket_followers(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(internal_status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_priority ON tickets(effective_priority)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_project ON tickets(project_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_audit_ticket ON audit_log(ticket_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_comments_ticket ON comments(ticket_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_saved_views_user ON saved_views(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_project_members_user ON project_members(user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_project_members_project ON project_members(project_id)`);
    // is_agent marks a member as eligible for ticket assignment within
    // this project. Replaces the previous role-based filter (which
    // assumed Admin/Manager/Tech == assignable everywhere). A user can
    // be an agent on one project but not another. Org-default policies
    // (project_id IS NULL) treat anyone who is an agent on ANY project
    // as a candidate.
    await client.query(`ALTER TABLE project_members ADD COLUMN IF NOT EXISTS is_agent BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_project_members_agent ON project_members(project_id) WHERE is_agent = TRUE`);

    // Per-user starred projects. Used by Projects + KB index pages to
    // float favored projects to the top and (eventually) by anywhere
    // else that lists projects. Composite PK + cascade keeps the table
    // self-cleaning: deleting the user or project removes the row.
    // Membership is NOT enforced here — admins can star projects they
    // aren't members of (they see all projects); per-page list queries
    // already filter to accessible projects so unreachable stars become
    // dead rows harmlessly until the user re-stars somewhere visible.
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_starred_projects (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, project_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_starred_user ON user_starred_projects(user_id)`);

    // Status configuration tables (advisory transitions, suggested mappings).
    await client.query(`
      CREATE TABLE IF NOT EXISTS statuses (
        id SERIAL PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('internal', 'external')),
        name TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#6b7280',
        sort_order INTEGER NOT NULL DEFAULT 100,
        is_initial BOOLEAN NOT NULL DEFAULT FALSE,
        is_terminal BOOLEAN NOT NULL DEFAULT FALSE,
        is_blocker BOOLEAN NOT NULL DEFAULT FALSE,
        semantic_tag TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(kind, name)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_statuses_kind ON statuses(kind, sort_order)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS status_transitions (
        from_status_id INTEGER NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
        to_status_id INTEGER NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
        PRIMARY KEY (from_status_id, to_status_id)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS status_mappings (
        id SERIAL PRIMARY KEY,
        internal_status_id INTEGER NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
        external_status_id INTEGER NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'suggest' CHECK (kind IN ('suggest', 'mirror')),
        UNIQUE(internal_status_id, external_status_id)
      )
    `);

    // Seed default statuses on first run only.
    const existing = await client.query('SELECT COUNT(*) AS cnt FROM statuses');
    if (parseInt(existing.rows[0].cnt, 10) === 0) {
      const seedInternal = [
        ['Open',                 '#2563eb', 10,  true,  false, false, null],
        ['In Progress',          '#0891b2', 20,  false, false, false, 'in_progress'],
        ['Awaiting Input',       '#d97706', 30,  false, false, true,  null],
        ['Pending Review',       '#7c3aed', 40,  false, false, false, null],
        ['Closed',               '#16a34a', 50,  false, true,  false, null],
        ['Reopened',             '#dc2626', 60,  false, false, false, 'reopened'],
      ];
      const seedExternal = [
        ['Unacknowledged',       '#6b7280', 10,  true,  false, false, null],
        ['Acknowledged',         '#2563eb', 20,  false, false, false, null],
        ['In Progress',          '#0891b2', 30,  false, false, false, null],
        ['Resolved',             '#16a34a', 40,  false, true,  false, null],
        ['Rejected',             '#dc2626', 50,  false, true,  false, null],
      ];
      for (const [name, color, ord, init, term, blocker, tag] of seedInternal) {
        await client.query(
          `INSERT INTO statuses (kind, name, color, sort_order, is_initial, is_terminal, is_blocker, semantic_tag)
             VALUES ('internal', $1, $2, $3, $4, $5, $6, $7)`,
          [name, color, ord, init, term, blocker, tag]
        );
      }
      for (const [name, color, ord, init, term, blocker, tag] of seedExternal) {
        await client.query(
          `INSERT INTO statuses (kind, name, color, sort_order, is_initial, is_terminal, is_blocker, semantic_tag)
             VALUES ('external', $1, $2, $3, $4, $5, $6, $7)`,
          [name, color, ord, init, term, blocker, tag]
        );
      }
    }

    // Rename legacy status label if it exists from an older install.
    await client.query(`
      UPDATE statuses SET name = 'Awaiting Input'
      WHERE kind = 'internal' AND name = 'Awaiting MOT Input'
    `);

    // Auto-close timer column on statuses (null = never auto-close).
    // Used together with semantic_tag='resolved_pending_close' to
    // auto-promote tickets to Closed after N days in that state.
    await client.query(`ALTER TABLE statuses ADD COLUMN IF NOT EXISTS auto_close_after_days INTEGER`);
    // Per-status toggle: include in the comment composer "Post & …"
    // dropdown. Default TRUE so existing deployments keep showing
    // everything. Admin can uncheck statuses that shouldn't be reachable
    // via the comment shortcut (e.g. Open, Reopened, internal-only
    // workflow stops).
    await client.query(`ALTER TABLE statuses ADD COLUMN IF NOT EXISTS show_in_post_actions BOOLEAN NOT NULL DEFAULT TRUE`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ`);
    // One-shot backfill: any ticket in a terminal status (Closed, etc.)
    // with resolved_at IS NULL gets stamped to updated_at. Without this,
    // SLA tickWarnings / tickBreaches keep matching closed tickets
    // (their filter is `resolved_at IS NULL`) and re-fire on every tick
    // after a rebuild. Idempotent — re-runs hit zero rows.
    await client.query(`
      UPDATE tickets t
         SET resolved_at = COALESCE(t.updated_at, NOW())
        FROM statuses s
       WHERE s.kind = 'internal'
         AND s.name = t.internal_status
         AND s.is_terminal = TRUE
         AND t.resolved_at IS NULL
    `).catch((err) => console.error('resolved_at backfill failed:', err.message));
    // Optional follow-up reminder set by an admin while a ticket sits in
    // a resolved_pending_close state. Cleared on status change away from
    // that state and when the reminder has fired.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS followup_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS followup_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL`);

    // Seed Resolved (semantic_tag=resolved_pending_close, default 3 days)
    // and On Hold (internal blocker distinct from Awaiting Input which
    // tracks external/vendor blocks).
    await client.query(`
      INSERT INTO statuses (kind, name, color, sort_order, is_initial, is_terminal, is_blocker, semantic_tag, auto_close_after_days)
      VALUES ('internal', 'Resolved', '#10b981', 45, FALSE, FALSE, FALSE, 'resolved_pending_close', 3)
      ON CONFLICT (kind, name) DO NOTHING
    `);
    // Tag the seeded "Pending Review" status so follow-up reminders show
    // up only on review states. Idempotent — only sets the tag if it
    // hasn't already been assigned by an admin.
    await client.query(`
      UPDATE statuses SET semantic_tag = 'pending_review'
       WHERE kind = 'internal' AND name = 'Pending Review' AND semantic_tag IS NULL
    `);
    // Tag "Awaiting Input" as the external-block companion to On Hold's
    // internal-block tag. Lets future logic differentiate vendor/customer
    // waits from internal team waits without name-matching.
    await client.query(`
      UPDATE statuses SET semantic_tag = 'awaiting_input'
       WHERE kind = 'internal' AND name = 'Awaiting Input' AND semantic_tag IS NULL
    `);
    await client.query(`
      INSERT INTO statuses (kind, name, color, sort_order, is_initial, is_terminal, is_blocker, semantic_tag)
      VALUES ('internal', 'On Hold', '#f59e0b', 33, FALSE, FALSE, TRUE, 'on_hold')
      ON CONFLICT (kind, name) DO NOTHING
    `);
    // Acknowledged: the status alert-sourced tickets land in when an
    // admin tries to Close them while the underlying alert is still
    // firing. Distinct from Suppressed (which hides) — the ticket
    // stays visible on boards but signals "we see it, working on it
    // or accepting it as known". A subsequent refire of the same alert
    // event id will reopen the ticket out of this state.
    await client.query(`
      INSERT INTO statuses (kind, name, color, sort_order, is_initial, is_terminal, is_blocker, semantic_tag)
      VALUES ('internal', 'Acknowledged', '#0ea5e9', 25, FALSE, FALSE, FALSE, 'acknowledged')
      ON CONFLICT (kind, name) DO NOTHING
    `);

    // Settings store for inbound auto-reopen gratitude phrases.
    await client.query(`
      CREATE TABLE IF NOT EXISTS auto_resolve_settings (
        id INTEGER PRIMARY KEY DEFAULT 1,
        gratitude_phrases TEXT[] NOT NULL DEFAULT ARRAY[
          'thanks', 'thank you', 'thx', 'ty', 'cheers',
          'appreciate it', 'appreciated', 'much appreciated', 'great, thanks'
        ]::TEXT[],
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT auto_resolve_single CHECK (id = 1)
      )
    `);
    await client.query(`INSERT INTO auto_resolve_settings (id) VALUES (1) ON CONFLICT DO NOTHING`);

    // Encryption foundation (Phase 1). Default mode 'off' — no read/write
    // paths consult these columns yet. Backfill script populates *_enc
    // shadow columns once a key is configured; Phase 2 flips reads/writes.
    await client.query(`
      CREATE TABLE IF NOT EXISTS encryption_settings (
        id INTEGER PRIMARY KEY DEFAULT 1,
        mode TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off','standard','vault')),
        kms_provider TEXT NOT NULL DEFAULT 'local',
        active_kek_id TEXT NOT NULL DEFAULT 'local:v1',
        backfill_completed_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        CONSTRAINT encryption_settings_single CHECK (id = 1)
      )
    `);
    await client.query(`INSERT INTO encryption_settings (id) VALUES (1) ON CONFLICT DO NOTHING`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS encryption_keys (
        kek_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL DEFAULT 'local',
        label TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        retired_at TIMESTAMPTZ
      )
    `);
    await client.query(`
      INSERT INTO encryption_keys (kek_id, provider, label)
      VALUES ('local:v1', 'local', 'initial local KEK')
      ON CONFLICT DO NOTHING
    `);

    // Generic-name rename pass (must run BEFORE the encrypted-shadow
    // ADD COLUMNs below, otherwise both old and new columns collide).
    // Legacy: mot_ref / coastal_status / coastal_updated_at /
    // mot_blocker_note(_enc) → internal_ref / external_status /
    // external_updated_at / internal_blocker_note(_enc).
    {
      const renames = [
        ['mot_ref', 'internal_ref'],
        ['coastal_status', 'external_status'],
        ['coastal_updated_at', 'external_updated_at'],
        ['mot_blocker_note', 'internal_blocker_note'],
        ['mot_blocker_note_enc', 'internal_blocker_note_enc'],
      ];
      for (const [oldName, newName] of renames) {
        const has = await client.query(`
          SELECT 1 FROM information_schema.columns
           WHERE table_name = 'tickets' AND column_name = $1
        `, [oldName]);
        if (has.rows[0]) {
          await client.query(`ALTER TABLE tickets RENAME COLUMN ${oldName} TO ${newName}`);
        }
      }
      await client.query(
        `UPDATE tickets SET blocker_type = 'internal_input' WHERE blocker_type = 'mot_input'`
      );
    }

    // Shadow ciphertext columns. Plaintext stays until Phase 2 cutover.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS title_enc BYTEA`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS description_enc BYTEA`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS review_note_enc BYTEA`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS internal_blocker_note_enc BYTEA`);
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS body_enc BYTEA`);
    await client.query(`ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS old_value_enc BYTEA`);
    await client.query(`ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS new_value_enc BYTEA`);
    await client.query(`ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS note_enc BYTEA`);
    // Attachments: encrypt original_name in DB; file content on disk handled
    // separately in Phase 2 with a sidecar blob layout.
    await client.query(`ALTER TABLE attachments ADD COLUMN IF NOT EXISTS original_name_enc BYTEA`);
    await client.query(`ALTER TABLE attachments ADD COLUMN IF NOT EXISTS encrypted_at_rest BOOLEAN NOT NULL DEFAULT FALSE`);

    // Drop NOT NULL on plaintext columns that get NULLed under standard mode.
    // App-layer validation enforces non-empty input on writes.
    await client.query(`ALTER TABLE tickets ALTER COLUMN title DROP NOT NULL`).catch(() => {});
    await client.query(`ALTER TABLE comments ALTER COLUMN body DROP NOT NULL`).catch(() => {});
    await client.query(`ALTER TABLE attachments ALTER COLUMN original_name DROP NOT NULL`).catch(() => {});

    // Blind index: HMAC-of-tokens for ticket title under encrypted mode.
    // Restores word-level search without exposing plaintext.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS title_blind_idx TEXT[]`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_title_blind ON tickets USING GIN (title_blind_idx)`);

    // Phase 3: JIT support access. Tenant admin approves time-bound access
    // grants for support users; the live `effective_status` is computed at
    // query time from columns + clock so no background job is required.
    await client.query(`
      CREATE TABLE IF NOT EXISTS support_access_grants (
        id SERIAL PRIMARY KEY,
        support_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        requested_by_email TEXT,
        reason TEXT,
        scope TEXT NOT NULL DEFAULT 'read' CHECK (scope IN ('read','read_write')),
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','active','revoked','denied')),
        approved_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        approved_at TIMESTAMPTZ,
        expires_at TIMESTAMPTZ,
        revoked_at TIMESTAMPTZ,
        revoked_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_support_grants_status ON support_access_grants(status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_support_grants_user ON support_access_grants(support_user_id)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS support_access_log (
        id BIGSERIAL PRIMARY KEY,
        grant_id INTEGER REFERENCES support_access_grants(id) ON DELETE SET NULL,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        action TEXT NOT NULL,
        target_table TEXT,
        target_id INTEGER,
        ip TEXT,
        user_agent TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_support_log_grant ON support_access_log(grant_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_support_log_created ON support_access_log(created_at DESC)`);

    // CRM: external companies and contacts attached to tickets via
    // projects with has_external_vendor=true. Names/emails/phones/notes
    // encrypt via shadow columns; contacts.email_blind_idx is a single-
    // token HMAC so the inbound webhook can resolve sender → contact
    // without needing plaintext.
    await client.query(`
      CREATE TABLE IF NOT EXISTS companies (
        id SERIAL PRIMARY KEY,
        project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT,
        name_enc BYTEA,
        domain TEXT,
        notes TEXT,
        notes_enc BYTEA,
        is_archived BOOLEAN NOT NULL DEFAULT FALSE,
        created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_companies_project ON companies(project_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_companies_domain ON companies(domain)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS contacts (
        id SERIAL PRIMARY KEY,
        company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name TEXT,
        name_enc BYTEA,
        email TEXT,
        email_enc BYTEA,
        email_blind_idx TEXT,
        phone TEXT,
        phone_enc BYTEA,
        role_title TEXT,
        notes TEXT,
        notes_enc BYTEA,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_contacts_company ON contacts(company_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_contacts_email_blind ON contacts(email_blind_idx)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_contacts_active ON contacts(is_active)`);

    // Companies are now multi-modal:
    //   vendor   — external party we escalate to (existing default).
    //              project_id stays mandatory at the app layer for vendors
    //              to keep the existing per-project escalation flow intact.
    //   customer — external party we *serve* (MSP mode). project_id may be
    //              NULL; multi-project linkage rides on company_projects.
    //   internal — your own org's units (Internal IT, DevOps, dept). No
    //              external contacts; members are real users; tracks
    //              physical locations.
    await client.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'vendor'`);
    await client.query(`ALTER TABLE companies DROP CONSTRAINT IF EXISTS companies_kind_check`);
    await client.query(`ALTER TABLE companies ADD CONSTRAINT companies_kind_check CHECK (kind IN ('vendor','customer','internal'))`);
    await client.query(`ALTER TABLE companies ALTER COLUMN project_id DROP NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_companies_kind ON companies(kind)`);

    // Locations — physical sites, primarily for internal companies but
    // available on customers too (MSPs track multi-site customers).
    // location_code is optional shorthand (e.g. "HQ", "EAST"). use_extensions
    // flips the contact-create UX: pre-fill phone from location, ask only
    // for ext. is_primary drives default selection in pickers.
    await client.query(`
      CREATE TABLE IF NOT EXISTS locations (
        id SERIAL PRIMARY KEY,
        company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        location_code TEXT,
        address TEXT,
        timezone TEXT,
        phone TEXT,
        use_extensions BOOLEAN NOT NULL DEFAULT FALSE,
        is_primary BOOLEAN NOT NULL DEFAULT FALSE,
        is_archived BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_locations_company ON locations(company_id)`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_locations_one_primary
      ON locations(company_id) WHERE is_primary = TRUE AND is_archived = FALSE`);
    // A site whose own number can't take extensions (use_extensions off)
    // can name another site of the same company whose main line reaches
    // the same extensions (e.g. a shared phone system answered at
    // Corporate). NULL = extensions at this site are internal use only.
    await client.query(`ALTER TABLE locations ADD COLUMN IF NOT EXISTS extension_location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL`);

    // Internal/customer companies can attribute Resolvd users to themselves.
    // role kept as a free-text label for now; bare list w/ optional location.
    await client.query(`
      CREATE TABLE IF NOT EXISTS company_members (
        company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL,
        role_label TEXT,
        added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (company_id, user_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_company_members_user ON company_members(user_id)`);

    // Customer-kind multi-project mapping. One customer org might span
    // their helpdesk, infra, and security projects. Vendors stick with
    // companies.project_id for now.
    await client.query(`
      CREATE TABLE IF NOT EXISTS company_projects (
        company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        PRIMARY KEY (company_id, project_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_company_projects_project ON company_projects(project_id)`);

    // Contacts can attach to a specific location for routing + extension
    // pre-fill. extension lives alongside phone for compactness.
    await client.query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS extension TEXT`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_contacts_location ON contacts(location_id)`);

    // Phone numbers for click-to-call (#153). A person's direct line (DID)
    // and mobile are sensitive (encrypted via services/fields.js when
    // encryption is on); the extension goes with their location's main
    // line (locations.phone). Contacts already had phone (= direct line)
    // and extension; they gain a mobile.
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_direct TEXT`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_direct_enc BYTEA`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_extension TEXT`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_mobile TEXT`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_mobile_enc BYTEA`);
    await client.query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS mobile TEXT`);
    await client.query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS mobile_enc BYTEA`);

    // Calling apps for click-to-call. url_template builds the link for a
    // number ({number} = +E.164 where known, {digits} = without '+'; a
    // template with neither is a prefix and the number is appended).
    // ext_template, when set, also dials an extension ({ext}); apps
    // without one dial the main line and show the extension. key is set
    // for the built-ins (seeded once, editable, can't be deleted).
    // ext_direct: the app can dial an internal extension on its own (a
    // Webex Calling / PBX extension), offered for internal users.
    // Exactly one row is the org default; users pick their own under
    // Account → Preferences (preferences.calling_app = id).
    // Vendor support channels: how to lodge a ticket with a vendor's own
    // helpdesk (a role mailbox, a portal, a phone line with call-tree
    // notes). Kept apart from contacts on purpose: contacts receive
    // Resolvd's outbound mail and their replies thread back in, which is
    // why role mailboxes (support@) are refused there. A channel email is
    // only ever sent to when an agent presses Forward.
    // min/max_priority pick which channels are recommended for a ticket
    // (e.g. phone for P1-P2, email or portal for P3-P5). notes may hold
    // account numbers, so they encrypt like other free text.
    await client.query(`
      CREATE TABLE IF NOT EXISTS vendor_support_channels (
        id SERIAL PRIMARY KEY,
        company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('email', 'portal', 'phone')),
        label TEXT,
        value TEXT NOT NULL,
        notes TEXT,
        notes_enc BYTEA,
        min_priority INTEGER NOT NULL DEFAULT 1 CHECK (min_priority BETWEEN 1 AND 5),
        max_priority INTEGER NOT NULL DEFAULT 5 CHECK (max_priority BETWEEN 1 AND 5),
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 100,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_vendor_support_channels_company ON vendor_support_channels(company_id)`);
    // Per vendor: whether a matching new ticket gets an agent-only note
    // with the recommended channels, and the conditions that narrow which
    // tickets match (all set conditions must hold; none = every ticket in
    // the vendor's projects). match_regex runs case-insensitively over
    // title + description; match_field_slug / match_field_values compare a
    // ticket form field.
    await client.query(`
      CREATE TABLE IF NOT EXISTS vendor_support_settings (
        company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
        auto_note BOOLEAN NOT NULL DEFAULT TRUE,
        match_regex TEXT,
        match_field_slug TEXT,
        match_field_values TEXT[],
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // The channels last suggested on a ticket per vendor, so a priority
    // change only adds a note when the recommendation actually changes.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_vendor_prompts (
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        channel_ids INTEGER[] NOT NULL DEFAULT '{}',
        priority INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (ticket_id, company_id)
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS calling_apps (
        id SERIAL PRIMARY KEY,
        key TEXT UNIQUE,
        name TEXT NOT NULL,
        url_template TEXT NOT NULL,
        ext_template TEXT,
        notes TEXT,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        is_default BOOLEAN NOT NULL DEFAULT FALSE,
        ext_direct BOOLEAN NOT NULL DEFAULT FALSE,
        sort_order INTEGER NOT NULL DEFAULT 100,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_calling_apps_one_default ON calling_apps(is_default) WHERE is_default`);
    await client.query(`
      INSERT INTO calling_apps (key, name, url_template, ext_template, notes, enabled, is_default, ext_direct, sort_order) VALUES
        ('phone', 'Phone app', 'tel:{number}', 'tel:{number},{ext}', 'The device''s default calling app. Dials extensions after a pause.', TRUE, TRUE, FALSE, 0),
        ('webex', 'Webex', 'webextel://{number}', NULL, 'Webex Calling. Check on your devices; edit the link if your Webex setup uses a different one.', FALSE, FALSE, TRUE, 10),
        ('teams', 'Microsoft Teams', 'https://teams.microsoft.com/l/call/0/0?users=4:{number}', NULL, 'Teams Calling dials direct numbers (DIDs), not extensions. Outside numbers need a Teams Phone licence.', FALSE, FALSE, FALSE, 20),
        ('zoom', 'Zoom Phone', 'zoomphonecall://{number}', NULL, NULL, FALSE, FALSE, FALSE, 30),
        ('ringcentral', 'RingCentral', 'rcmobile://call?number={number}', NULL, NULL, FALSE, FALSE, FALSE, 40),
        ('dialpad', 'Dialpad', 'dialpad://{number}', NULL, 'Check on your devices; edit the link if needed.', FALSE, FALSE, FALSE, 50)
      ON CONFLICT (key) DO NOTHING
    `);
    // Store pages for the "didn't open?" nudge on the ticket Contacts tab:
    // when an app link does nothing (app not installed), the button offers
    // the store page for the viewer's platform. https only; admin-editable.
    await client.query(`ALTER TABLE calling_apps ADD COLUMN IF NOT EXISTS ios_install_url TEXT`);
    await client.query(`ALTER TABLE calling_apps ADD COLUMN IF NOT EXISTS android_install_url TEXT`);
    await client.query(`
      UPDATE calling_apps c SET
        ios_install_url = COALESCE(c.ios_install_url, v.ios),
        android_install_url = COALESCE(c.android_install_url, v.android)
      FROM (VALUES
        ('webex', 'https://apps.apple.com/app/id833967564', 'https://play.google.com/store/apps/details?id=com.cisco.wx2.android'),
        ('teams', 'https://apps.apple.com/app/id1113153706', 'https://play.google.com/store/apps/details?id=com.microsoft.teams'),
        ('zoom', 'https://apps.apple.com/app/id546505307', 'https://play.google.com/store/apps/details?id=us.zoom.videomeetings'),
        ('ringcentral', 'https://apps.apple.com/app/id715886894', 'https://play.google.com/store/apps/details?id=com.glip.mobile')
      ) AS v(key, ios, android)
      WHERE c.key = v.key AND (c.ios_install_url IS NULL OR c.android_install_url IS NULL)
    `);

    // Admin-controlled feature flags for which company modes are active.
    // Internal stays on by default since users always live somewhere.
    // Customer (MSP mode) defaults OFF since most installs run helpdesk
    // for their own org and exposing customer-facing visibility is a
    // policy decision.
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS enable_vendor_companies BOOLEAN NOT NULL DEFAULT TRUE`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS enable_customer_companies BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS enable_internal_companies BOOLEAN NOT NULL DEFAULT TRUE`);

    // Domain-based auto-membership for internal companies. Comma-stored as
    // a TEXT[] of lowercased apex domains ("acme.com", "acme.co.uk"). On
    // user activation we match user.email's domain against any internal
    // company's array and insert company_members rows. NULL or empty =
    // auto-join disabled for that company. Only meaningful for kind='internal'.
    await client.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS auto_add_domains TEXT[]`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_companies_auto_add_domains ON companies USING GIN(auto_add_domains)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_contacts (
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        added_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        added_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (ticket_id, contact_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_contacts_contact ON ticket_contacts(contact_id)`);

    // Workspace-level extension to the generic-mailbox blocklist used when
    // adding vendor contacts. Comma-separated local-parts (e.g. "ops,it").
    await client.query(`ALTER TABLE auth_settings ADD COLUMN IF NOT EXISTS email_blocklist TEXT NOT NULL DEFAULT ''`);

    // Gate: should auto-provision mint a local-only Submitter account
    // when an inbound email comes from an address that no configured
    // directory (Graph / Google) recognises? Default FALSE so the
    // ingestion mailbox isn't a spam vector — admins flip this on only
    // when they genuinely accept submissions from arbitrary senders.
    await client.query(`ALTER TABLE auth_settings ADD COLUMN IF NOT EXISTS allow_email_unknown_users BOOLEAN NOT NULL DEFAULT FALSE`);

    // SLA breach / warning recipient policy. Submitters were getting
    // looped into every breach email because they auto-follow their own
    // ticket; the messages were confusing ("your ticket missed its
    // resolve SLA" reads like a customer-side action item). Default
    // FALSE excludes them from the flat fanout — admins who want them
    // looped in route it through an escalation chain `notify_submitter`
    // action instead, which makes the contract explicit per priority /
    // project. Flip this to TRUE on tenants who genuinely want every
    // SLA breach to reach the submitter directly.
    await client.query(`ALTER TABLE auth_settings ADD COLUMN IF NOT EXISTS sla_notify_submitter_default BOOLEAN NOT NULL DEFAULT FALSE`);

    // Per-comment "share with vendor" toggle. Default FALSE keeps internal
    // discussion internal even when ticket has external contacts attached.
    // The template renderer (services/emailTemplate.js) filters
    // {ticket.reply} / {ticket.replies.N} on this flag, so an admin can
    // never accidentally leak internal threads through a vendor template.
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS is_external_visible BOOLEAN NOT NULL DEFAULT FALSE`);

    // Admin-editable email templates. event_type + audience is the lookup
    // key; templates carry tag placeholders rendered at send time
    // (services/emailTemplate.js). Not encrypted — no PII in the template
    // text, only structure. is_html toggles between escaped HTML and
    // plaintext rendering.
    await client.query(`
      CREATE TABLE IF NOT EXISTS email_templates (
        id SERIAL PRIMARY KEY,
        event_type TEXT NOT NULL,
        audience TEXT NOT NULL,
        subject_template TEXT NOT NULL,
        body_template TEXT NOT NULL,
        is_html BOOLEAN NOT NULL DEFAULT FALSE,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        default_replies_count INTEGER NOT NULL DEFAULT 3,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        updated_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        UNIQUE(event_type, audience)
      )
    `);

    // Per-ticket "mute the vendor" toggle. When TRUE, vendor replies
    // matched into the ticket are inserted with comments.is_muted=TRUE
    // and the UI collapses them. Admin/Manager can un-mute any single
    // muted comment they decide is relevant. Default FALSE = vendor
    // replies show normally.
    //
    // The original Phase D shipped this as `allow_inbound_email
    // (DEFAULT TRUE = accept) / FALSE = refuse`. The redesign keeps the
    // signal in-thread instead of throwing it away, so we rename the
    // column and flip the value semantics: NOT(old) = new.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS auto_mute_vendor_replies BOOLEAN NOT NULL DEFAULT FALSE`);
    // Migrate from the old column if it exists, then drop it.
    const hasOldCol = await client.query(`
      SELECT 1 FROM information_schema.columns
       WHERE table_name = 'tickets' AND column_name = 'allow_inbound_email'
    `);
    if (hasOldCol.rows[0]) {
      await client.query(`UPDATE tickets SET auto_mute_vendor_replies = NOT allow_inbound_email`);
      await client.query(`ALTER TABLE tickets DROP COLUMN allow_inbound_email`);
    }

    // Per-comment muted flag. Set automatically when a vendor reply is
    // matched into a ticket whose auto_mute_vendor_replies=TRUE; toggled
    // manually by Admin/Manager via the mute/unmute endpoints.
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS is_muted BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_comments_muted ON comments(ticket_id, is_muted)`);
    // digested_at lets the daily muted-digest job mark which muted
    // comments have already been rolled into a digest email so a single
    // comment never appears in two days' worth of summaries.
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS digested_at TIMESTAMPTZ`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_comments_pending_digest ON comments(created_at) WHERE is_muted = TRUE AND digested_at IS NULL`);
    // OOO bounceback comments are noise in the muted-digest — the digest
    // exists to surface vendor replies a follower might want to unmute,
    // and an out-of-office auto-responder never qualifies. New OOO
    // inserts pre-stamp digested_at at create time (inboundProcessor),
    // but anything that landed before that change is still un-digested.
    // Backfill by matching muted comments to their ooo_reply_suppressed
    // audit row (audit fires immediately after the comment insert, so a
    // 10-second window comfortably covers the gap without false matches
    // from other ooo events on the same ticket).
    await client.query(`
      UPDATE comments c
         SET digested_at = NOW()
        FROM audit_log al
       WHERE c.is_muted = TRUE
         AND c.digested_at IS NULL
         AND al.ticket_id = c.ticket_id
         AND al.action = 'ooo_reply_suppressed'
         AND al.created_at BETWEEN c.created_at AND c.created_at + INTERVAL '10 seconds'
    `);

    // Workspace-level scheduling for the muted-digest job. The scheduler
    // checks every 5 minutes and runs once the wall-clock has crossed
    // muted_digest_local_hour:minute in the configured timezone for
    // today (system_jobs records the last run).
    await client.query(`ALTER TABLE auth_settings ADD COLUMN IF NOT EXISTS muted_digest_enabled BOOLEAN NOT NULL DEFAULT TRUE`);
    await client.query(`ALTER TABLE auth_settings ADD COLUMN IF NOT EXISTS muted_digest_local_hour INTEGER NOT NULL DEFAULT 15`);
    await client.query(`ALTER TABLE auth_settings ADD COLUMN IF NOT EXISTS muted_digest_local_minute INTEGER NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE auth_settings ADD COLUMN IF NOT EXISTS muted_digest_timezone TEXT NOT NULL DEFAULT 'UTC'`);

    // Generic system-job ledger so the in-process scheduler is idempotent
    // across restarts: if the digest already fired today, skip.
    await client.query(`
      CREATE TABLE IF NOT EXISTS system_jobs (
        name TEXT PRIMARY KEY,
        last_run_at TIMESTAMPTZ,
        last_status TEXT,
        metadata JSONB
      )
    `);
    await client.query(`
      INSERT INTO system_jobs (name) VALUES ('muted_digest')
      ON CONFLICT DO NOTHING
    `);

    // OAuth-backed email backend accounts. Each row is one connected
    // outbound mailbox: a Microsoft 365 user (Graph delegated), a Gmail
    // user (Workspace or consumer with refresh token), or a legacy SMTP
    // box. Refresh tokens / SMTP passwords encrypt under standard mode
    // via the same envelope wrapper used elsewhere; *_enc columns hold
    // the ciphertext and the plaintext column is NULLed when mode flips.
    await client.query(`
      CREATE TABLE IF NOT EXISTS email_backend_accounts (
        id SERIAL PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('graph_user','gmail_user','smtp')),
        display_name TEXT,
        from_address TEXT NOT NULL,
        oauth_provider_user_id TEXT,
        oauth_access_token TEXT,
        oauth_access_token_enc BYTEA,
        oauth_refresh_token TEXT,
        oauth_refresh_token_enc BYTEA,
        oauth_expires_at TIMESTAMPTZ,
        oauth_scope TEXT,
        smtp_host TEXT,
        smtp_port INTEGER,
        smtp_user TEXT,
        smtp_password TEXT,
        smtp_password_enc BYTEA,
        smtp_secure BOOLEAN NOT NULL DEFAULT TRUE,
        is_active BOOLEAN NOT NULL DEFAULT FALSE,
        last_test_at TIMESTAMPTZ,
        last_test_status TEXT,
        last_test_error TEXT,
        created_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Only one row may have is_active=TRUE; partial unique index enforces it.
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_email_backend_one_active
      ON email_backend_accounts ((1)) WHERE is_active = TRUE`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_email_backend_provider ON email_backend_accounts(provider)`);

    // Inbox monitoring fields. When inbox_monitor_enabled=TRUE we keep
    // a live subscription with the provider so new mail flows into the
    // inbound queue without an external glue (Mailgun/SES/etc).
    //
    //   Graph: subscription_id is /subscriptions/{id}, expires every 3
    //          days, validated via clientState (we store as
    //          inbox_subscription_secret).
    //   Gmail: subscription_id is the Pub/Sub topic name, state holds
    //          historyId from the last watch response, expires every 7d.
    await client.query(`ALTER TABLE email_backend_accounts ADD COLUMN IF NOT EXISTS inbox_monitor_enabled BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE email_backend_accounts ADD COLUMN IF NOT EXISTS inbox_subscription_id TEXT`);
    await client.query(`ALTER TABLE email_backend_accounts ADD COLUMN IF NOT EXISTS inbox_subscription_secret TEXT`);
    await client.query(`ALTER TABLE email_backend_accounts ADD COLUMN IF NOT EXISTS inbox_subscription_state TEXT`);
    await client.query(`ALTER TABLE email_backend_accounts ADD COLUMN IF NOT EXISTS inbox_subscription_expires_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE email_backend_accounts ADD COLUMN IF NOT EXISTS inbox_last_renewed_at TIMESTAMPTZ`);
    // High-water mark of the last successful Inbox catch-up sweep. Lets the
    // hourly polling fallback (used while a subscription can't be
    // recreated, e.g. edge 403 on Graph validation) resume from where it
    // left off instead of rescanning the full lookback window every tick.
    await client.query(`ALTER TABLE email_backend_accounts ADD COLUMN IF NOT EXISTS inbox_last_swept_at TIMESTAMPTZ`);

    await client.query(`
      INSERT INTO system_jobs (name) VALUES ('inbox_subscription_renewal')
      ON CONFLICT DO NOTHING
    `);
    await client.query(`
      INSERT INTO system_jobs (name) VALUES ('auto_close')
      ON CONFLICT DO NOTHING
    `);

    // Inbound email queue. Webhook adapters (Graph subscription, Gmail
    // push, SMTP/Mailgun) all funnel into this table with status='unmatched'.
    // Inbound NEVER auto-creates tickets or comments — admin matches each
    // message to a ticket explicitly. Subject/body encrypt under standard
    // mode; from_addr_blind_idx is HMAC of normalised sender for fast
    // contact lookup.
    await client.query(`
      CREATE TABLE IF NOT EXISTS inbound_email_queue (
        id SERIAL PRIMARY KEY,
        source TEXT NOT NULL,
        external_message_id TEXT,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        from_addr TEXT,
        from_addr_blind_idx TEXT,
        from_name TEXT,
        to_addr TEXT,
        subject TEXT,
        subject_enc BYTEA,
        body TEXT,
        body_enc BYTEA,
        message_id TEXT,
        in_reply_to TEXT,
        ref_headers TEXT,
        candidate_ticket_ref TEXT,
        status TEXT NOT NULL DEFAULT 'unmatched'
          CHECK (status IN ('unmatched','matched','discarded','spam')),
        matched_ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
        matched_contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
        matched_at TIMESTAMPTZ,
        matched_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        raw_headers JSONB
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_inbound_status ON inbound_email_queue(status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_inbound_from_blind ON inbound_email_queue(from_addr_blind_idx)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_inbound_received ON inbound_email_queue(received_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_inbound_external_id ON inbound_email_queue(external_message_id) WHERE external_message_id IS NOT NULL`);
    // Why a row went unmatched / rejected — surfaces in the admin queue UI.
    await client.query(`ALTER TABLE inbound_email_queue ADD COLUMN IF NOT EXISTS reject_reason TEXT`);
    // Auto-created tickets via the #PREFIX subject route record their
    // origin queue row id so the audit trail back to the email is one
    // hop, not a join chain through comments.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS source_inbound_email_id INTEGER REFERENCES inbound_email_queue(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS vendor_notified_at TIMESTAMPTZ`);

    // Comments authored by an external contact (matched in from the
    // inbound queue). Preserves attribution without forcing a fake user
    // row in the users table.
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS vendor_contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS source_inbound_email_id INTEGER REFERENCES inbound_email_queue(id) ON DELETE SET NULL`);
    // Resolved vendor-outbound actor for this comment. Stamped at comment
    // create time when the client signals attachments are coming
    // (defer_vendor_email=true), so the attachment-upload handler can
    // fire sendVendorEmail with the original send_as identity once files
    // are linked — avoids the race where vendor email leaves before the
    // attachments land. NULL when the comment fired vendor email inline.
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS vendor_actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL`);
    // Per-attachment "delivered to vendor" stamp. Vendor-bound outbound
    // checks this so a file uploaded during an internal back-and-forth
    // gets included the first time someone escalates the ticket to the
    // vendor — instead of being filtered out because it wasn't linked to
    // the specific vendor-visible comment that triggered the send.
    // Stamped after a successful send (sent>0). Existing rows backfill
    // to NULL = unsent.
    await client.query(`ALTER TABLE attachments ADD COLUMN IF NOT EXISTS sent_to_vendor_at TIMESTAMPTZ`);
    // Pre-stamp historical files so the first vendor send after this
    // migration doesn't dump every old internal-only file at the vendor.
    // We mark anything already on the ticket as "already sent" when the
    // ticket has vendor_notified_at set (vendor has been engaged). Tickets
    // with no prior vendor contact leave attachments unsent — the next
    // vendor escalation will then include them all, which is the desired
    // behavior for a brand-new vendor handoff.
    await client.query(`
      UPDATE attachments a
         SET sent_to_vendor_at = t.vendor_notified_at
        FROM tickets t
       WHERE a.ticket_id = t.id
         AND a.sent_to_vendor_at IS NULL
         AND t.vendor_notified_at IS NOT NULL
    `);
    await client.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS notification_prefs JSONB NOT NULL DEFAULT '{}'`);

    // Seed default templates the first time the table is created.
    const tplExisting = await client.query('SELECT COUNT(*)::int AS cnt FROM email_templates');
    if (tplExisting.rows[0].cnt === 0) {
      const defaults = [
        ['new_ticket', 'vendor',
          'New ticket {ticket.ref}: {ticket.title}',
          'Hi {vendor.contact},\n\nA new ticket has been opened with {site.name}:\n\n  Ref: {ticket.ref}\n  Title: {ticket.title}\n  Priority: {ticket.priority}\n\n{ticket.description}\n\nView and reply: {ticket.url}\n\n— {actor.name}'],
        ['new_comment', 'vendor',
          'Update on {ticket.ref}: {ticket.title}',
          'Hi {vendor.contact},\n\nThere is a new update on ticket {ticket.ref}.\n\n{ticket.reply}\n\nFor context, the most recent activity:\n{ticket.replies.3}\n\nView the full thread: {ticket.url}\n\n— {actor.name}'],
        ['status_change', 'vendor',
          '{ticket.ref} status: {ticket.status}',
          'Hi {vendor.contact},\n\nTicket {ticket.ref} ("{ticket.title}") is now {ticket.status}.\n\n{ticket.url}\n\n— {actor.name}'],
        ['ticket_resolved', 'vendor',
          'Resolved: {ticket.ref} {ticket.title}',
          'Hi {vendor.contact},\n\n{ticket.ref} has been marked Resolved.\n\nLast update:\n{ticket.reply}\n\nIf this is incorrect please reply via {ticket.url}.\n\n— {actor.name}'],
        ['ticket_reopened', 'vendor',
          'Reopened: {ticket.ref} {ticket.title}',
          'Hi {vendor.contact},\n\n{ticket.ref} has been reopened and requires further attention.\n\n{ticket.url}\n\n— {actor.name}'],
        ['inbound_matched', 'submitter',
          'Vendor reply on {ticket.ref}',
          'A reply from the vendor was matched to ticket {ticket.ref} ("{ticket.title}"):\n\n{ticket.reply}\n\n{ticket.url}'],
        ['ticket_created_via_email', 'submitter',
          'Ticket created: {ticket.ref}',
          'Hi {actor.name},\n\nYour email was logged as ticket {ticket.ref}.\n\n  Title: {ticket.title}\n  Project: {site.name}\n\nView and follow up: {ticket.url}\n\nReply directly to this email or visit the link to add comments.'],
      ];
      for (const [event, audience, subj, body] of defaults) {
        await client.query(
          `INSERT INTO email_templates (event_type, audience, subject_template, body_template)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT DO NOTHING`,
          [event, audience, subj, body]
        );
      }
    }

    // Rename coastal_ticket_ref → external_ticket_ref (generic sanitization).
    const hasCoastalCol = await client.query(`
      SELECT 1 FROM information_schema.columns
       WHERE table_name = 'tickets' AND column_name = 'coastal_ticket_ref'
    `);
    if (hasCoastalCol.rows[0]) {
      await client.query(`ALTER TABLE tickets RENAME COLUMN coastal_ticket_ref TO external_ticket_ref`);
    }


    // Send-as-submitter toggle. When TRUE on a graph_user or gmail_user
    // backend, outbound vendor emails set From to the submitting user and
    // Reply-To to the monitored mailbox (if inbox monitoring is on).
    // Requires Exchange "Send on Behalf Of" (M365) or Gmail delegation
    // granted to the backend account by a tenant admin outside the app.
    await client.query(`ALTER TABLE email_backend_accounts ADD COLUMN IF NOT EXISTS send_as_submitter BOOLEAN NOT NULL DEFAULT FALSE`);

    // Per-account regex patterns applied to inbound mail bodies before
    // ingestion. Lets admins strip recipient banners injected by mail
    // security gateways (Mimecast, Proofpoint, Avanan) when they
    // can't suppress the banner upstream. Patterns are POSIX-style and
    // applied with case-insensitive multi-line flags. Empty array =
    // no per-account stripping.
    await client.query(`ALTER TABLE email_backend_accounts ADD COLUMN IF NOT EXISTS inbound_banner_strip_patterns TEXT[] NOT NULL DEFAULT '{}'`);

    // v0.8.0 — default landing project for multi-scoped inboxes. When
    // an inbox is scoped to >1 project, a #PREFIX-less email currently
    // falls to the manual queue. Admins can pin a default landing
    // project here; the inbound processor uses it as the implicit
    // route when no prefix is given. Must be among the account's
    // approved + recv_enabled scopes — enforced when the column is
    // set, not at lookup time, so a later scope removal degrades
    // gracefully to "no route".
    await client.query(`ALTER TABLE email_backend_accounts ADD COLUMN IF NOT EXISTS default_inbound_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL`);

    // Many-to-many scope between email accounts and projects. An account
    // can serve N projects; a project can be served by N accounts.
    // send_enabled / recv_enabled toggle the direction independently.
    // approved_by/approved_at gate dedicated single-project scopes —
    // when an account ends up scoped to exactly one project, an Admin
    // must approve before inbound auto-creates land in that project
    // (prevents Manager from making a covert "all mail to my project"
    // mailbox without oversight). Multi-project scopes don't require
    // approval since they fall through to existing #PREFIX routing.
    await client.query(`
      CREATE TABLE IF NOT EXISTS email_account_project_scopes (
        id SERIAL PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES email_backend_accounts(id) ON DELETE CASCADE,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        send_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        recv_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        approved_at TIMESTAMPTZ,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(account_id, project_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_email_scopes_project ON email_account_project_scopes(project_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_email_scopes_account ON email_account_project_scopes(account_id)`);

    // In-app notification tray. Surfaces actionable system events to
    // Managers and Admins — e.g. unmatched CC addresses from email intake
    // that need to be resolved as contacts. data JSONB carries
    // event-specific payload (ticket_id, email, domain, suggested_company_id).
    await client.query(`
      CREATE TABLE IF NOT EXISTS notifications (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT,
        data JSONB,
        read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id, created_at DESC) WHERE read_at IS NULL`);

    // Web Push subscriptions. One row per (user, browser/device) — endpoint
    // is unique. p256dh + auth are the encryption keys the browser hands
    // back when subscribing; web-push needs both to encrypt payloads.
    await client.query(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_used_at TIMESTAMPTZ
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id)`);

    // External alert ingestion (Zabbix, Alertmanager, generic webhook, etc.).
    // One row per configured monitoring source. Token is hashed (sha256) at
    // rest; raw token is shown to the admin once on create/rotate. Severity
    // map is preset-specific (e.g. Zabbix Disaster→1 ... Info→5) and merges
    // over the preset's built-in defaults at receive time.
    await client.query(`
      CREATE TABLE IF NOT EXISTS external_alert_source (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        preset TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        default_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
        default_assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        severity_map JSONB NOT NULL DEFAULT '{}'::jsonb,
        auto_resolve_on_recovery BOOLEAN NOT NULL DEFAULT FALSE,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        last_seen_at TIMESTAMPTZ,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_alert_source_token ON external_alert_source(token_hash)`);
    // Optional outbound API connection back to the monitoring tool. Lets
    // Resolvd pull (backfill open problems, ack-on-close future). Token
    // encrypts under standard mode via the standard envelope wrapper.
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS api_url TEXT`);
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS api_token TEXT`);
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS api_token_enc BYTEA`);
    // api_client_id holds the OAuth2 client identifier for presets that use
    // client_credentials (Action1). Not secret — pairs with api_token (which
    // holds the client_secret under encryption).
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS api_client_id TEXT`);
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS api_last_ok_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS api_last_error TEXT`);
    // Periodic poll (Action1: no webhook channel, so the scheduler pulls
    // policy results on this cadence). 0 = disabled, else minutes between
    // ticks. last_poll_at marks the most recent attempt (success or fail).
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS poll_interval_minutes INTEGER NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS last_poll_at TIMESTAMPTZ`);
    // Dedup note on alert-sourced ticket creation. When enabled, the
    // ingest path posts a system comment on the new ticket listing
    // recent tickets from the same submitter / same consumable that
    // could be the same physical problem. decay_days bounds the lookup
    // window — set to 0 to disable independently of the toggle.
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS dedup_alert_enabled BOOLEAN NOT NULL DEFAULT TRUE`);
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS dedup_alert_decay_days INTEGER NOT NULL DEFAULT 7`);
    // Integration-wide promotion delay. Applies to every create_ticket
    // rule on this source that doesn't set its own delay_minutes (a
    // rule's own delay overrides this baseline upward). 0 = promote
    // immediately. Lets a whole noisy source defer ticket creation so
    // alerts that self-heal within the window never spawn a ticket.
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS default_delay_minutes INTEGER NOT NULL DEFAULT 0`);
    // When enabled, the source also feeds the inventory module. Multiple
    // sources can feed inventory simultaneously; phase 2 adds a priority
    // list for dedup. For now the latest write wins per (source_system,
    // source_external_id).
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS affect_inventory BOOLEAN NOT NULL DEFAULT FALSE`);
    // Per-source attribute mapping. Format:
    //   { "<source attribute name>": {
    //       type:   'asset_column' | 'custom_field',
    //       target: <asset column name> | <custom_field_defs.id> }
    //   }
    // Action1 returns a custom[] array of {name, value}; each entry can
    // be routed via this map to either a built-in asset column or a
    // custom field def. Empty {} = no mapping (current behavior). The
    // asset_column whitelist lives in services/action1Poll.js to prevent
    // writing arbitrary columns through user input.
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS attribute_map JSONB NOT NULL DEFAULT '{}'::jsonb`);
    // Inventory company override — pins every asset from this source to
    // one Resolvd company. Useful for per-customer sources (Zabbix
    // instance dedicated to customer A's network). Multi-tenant sources
    // (Action1 with multiple orgs) leave this NULL and let the org-name
    // matcher in services/upnMatch.js resolve per-asset.
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS inventory_company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL`);
    // Hudu-style explicit org→company mapping for multi-tenant sources
    // where the integration ships customer org names that don't match
    // Resolvd company names exactly. Format:
    //   { "<source org name>": <resolvd_company_id>, ... }
    // Resolution at sync time prefers inventory_company_id over this,
    // and this over the per-asset name matcher. Lets an admin route
    // "Motorhomes of Texas — Site 1" + "Motorhomes of Texas HQ" +
    // "Internal IT Infrastructure" all to one MOT company.
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS company_map JSONB NOT NULL DEFAULT '{}'::jsonb`);

    // Phase 0 of the multi-vendor integrations refactor. New columns
    // layered onto external_alert_source so it can model any RMM /
    // monitor / webhook-only vendor, not just Action1 + Zabbix. The
    // table will be renamed to `integrations` in a future release; for
    // now we add an aliasing VIEW so new code can read by the better
    // name without breaking existing routes.
    //   vendor       — e.g. 'action1', 'ninjaone', 'datto', 'zabbix'.
    //                  Backfilled from preset (1:1 for current installs).
    //                  Adapter registry keys off this column.
    //   kind         — coarse category for the admin UI: rmm /
    //                  monitor / webhook_only. Drives default form
    //                  rendering when an adapter doesn't fully declare
    //                  its credentials schema yet.
    //   capabilities — declared by the adapter. Drives which sections
    //                  of the admin UI render (alerts tuning, inventory
    //                  company override, software sync, etc.).
    //   field_map    — generic JSON-path → resolvd-field tabular map.
    //                  Supersedes attribute_map for new vendors; old
    //                  rows continue using attribute_map until migrated.
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS vendor TEXT`);
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS kind TEXT`);
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS capabilities TEXT[] NOT NULL DEFAULT '{}'::text[]`);
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS field_map JSONB NOT NULL DEFAULT '{}'::jsonb`);

    // Backfill vendor + kind + capabilities from the legacy preset
    // column. Idempotent — only writes when the new columns are still
    // empty / NULL so the admin's later edits aren't clobbered. After
    // every install runs this once, the adapter registry takes over.
    await client.query(`
      UPDATE external_alert_source
         SET vendor = COALESCE(vendor, preset),
             kind = COALESCE(kind,
               CASE preset
                 WHEN 'action1' THEN 'rmm'
                 WHEN 'zabbix'  THEN 'monitor'
                 ELSE 'webhook_only'
               END),
             capabilities = CASE
               WHEN array_length(capabilities, 1) IS NULL THEN
                 CASE preset
                   WHEN 'action1' THEN ARRAY['alerts','inventory','software','vulnerabilities','companies']::text[]
                   WHEN 'zabbix'  THEN ARRAY['alerts']::text[]
                   ELSE ARRAY['alerts']::text[]
                 END
               ELSE capabilities
             END
       WHERE vendor IS NULL OR kind IS NULL OR array_length(capabilities, 1) IS NULL
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_alert_source_vendor ON external_alert_source(vendor) WHERE vendor IS NOT NULL`);

    // Forward-readers should use `integrations`. Old `external_alert_source`
    // remains the writable table this release; next release renames the
    // base table and drops the view in favor of the real name.
    await client.query(`CREATE OR REPLACE VIEW integrations AS SELECT * FROM external_alert_source`);

    // Raw inbound payload store. Every webhook hit lands here verbatim
    // before mapping runs, so:
    //   * the admin can debug a failed mapping by inspecting the actual
    //     payload (no need to re-trigger the upstream tool);
    //   * a "Test against last payload" button on the field-map editor
    //     can replay an event without touching the live vendor;
    //   * we can reprocess events after tweaking field_map.
    // status: 'pending' (just landed) | 'processed' (mapping ran ok) |
    //   'error' (mapping or ingest threw — see error_message).
    // ticket_id back-points to the ticket created/updated by ingest
    // when successful; NULL on errors or pure-event-no-side-effects.
    await client.query(`
      CREATE TABLE IF NOT EXISTS integration_inbound_events (
        id BIGSERIAL PRIMARY KEY,
        integration_id INTEGER REFERENCES external_alert_source(id) ON DELETE CASCADE,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processed','error')),
        error_message TEXT,
        payload JSONB NOT NULL,
        ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_inbound_events_integration ON integration_inbound_events(integration_id, received_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_inbound_events_status ON integration_inbound_events(status) WHERE status <> 'processed'`);
    // Retention: 30 days of payloads is plenty for debugging and
    // replay. Run cheap on every schema init so the table stays
    // bounded without a separate cron job — deletes are FK-cascaded
    // through ticket_id (SET NULL) so old debug rows stay viewable
    // after tickets are pruned upstream.
    await client.query(`DELETE FROM integration_inbound_events WHERE received_at < NOW() - INTERVAL '30 days'`);

    // Phase 4 — Software-name normalization across vendors.
    //
    // Different RMMs ship the same product under different strings
    // ("Adobe Acrobat DC" vs "Adobe Acrobat Pro DC 64-bit"). Reports
    // that count installs need the canonical name to roll up correctly.
    //
    // software_aliases is admin-curated: each row maps a pattern
    // (LIKE, or full regex when is_regex=TRUE) to a canonical
    // {name, vendor} pair. The software-pull adapters consult this
    // table at insert time and stamp the canonical columns on
    // asset_software so dashboards / reports / dedup queries can group
    // by canonical instead of raw vendor strings.
    //
    // Raw name + vendor stay on asset_software so admins can see what
    // the upstream actually sent, and the alias list can grow / change
    // without rewriting historical rows (canonical is recomputed on
    // next sync).
    await client.query(`
      CREATE TABLE IF NOT EXISTS software_aliases (
        id SERIAL PRIMARY KEY,
        pattern TEXT NOT NULL,
        is_regex BOOLEAN NOT NULL DEFAULT FALSE,
        canonical_name TEXT NOT NULL,
        canonical_vendor TEXT,
        priority INTEGER NOT NULL DEFAULT 100,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_software_aliases_priority ON software_aliases(priority, id)`);

    // The canonical_* ALTERs on asset_software live further down — after
    // the CREATE TABLE IF NOT EXISTS asset_software statement — so a
    // fresh DB doesn't hit "relation asset_software does not exist".

    // pg_trgm is needed for the "near-duplicates" suggestion endpoint
    // (similarity() function). Enabling it is cheap and idempotent.
    // If the extension isn't available on the install (rare — it ships
    // with stock Postgres), the route degrades to "no suggestions"
    // rather than erroring.
    await client.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`).catch(() => {
      console.warn('pg_trgm extension unavailable — software-alias near-dupe suggestions will be empty');
    });

    // Inventory module — one row per managed machine, scoped per source
    // system. source_external_id is the RMM's stable id for the device
    // (Action1 endpoint id, ConnectWise asset id, etc.). raw_data holds
    // the upstream payload verbatim for fields we don't surface yet.
    await client.query(`
      CREATE TABLE IF NOT EXISTS assets (
        id SERIAL PRIMARY KEY,
        source_system TEXT NOT NULL,
        source_external_id TEXT NOT NULL,
        source_alert_source_id INTEGER REFERENCES external_alert_source(id) ON DELETE SET NULL,
        hostname TEXT,
        serial TEXT,
        mac TEXT,
        manufacturer TEXT,
        model TEXT,
        os TEXT,
        os_version TEXT,
        cpu TEXT,
        ram_bytes BIGINT,
        storage_bytes BIGINT,
        ip_address TEXT,
        organization TEXT,
        last_seen_at TIMESTAMPTZ,
        raw_data JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(source_system, source_external_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_assets_hostname ON assets(hostname)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_assets_serial ON assets(serial) WHERE serial IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_assets_last_seen ON assets(last_seen_at DESC NULLS LAST)`);
    // Cross-references — asset → user (auto-resolved from RMM's reported
    // username via the UPN matcher) and asset → company (auto-resolved
    // from the source system's organization label when names match).
    // Both nullable; matcher leaves them NULL when ambiguous so the
    // admin can correct manually later.
    await client.query(`ALTER TABLE assets ADD COLUMN IF NOT EXISTS asset_tag TEXT`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_assets_asset_tag ON assets(asset_tag) WHERE asset_tag IS NOT NULL`);
    await client.query(`ALTER TABLE assets ADD COLUMN IF NOT EXISTS linked_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE assets ADD COLUMN IF NOT EXISTS company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_assets_linked_user ON assets(linked_user_id) WHERE linked_user_id IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_assets_company ON assets(company_id) WHERE company_id IS NOT NULL`);

    // Asset types — drives which fields apply per asset. Seeded with a
    // handful of common kinds (workstation, server, printer, monitor,
    // voip phone, etc.). is_system marks the shipped defaults so the
    // UI can prevent accidental deletion. Admin can add custom types
    // for anything else (door reader, sensor, signage display, etc.).
    await client.query(`
      CREATE TABLE IF NOT EXISTS asset_types (
        id SERIAL PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        icon TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_system BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Per-type field list. Each row says "this builtin column on
    // assets applies to this type". Required + sort_order control
    // form rendering + validation. Phase 1B-2 keeps this to builtin
    // columns only; custom-field-defs continue to apply globally
    // (per asset entity, not per type). Per-type custom slots can
    // come later if real usage demands.
    await client.query(`
      CREATE TABLE IF NOT EXISTS asset_type_fields (
        id SERIAL PRIMARY KEY,
        type_id INTEGER NOT NULL REFERENCES asset_types(id) ON DELETE CASCADE,
        builtin_key TEXT NOT NULL,
        required BOOLEAN NOT NULL DEFAULT FALSE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        UNIQUE(type_id, builtin_key)
      )
    `);

    await client.query(`ALTER TABLE assets ADD COLUMN IF NOT EXISTS asset_type_id INTEGER REFERENCES asset_types(id) ON DELETE SET NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_assets_type ON assets(asset_type_id) WHERE asset_type_id IS NOT NULL`);

    // Security posture — pulled from RMM payloads each sync. Critical
    // counts get their own column so the list view can render a red
    // badge cheaply without parsing raw_data. status fields hold the
    // RMM's own classification ('SUCCESS' / 'WARNING' / 'ERROR' for
    // Action1) for display + sort.
    await client.query(`ALTER TABLE assets ADD COLUMN IF NOT EXISTS missing_updates_critical INTEGER`);
    await client.query(`ALTER TABLE assets ADD COLUMN IF NOT EXISTS missing_updates_other INTEGER`);
    await client.query(`ALTER TABLE assets ADD COLUMN IF NOT EXISTS vulnerabilities_critical INTEGER`);
    await client.query(`ALTER TABLE assets ADD COLUMN IF NOT EXISTS vulnerabilities_other INTEGER`);
    await client.query(`ALTER TABLE assets ADD COLUMN IF NOT EXISTS update_status TEXT`);
    await client.query(`ALTER TABLE assets ADD COLUMN IF NOT EXISTS vulnerability_status TEXT`);
    await client.query(`ALTER TABLE assets ADD COLUMN IF NOT EXISTS reboot_required BOOLEAN`);

    // Installed software per asset. Sourced from the RMM's software
    // inventory endpoint (Action1 today; others when they're wired).
    // last_software_sync_at on the parent asset lets the UI show how
    // fresh the list is + drives the on-demand "Sync now" button.
    await client.query(`ALTER TABLE assets ADD COLUMN IF NOT EXISTS last_software_sync_at TIMESTAMPTZ`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS asset_software (
        id SERIAL PRIMARY KEY,
        asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        version TEXT,
        vendor TEXT,
        install_date TIMESTAMPTZ,
        size_bytes BIGINT,
        raw JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(asset_id, name, version)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_asset_software_asset ON asset_software(asset_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_asset_software_name ON asset_software(LOWER(name))`);

    // asset_software gains canonical_name + canonical_vendor. Nullable
    // by design — when no alias matches, the raw name IS the canonical
    // (the UI handles the fallback). last_alias_id back-references the
    // row that won the match so the admin can audit and a deleted /
    // edited alias can trigger a resync. Lives here (after the CREATE
    // TABLE above) so a fresh DB doesn't trip on a missing table.
    await client.query(`ALTER TABLE asset_software ADD COLUMN IF NOT EXISTS canonical_name TEXT`);
    await client.query(`ALTER TABLE asset_software ADD COLUMN IF NOT EXISTS canonical_vendor TEXT`);
    await client.query(`ALTER TABLE asset_software ADD COLUMN IF NOT EXISTS last_alias_id INTEGER REFERENCES software_aliases(id) ON DELETE SET NULL`);

    // Software license management (manual). One row per license / contract.
    // software_key links it to a title in the software inventory
    // (LOWER(COALESCE(canonical_name, name)) on asset_software) so seats in
    // use can be counted from installs; NULL = not tied to discovered
    // software. company_id scopes it to one customer (installs counted on
    // that company's assets only); NULL = whole organisation. seats NULL =
    // unlimited / site licence. license_key and notes are sensitive
    // (encrypted via services/fields.js when encryption is on).
    await client.query(`
      CREATE TABLE IF NOT EXISTS software_licenses (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        software_key TEXT,
        vendor TEXT,
        license_type TEXT NOT NULL DEFAULT 'subscription'
          CHECK (license_type IN ('subscription','perpetual','per_device','per_user','site','other')),
        seats INTEGER CHECK (seats IS NULL OR seats >= 0),
        company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
        license_key TEXT,
        license_key_enc BYTEA,
        purchase_date DATE,
        renewal_date DATE,
        auto_renew BOOLEAN NOT NULL DEFAULT FALSE,
        cost NUMERIC(12,2) CHECK (cost IS NULL OR cost >= 0),
        cost_period TEXT CHECK (cost_period IS NULL OR cost_period IN ('one_time','monthly','yearly')),
        reference TEXT,
        notes TEXT,
        notes_enc BYTEA,
        archived BOOLEAN NOT NULL DEFAULT FALSE,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_software_licenses_key ON software_licenses(software_key) WHERE software_key IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_software_licenses_renewal ON software_licenses(renewal_date) WHERE NOT archived`);

    // License renewal reminders already sent (services/licenseReminders.js).
    // Keyed by the renewal date as well, so moving the date forward a term
    // starts a fresh cycle of reminders.
    await client.query(`
      CREATE TABLE IF NOT EXISTS software_license_reminders (
        license_id INTEGER NOT NULL REFERENCES software_licenses(id) ON DELETE CASCADE,
        renewal_date DATE NOT NULL,
        stage TEXT NOT NULL CHECK (stage IN ('d30','d7','lapsed')),
        sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (license_id, renewal_date, stage)
      )
    `);
    await client.query(`INSERT INTO system_jobs (name) VALUES ('license_renewal_reminders') ON CONFLICT DO NOTHING`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_asset_software_canonical ON asset_software(LOWER(canonical_name)) WHERE canonical_name IS NOT NULL`);
    // One-time backfill from raw_data for existing Action1 rows. Cheap
    // — single UPDATE, only touches rows where the columns are still
    // null. Subsequent syncs keep these fresh.
    await client.query(`
      UPDATE assets
         SET missing_updates_critical = COALESCE(missing_updates_critical, NULLIF((raw_data->'missing_updates'->>'critical')::int, NULL)),
             missing_updates_other = COALESCE(missing_updates_other, NULLIF((raw_data->'missing_updates'->>'other')::int, NULL)),
             vulnerabilities_critical = COALESCE(vulnerabilities_critical, NULLIF((raw_data->'vulnerabilities'->>'critical')::int, NULL)),
             vulnerabilities_other = COALESCE(vulnerabilities_other, NULLIF((raw_data->'vulnerabilities'->>'other')::int, NULL)),
             update_status = COALESCE(update_status, raw_data->>'update_status'),
             vulnerability_status = COALESCE(vulnerability_status, raw_data->>'vulnerability_status'),
             reboot_required = COALESCE(reboot_required,
               CASE LOWER(COALESCE(raw_data->>'reboot_required', ''))
                 WHEN 'yes' THEN TRUE
                 WHEN 'no' THEN FALSE
                 ELSE NULL END)
       WHERE source_system = 'action1'
         AND (missing_updates_critical IS NULL
              OR missing_updates_other IS NULL
              OR vulnerabilities_critical IS NULL
              OR vulnerabilities_other IS NULL)
    `);

    // Seed default types (idempotent via slug UNIQUE). Order matches
    // sort_order so the picker has a sensible default ordering.
    // Each type's field list is seeded right after.
    const DEFAULT_TYPES = [
      { slug: 'workstation', label: 'Workstation', sort: 10, fields: [
        ['hostname', true], ['serial', false], ['mac', false], ['ip_address', false],
        ['manufacturer', false], ['model', false], ['os', false], ['os_version', false],
        ['cpu', false], ['ram_bytes', false], ['storage_bytes', false],
      ]},
      { slug: 'laptop', label: 'Laptop', sort: 20, fields: [
        ['hostname', true], ['serial', false], ['mac', false], ['ip_address', false],
        ['manufacturer', false], ['model', false], ['os', false], ['os_version', false],
        ['cpu', false], ['ram_bytes', false], ['storage_bytes', false],
      ]},
      { slug: 'server', label: 'Server', sort: 30, fields: [
        ['hostname', true], ['serial', false], ['mac', false], ['ip_address', false],
        ['manufacturer', false], ['model', false], ['os', false], ['os_version', false],
        ['cpu', false], ['ram_bytes', false], ['storage_bytes', false],
      ]},
      { slug: 'printer', label: 'Printer', sort: 40, fields: [
        ['hostname', false], ['serial', false], ['manufacturer', false],
        ['model', false], ['ip_address', false], ['mac', false],
      ]},
      { slug: 'monitor', label: 'Monitor', sort: 50, fields: [
        ['serial', false], ['manufacturer', false], ['model', false],
      ]},
      { slug: 'voip_phone', label: 'VoIP phone', sort: 60, fields: [
        ['hostname', false], ['serial', false], ['manufacturer', false],
        ['model', false], ['ip_address', false], ['mac', false],
      ]},
      { slug: 'network_switch', label: 'Network switch', sort: 70, fields: [
        ['hostname', false], ['serial', false], ['manufacturer', false],
        ['model', false], ['ip_address', false], ['mac', false],
      ]},
      { slug: 'wireless_ap', label: 'Wireless AP', sort: 80, fields: [
        ['hostname', false], ['serial', false], ['manufacturer', false],
        ['model', false], ['ip_address', false], ['mac', false],
      ]},
      { slug: 'mobile', label: 'Mobile device', sort: 90, fields: [
        ['serial', false], ['manufacturer', false], ['model', false],
      ]},
      { slug: 'ups', label: 'UPS', sort: 100, fields: [
        ['hostname', false], ['serial', false], ['manufacturer', false],
        ['model', false], ['ip_address', false], ['mac', false],
      ]},
      { slug: 'nvr_dvr', label: 'NVR / DVR', sort: 110, fields: [
        ['hostname', false], ['serial', false], ['manufacturer', false],
        ['model', false], ['ip_address', false], ['mac', false],
      ]},
      { slug: 'other', label: 'Other', sort: 999, fields: [
        ['hostname', false], ['serial', false], ['mac', false], ['ip_address', false],
        ['manufacturer', false], ['model', false], ['os', false], ['os_version', false],
        ['cpu', false], ['ram_bytes', false], ['storage_bytes', false],
      ]},
    ];
    for (const t of DEFAULT_TYPES) {
      const ins = await client.query(
        `INSERT INTO asset_types (slug, label, sort_order, is_system)
         VALUES ($1, $2, $3, TRUE)
         ON CONFLICT (slug) DO NOTHING
         RETURNING id`,
        [t.slug, t.label, t.sort]
      );
      let typeId = ins.rows[0]?.id;
      if (!typeId) {
        const r = await client.query(`SELECT id FROM asset_types WHERE slug = $1`, [t.slug]);
        typeId = r.rows[0]?.id;
      }
      if (!typeId) continue;
      for (let i = 0; i < t.fields.length; i++) {
        const [key, required] = t.fields[i];
        await client.query(
          `INSERT INTO asset_type_fields (type_id, builtin_key, required, sort_order)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (type_id, builtin_key) DO NOTHING`,
          [typeId, key, required, i]
        );
      }
    }
    // Stamp existing Action1-sourced assets with the Workstation type
    // so the inventory list shows a sane default. New Action1 syncs
    // pick it up via the resolver in services/action1Poll.js.
    await client.query(`
      UPDATE assets SET asset_type_id = (SELECT id FROM asset_types WHERE slug = 'workstation')
       WHERE asset_type_id IS NULL AND source_system = 'action1'
    `);

    // Custom field definitions. entity_type lets one table cover assets,
    // tickets, companies, etc. as the system grows. slug is a stable
    // machine-readable handle (lowercase, no spaces); label is the
    // display name. type drives the validator + which value_* column
    // holds the actual data. options is type='select' specific: a JSON
    // array of {value, label}. sort_order controls UI display order
    // within an entity_type. UNIQUE on (entity_type, slug) prevents
    // duplicate slugs per scope.
    await client.query(`
      CREATE TABLE IF NOT EXISTS custom_field_defs (
        id SERIAL PRIMARY KEY,
        entity_type TEXT NOT NULL CHECK (entity_type IN ('asset', 'ticket', 'consumable')),
        slug TEXT NOT NULL,
        label TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('text', 'number', 'date', 'bool', 'select', 'multiselect')),
        options JSONB NOT NULL DEFAULT '[]'::jsonb,
        required BOOLEAN NOT NULL DEFAULT FALSE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        help_text TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(entity_type, slug)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_custom_field_defs_entity
      ON custom_field_defs(entity_type, sort_order, id)`);

    // Custom field values. One row per (def_id, asset_id). Only one
    // value_* column is populated per row based on the def's type;
    // others stay NULL. ON DELETE CASCADE both directions keeps the
    // join clean. Asset-only for now; ticket support adds a parallel
    // ticket_id column when we wire that entity.
    await client.query(`
      CREATE TABLE IF NOT EXISTS custom_field_values (
        id SERIAL PRIMARY KEY,
        def_id INTEGER NOT NULL REFERENCES custom_field_defs(id) ON DELETE CASCADE,
        asset_id INTEGER REFERENCES assets(id) ON DELETE CASCADE,
        value_text TEXT,
        value_number NUMERIC,
        value_date TIMESTAMPTZ,
        value_bool BOOLEAN,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(def_id, asset_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_custom_field_values_asset
      ON custom_field_values(asset_id) WHERE asset_id IS NOT NULL`);

    // ───── Project-scoped custom forms (Phase 1) ─────
    // Custom fields become optionally project-local: project_id NULL = the
    // shared global library (legacy + cross-project), project_id set = local
    // to one project with its slug auto-prefixed by project tag (e.g.
    // "hr-username") to cut cross-project name collisions. `sensitive` marks
    // values to encrypt-at-rest + mask in UI. `archived` soft-deletes a def
    // so historical ticket values survive (we never hard-drop defs in use).
    await client.query(`ALTER TABLE custom_field_defs ADD COLUMN IF NOT EXISTS project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE`);
    await client.query(`ALTER TABLE custom_field_defs ADD COLUMN IF NOT EXISTS sensitive BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE custom_field_defs ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE`);
    // agent_only: hide from the submitter-facing new-ticket form (the field
    // never renders for non-handlers and is never required of them). Agents
    // fill it on the ticket detail page; canned responses can still pull the
    // value via {field.<slug>}.
    await client.query(`ALTER TABLE custom_field_defs ADD COLUMN IF NOT EXISTS agent_only BOOLEAN NOT NULL DEFAULT FALSE`);
    // computed: the field's value is derived by evaluating `formula` (a
    // safe expression over the ticket context — form inputs via
    // {field.<slug>}, plus {ticket.*}/{submitter.*}/{assignee.*}/{actor.*})
    // rather than entered by a human. Computed defs are always treated as
    // agent_only (never on the submitter form) and stored as text. Evaluated
    // automatically at ticket-create after form values land, and on demand
    // via POST /api/tickets/:id/recompute-fields. See services/formula.js.
    await client.query(`ALTER TABLE custom_field_defs ADD COLUMN IF NOT EXISTS computed BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE custom_field_defs ADD COLUMN IF NOT EXISTS formula TEXT`);
    // Widen entity_type on existing installs to allow consumable custom fields
    // (the inline CHECK above only applies to fresh CREATE TABLE).
    await client.query(`ALTER TABLE custom_field_defs DROP CONSTRAINT IF EXISTS custom_field_defs_entity_type_check`);
    await client.query(`ALTER TABLE custom_field_defs ADD CONSTRAINT custom_field_defs_entity_type_check CHECK (entity_type IN ('asset', 'ticket', 'consumable'))`);
    // Allow the multiselect type on pre-existing installs (CHECK was created
    // before multiselect existed). Multiselect values are stored as a JSON
    // array of option values in value_text.
    await client.query(`ALTER TABLE custom_field_defs DROP CONSTRAINT IF EXISTS custom_field_defs_type_check`);
    await client.query(`ALTER TABLE custom_field_defs ADD CONSTRAINT custom_field_defs_type_check CHECK (type IN ('text','number','date','bool','select','multiselect'))`);
    // Replace the global UNIQUE(entity_type, slug) with two partial uniques so
    // a slug can repeat across projects but stays unique within a scope.
    await client.query(`ALTER TABLE custom_field_defs DROP CONSTRAINT IF EXISTS custom_field_defs_entity_type_slug_key`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_cfd_global ON custom_field_defs(entity_type, slug) WHERE project_id IS NULL`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_cfd_project ON custom_field_defs(entity_type, slug, project_id) WHERE project_id IS NOT NULL`);

    // Custom field values gain a ticket_id parallel to asset_id (exactly one
    // set per row). value_text_enc holds the ciphertext for sensitive defs.
    await client.query(`ALTER TABLE custom_field_values ADD COLUMN IF NOT EXISTS ticket_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE`);
    await client.query(`ALTER TABLE custom_field_values ADD COLUMN IF NOT EXISTS value_text_enc BYTEA`);
    // The original inline UNIQUE(def_id, asset_id) can't express "one of
    // asset/ticket"; swap it for two partial uniques.
    await client.query(`ALTER TABLE custom_field_values DROP CONSTRAINT IF EXISTS custom_field_values_def_id_asset_id_key`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_cfv_asset ON custom_field_values(def_id, asset_id) WHERE asset_id IS NOT NULL`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_cfv_ticket ON custom_field_values(def_id, ticket_id) WHERE ticket_id IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_cfv_ticket ON custom_field_values(ticket_id) WHERE ticket_id IS NOT NULL`);
    // (custom_field_values.consumable_id is added later — after the consumables
    // table is created — so its FK target exists.)

    // Category → form → field-binding. A category is a project sub-grouping
    // ("Service Request", "HR"); a form is a request type ("Onboarding") that
    // pulls in fields; the binding row carries the per-form `required` flag —
    // required-ness lives HERE, never on the def, so a field is only mandatory
    // on the forms that opt in (the anti-bleed guarantee).
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_categories (
        id SERIAL PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(project_id, name)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_categories_project ON ticket_categories(project_id, sort_order, id)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_forms (
        id SERIAL PRIMARY KEY,
        category_id INTEGER NOT NULL REFERENCES ticket_categories(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(category_id, name)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_forms_category ON ticket_forms(category_id, sort_order, id)`);
    // Boilerplate that pre-fills the new-ticket Title/Description when this
    // form is chosen — the structured fields carry the actual request data.
    await client.query(`ALTER TABLE ticket_forms ADD COLUMN IF NOT EXISTS default_title TEXT`);
    await client.query(`ALTER TABLE ticket_forms ADD COLUMN IF NOT EXISTS default_description TEXT`);
    // Optional default form for a category — pre-selected on the new-ticket
    // form when the category is chosen. Added here (not in the categories
    // block) because it FKs ticket_forms, which is created just above.
    await client.query(`ALTER TABLE ticket_categories ADD COLUMN IF NOT EXISTS default_form_id INTEGER REFERENCES ticket_forms(id) ON DELETE SET NULL`);
    // URL slugs for deep-linkable new-ticket URLs:
    //   /tickets/new/<project-prefix>/<category-slug>/<form-slug>
    // Editable; backfilled from the name as kebab-case. Uniqueness is enforced
    // in the API (within project / within category), not at the DB level, so a
    // messy backfill can't block boot.
    await client.query(`ALTER TABLE ticket_categories ADD COLUMN IF NOT EXISTS slug TEXT`);
    await client.query(`ALTER TABLE ticket_forms ADD COLUMN IF NOT EXISTS slug TEXT`);
    await client.query(`UPDATE ticket_categories SET slug = NULLIF(trim(both '-' from regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g')), '') WHERE slug IS NULL`);
    await client.query(`UPDATE ticket_forms SET slug = NULLIF(trim(both '-' from regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g')), '') WHERE slug IS NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_categories_slug ON ticket_categories(project_id, slug)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_forms_slug ON ticket_forms(category_id, slug)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_form_fields (
        id SERIAL PRIMARY KEY,
        form_id INTEGER NOT NULL REFERENCES ticket_forms(id) ON DELETE CASCADE,
        field_def_id INTEGER NOT NULL REFERENCES custom_field_defs(id) ON DELETE CASCADE,
        required BOOLEAN NOT NULL DEFAULT FALSE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        UNIQUE(form_id, field_def_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_form_fields_form ON ticket_form_fields(form_id, sort_order, id)`);
    // Which form filed a ticket (for display + reporting). NULL for legacy /
    // alert / email-ingested tickets that never went through a form.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS form_id INTEGER REFERENCES ticket_forms(id) ON DELETE SET NULL`);
    // Ad-hoc field bindings: individual custom fields a handler attached to
    // one ticket outside of any form (pick-and-choose). The ticket's editable
    // field set = its form's fields ∪ these. Never required.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_adhoc_fields (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        field_def_id INTEGER NOT NULL REFERENCES custom_field_defs(id) ON DELETE CASCADE,
        added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(ticket_id, field_def_id)
      )
    `);

    // Audit + dedup log. UNIQUE(source_id, external_event_id) blocks Zabbix
    // resends from spawning duplicate tickets even if the mapper logic
    // changes. raw_payload kept for debugging when a mapper misbehaves.
    await client.query(`
      CREATE TABLE IF NOT EXISTS external_alert_event (
        id SERIAL PRIMARY KEY,
        source_id INTEGER NOT NULL REFERENCES external_alert_source(id) ON DELETE CASCADE,
        external_event_id TEXT NOT NULL,
        ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
        event_type TEXT NOT NULL,
        raw_payload JSONB NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(source_id, external_event_id, event_type)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_alert_event_source ON external_alert_event(source_id, received_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_alert_event_ticket ON external_alert_event(ticket_id)`);

    // Tickets carry a back-pointer to the originating monitoring event so
    // recoveries / repeat-firings can find the open ticket. Format:
    //   external_ref = '<preset>:<external_event_id>'  e.g. 'zabbix:1842937'
    // Partial unique index prevents two open tickets sharing a ref while
    // still allowing the column to be NULL for human-filed tickets.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS external_ref TEXT`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS external_source TEXT`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS external_alert_source_id INTEGER REFERENCES external_alert_source(id) ON DELETE SET NULL`);
    // Ticket → asset link. Optional; gated per-project by
    // projects.allow_asset_linking. SET NULL on asset deletion keeps
    // ticket history intact when an asset is decommissioned.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS asset_id INTEGER REFERENCES assets(id) ON DELETE SET NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_asset ON tickets(asset_id) WHERE asset_id IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_external_ref ON tickets(external_ref) WHERE external_ref IS NOT NULL`);

    // Canned responses — reusable comment text. scope='global' rows are
    // visible to everyone; scope='user' rows belong to user_id only.
    // category is free-form for grouping in the picker UI ("Printer",
    // "Vendor", etc.). use_count + last_used_at drive a "frequent" sort.
    await client.query(`
      CREATE TABLE IF NOT EXISTS canned_responses (
        id SERIAL PRIMARY KEY,
        scope TEXT NOT NULL CHECK (scope IN ('global', 'user')),
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        category TEXT,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        use_count INTEGER NOT NULL DEFAULT 0,
        last_used_at TIMESTAMPTZ,
        CONSTRAINT canned_user_scope_consistency CHECK (
          (scope = 'global' AND user_id IS NULL) OR
          (scope = 'user' AND user_id IS NOT NULL)
        )
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_canned_user ON canned_responses(user_id) WHERE user_id IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_canned_scope ON canned_responses(scope, category)`);
    // Optional per-project scope. NULL or empty array = applies to all
    // projects. When set, the response only surfaces for tickets in one
    // of the listed projects.
    await client.query(`ALTER TABLE canned_responses ADD COLUMN IF NOT EXISTS project_ids INTEGER[]`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_canned_projects ON canned_responses USING GIN(project_ids)`);

    // ── Notifications matrix refactor ────────────────────────────────────
    // Buffered email rows when a user has email_digest != 'instant'.
    // Each row carries enough payload snapshot to render the digest
    // without re-querying the source ticket. Indexed for the flusher's
    // "ripe & unsent" lookup.
    await client.query(`
      CREATE TABLE IF NOT EXISTS notification_outbox (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        event_type TEXT NOT NULL,
        ticket_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE,
        payload JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        scheduled_flush_at TIMESTAMPTZ NOT NULL,
        sent_at TIMESTAMPTZ
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_notif_outbox_pending ON notification_outbox (user_id, scheduled_flush_at) WHERE sent_at IS NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_notif_outbox_ticket ON notification_outbox (ticket_id) WHERE sent_at IS NULL`);
    await client.query(`INSERT INTO system_jobs (name) VALUES ('notification_outbox') ON CONFLICT DO NOTHING`);

    // Backfill notification_prefs + email_digest into every existing
    // users.preferences blob. Only writes the keys when missing — safe
    // to re-run.
    await client.query(`
      UPDATE users
         SET preferences = preferences
           || CASE WHEN preferences ? 'notification_prefs' THEN '{}'::jsonb
                   ELSE jsonb_build_object('notification_prefs', $1::jsonb) END
           || CASE WHEN preferences ? 'email_digest' THEN '{}'::jsonb
                   ELSE jsonb_build_object('email_digest', $2::text) END
    `, [JSON.stringify(DEFAULT_NOTIFICATION_PREFS), DEFAULT_EMAIL_DIGEST]);

    // One-time legacy-key sweep. The five deprecated flags are no longer
    // read; strip them so users.preferences stays clean. Idempotent —
    // re-running is a no-op once the keys are gone.
    await client.query(`
      UPDATE users
         SET preferences = preferences
           - 'email_on_comment'
           - 'email_on_status_change'
           - 'email_on_assignment'
           - 'push_on_assignment'
           - 'push_on_mention'
       WHERE preferences ?| ARRAY[
         'email_on_comment','email_on_status_change',
         'email_on_assignment','push_on_assignment','push_on_mention'
       ]
    `);

    // ── SLA tracker ──────────────────────────────────────────────────────
    // One row per (priority, project_id) pair. project_id IS NULL = org
    // default. Project-specific row overrides the default for that
    // (project, priority). Targets in minutes; sla.js converts to/from
    // due-at timestamps when applying to tickets.
    await client.query(`
      CREATE TABLE IF NOT EXISTS sla_policies (
        id SERIAL PRIMARY KEY,
        priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 5),
        project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
        response_target_minutes INTEGER NOT NULL CHECK (response_target_minutes > 0),
        resolve_target_minutes INTEGER NOT NULL CHECK (resolve_target_minutes > 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Cannot enforce UNIQUE(priority, project_id) directly because NULL
    // is not equal to NULL — use a partial unique index pair.
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sla_policies_org_default
      ON sla_policies(priority) WHERE project_id IS NULL`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sla_policies_project
      ON sla_policies(priority, project_id) WHERE project_id IS NOT NULL`);

    // Per-ticket SLA timer columns. Set on create from policyForTicket().
    // first_response_at populates when the first qualifying comment
    // posts (non-system, not by submitter). paused_at + paused_seconds
    // implement pause-on-blocker semantics so vendor/customer wait time
    // doesn't count against us.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_first_response_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_response_due_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_resolve_due_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_paused_seconds INTEGER NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_paused_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_response_breached BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_resolve_breached BOOLEAN NOT NULL DEFAULT FALSE`);
    // When the breach flag was first flipped — drives MTD breach
    // counts on the dashboard. Stays NULL for unbreached tickets.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_response_breached_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_resolve_breached_at TIMESTAMPTZ`);
    // Pre-breach warnings. warn_at fires before due_at — driven by the
    // policy's warning_threshold_percent (default 80). Same pause/resume
    // semantics as due_at. Notification fanout uses fanoutSlaWarning;
    // separate from breach so users can opt out of one without losing
    // the other.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_response_warn_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_resolve_warn_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_response_warned BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_resolve_warned BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_response_warned_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_resolve_warned_at TIMESTAMPTZ`);
    // D1 breakdown: split sla_paused_seconds by pause kind so the
    // dashboard can show "vendor wait" vs "internal hold" separately.
    // sla_pause_kind tracks the in-progress pause's kind so resume can
    // route to the right counter; semantic_tag 'awaiting_input' = vendor,
    // 'on_hold' = internal (default mapping in services/sla.js).
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_vendor_wait_seconds INTEGER NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_internal_hold_seconds INTEGER NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS sla_pause_kind TEXT CHECK (sla_pause_kind IN ('vendor', 'internal'))`);
    // One-time backfill: legacy sla_paused_seconds gets attributed to
    // vendor wait (the more common case). Idempotent — only updates
    // rows where the new counters are still zero and there's something
    // to attribute. Loss is acceptable: this is approximate history.
    await client.query(`
      UPDATE tickets
         SET sla_vendor_wait_seconds = sla_paused_seconds
       WHERE sla_paused_seconds > 0
         AND sla_vendor_wait_seconds = 0
         AND sla_internal_hold_seconds = 0
    `);
    // Backfill timestamps for any tickets that were already flagged
    // breached before this column existed. Use the due_at as the best
    // proxy. Only updates rows missing the timestamp — idempotent.
    await client.query(`
      UPDATE tickets SET sla_response_breached_at = sla_response_due_at
       WHERE sla_response_breached = TRUE
         AND sla_response_breached_at IS NULL
         AND sla_response_due_at IS NOT NULL
    `);
    await client.query(`
      UPDATE tickets SET sla_resolve_breached_at = sla_resolve_due_at
       WHERE sla_resolve_breached = TRUE
         AND sla_resolve_breached_at IS NULL
         AND sla_resolve_due_at IS NOT NULL
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_sla_response_breached_at
      ON tickets(sla_response_breached_at) WHERE sla_response_breached_at IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_sla_resolve_breached_at
      ON tickets(sla_resolve_breached_at) WHERE sla_resolve_breached_at IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_sla_response_due
      ON tickets(sla_response_due_at) WHERE sla_response_due_at IS NOT NULL AND sla_first_response_at IS NULL AND sla_response_breached = FALSE`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_sla_resolve_due
      ON tickets(sla_resolve_due_at) WHERE sla_resolve_due_at IS NOT NULL AND resolved_at IS NULL AND sla_resolve_breached = FALSE`);
    // Warn-at partial indexes mirror the due-at ones so the scheduler
    // sweep stays cheap as the ticket table grows.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_sla_response_warn
      ON tickets(sla_response_warn_at) WHERE sla_response_warn_at IS NOT NULL AND sla_first_response_at IS NULL AND sla_response_warned = FALSE`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_sla_resolve_warn
      ON tickets(sla_resolve_warn_at) WHERE sla_resolve_warn_at IS NOT NULL AND resolved_at IS NULL AND sla_resolve_warned = FALSE`);

    // Per-policy warning threshold (% of total window elapsed before
    // the warning fires). 80 = warn at 80% of the window. 0 disables.
    await client.query(`ALTER TABLE sla_policies ADD COLUMN IF NOT EXISTS warning_threshold_percent INTEGER NOT NULL DEFAULT 80 CHECK (warning_threshold_percent BETWEEN 0 AND 99)`);

    // Business hours — used by SLA clock math so a Friday-5pm ticket
    // doesn't burn through the weekend. One row per scope: project_id
    // NULL = org default. tz is an IANA name; days is a 0–6 array
    // (0=Sun..6=Sat). start/end are local clock times in tz.
    await client.query(`
      CREATE TABLE IF NOT EXISTS business_hours_policies (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
        tz TEXT NOT NULL DEFAULT 'America/Chicago',
        days INTEGER[] NOT NULL DEFAULT ARRAY[1,2,3,4,5],
        start_time TIME NOT NULL DEFAULT '09:00',
        end_time TIME NOT NULL DEFAULT '17:00',
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_business_hours_project
      ON business_hours_policies(project_id) WHERE project_id IS NOT NULL`);
    // SLA policy can pin a business-hours policy. NULL = clock runs
    // 24/7 (existing behavior pre-A3). Stays compatible with old rows.
    await client.query(`ALTER TABLE sla_policies ADD COLUMN IF NOT EXISTS business_hours_id INTEGER REFERENCES business_hours_policies(id) ON DELETE SET NULL`);

    // Seed an org default Mon-Fri 9-5 Central. Customers can edit or
    // disable. Idempotent.
    await client.query(`
      INSERT INTO business_hours_policies (name, project_id, tz, days, start_time, end_time, enabled)
      SELECT 'Org default — Mon–Fri 9–5 CT', NULL, 'America/Chicago', ARRAY[1,2,3,4,5], '09:00', '17:00', TRUE
      WHERE NOT EXISTS (SELECT 1 FROM business_hours_policies WHERE project_id IS NULL)
    `);

    // Holiday / exception dates: closed days overlaid on a business-hours
    // policy. The SLA clock and escalation delays skip them like a
    // weekend; billing prices them at the weekend multiplier. recurring
    // repeats the month/day every year (fixed-date holidays only —
    // "4th Thursday" style dates are entered per year).
    await client.query(`
      CREATE TABLE IF NOT EXISTS business_hours_holidays (
        id SERIAL PRIMARY KEY,
        business_hours_id INTEGER NOT NULL REFERENCES business_hours_policies(id) ON DELETE CASCADE,
        holiday_date DATE NOT NULL,
        name TEXT,
        recurring BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (business_hours_id, holiday_date)
      )
    `);
    // Rule-based holidays: kind 'nth_weekday' = "the nth (1-5, or -1 =
    // last) <weekday> of <month>" every year, e.g. the 4th Thursday of
    // November. observed moves a Saturday holiday to Friday and a Sunday
    // one to Monday. Rule rows leave holiday_date NULL. No holiday set is
    // seeded — each organisation enters its own. See services/holidays.js.
    await client.query(`ALTER TABLE business_hours_holidays ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'date'`);
    await client.query(`ALTER TABLE business_hours_holidays ADD COLUMN IF NOT EXISTS month INTEGER`);
    await client.query(`ALTER TABLE business_hours_holidays ADD COLUMN IF NOT EXISTS weekday INTEGER`);
    await client.query(`ALTER TABLE business_hours_holidays ADD COLUMN IF NOT EXISTS nth INTEGER`);
    await client.query(`ALTER TABLE business_hours_holidays ADD COLUMN IF NOT EXISTS observed BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE business_hours_holidays ALTER COLUMN holiday_date DROP NOT NULL`);
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'business_hours_holidays_shape') THEN
          ALTER TABLE business_hours_holidays ADD CONSTRAINT business_hours_holidays_shape CHECK (
            (kind = 'date' AND holiday_date IS NOT NULL)
            OR (kind = 'nth_weekday' AND month BETWEEN 1 AND 12 AND weekday BETWEEN 0 AND 6
                AND nth IN (1, 2, 3, 4, 5, -1))
          );
        END IF;
      END $$
    `);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_business_hours_holidays_rule
      ON business_hours_holidays(business_hours_id, month, weekday, nth) WHERE kind = 'nth_weekday'`);
    // Multi-day spans and partial days. span_days closes that many
    // consecutive days from the date a holiday is taken; closes_at makes it
    // an early close (open until then, closed after) and is single-day only.
    await client.query(`ALTER TABLE business_hours_holidays ADD COLUMN IF NOT EXISTS span_days INTEGER NOT NULL DEFAULT 1`);
    await client.query(`ALTER TABLE business_hours_holidays ADD COLUMN IF NOT EXISTS closes_at TIME`);
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'business_hours_holidays_span') THEN
          ALTER TABLE business_hours_holidays ADD CONSTRAINT business_hours_holidays_span CHECK (
            span_days BETWEEN 1 AND 14 AND (closes_at IS NULL OR span_days = 1)
          );
        END IF;
      END $$
    `);

    // Per-location business hours. A location-scoped row (location_id
    // set, project_id NULL) replaces the SLA policy's pinned window for
    // tickets at that location — see businessHours.policyForSla.
    // One org default: project_id AND location_id both NULL. (The
    // pre-location index keyed on project_id IS NULL alone.)
    await client.query(`ALTER TABLE business_hours_policies ADD COLUMN IF NOT EXISTS location_id INTEGER REFERENCES locations(id) ON DELETE CASCADE`);
    await client.query(`DROP INDEX IF EXISTS idx_business_hours_org_default`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_business_hours_org_default_v2
      ON business_hours_policies((project_id IS NULL)) WHERE project_id IS NULL AND location_id IS NULL`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_business_hours_location
      ON business_hours_policies(location_id) WHERE location_id IS NOT NULL`);
    // Ticket's site. Stamped on create from the submitter's company
    // membership (company_members.location_id); editable on the ticket.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS location_id INTEGER REFERENCES locations(id) ON DELETE SET NULL`);

    // Backfill warn_at on existing tickets: warn_at = created_at +
    // ((due_at - created_at) * threshold / 100). Idempotent — only
    // updates rows missing the warn_at column.
    await client.query(`
      UPDATE tickets t
         SET sla_response_warn_at = t.created_at + ((t.sla_response_due_at - t.created_at) * COALESCE(sp.warning_threshold_percent, 80) / 100.0),
             sla_resolve_warn_at  = t.created_at + ((t.sla_resolve_due_at  - t.created_at) * COALESCE(sp.warning_threshold_percent, 80) / 100.0)
        FROM sla_policies sp
       WHERE sp.project_id IS NULL
         AND sp.priority = COALESCE(t.effective_priority, 3)
         AND t.sla_response_warn_at IS NULL
         AND t.sla_resolve_warn_at IS NULL
         AND t.sla_response_due_at IS NOT NULL
         AND t.sla_resolve_due_at IS NOT NULL
    `);

    await client.query(`INSERT INTO system_jobs (name) VALUES ('sla_breach_check') ON CONFLICT DO NOTHING`);

    // Outbound SLA webhooks (Slack / Teams / PagerDuty / generic) fired on
    // warn + breach next to the in-app/email fanout — services/slaWebhooks.js.
    // target_enc holds the URL or PagerDuty routing key, secret_enc the
    // generic signing secret; both encrypted, never returned to clients
    // (target_hint is the masked display). project_id NULL = every
    // project; max_priority N fires for P1..PN.
    await client.query(`
      CREATE TABLE IF NOT EXISTS sla_webhooks (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('slack', 'teams', 'pagerduty', 'generic')),
        target_enc BYTEA NOT NULL,
        target_hint TEXT,
        secret_enc BYTEA,
        project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
        events TEXT[] NOT NULL DEFAULT ARRAY['breach_response', 'breach_resolve']::TEXT[],
        max_priority INTEGER NOT NULL DEFAULT 5 CHECK (max_priority BETWEEN 1 AND 5),
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        last_sent_at TIMESTAMPTZ,
        last_ok BOOLEAN,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Delivery log. dedup_key + resolved_at track open PagerDuty
    // incidents so the sweep can resolve them when the ticket resolves.
    await client.query(`
      CREATE TABLE IF NOT EXISTS sla_webhook_deliveries (
        id SERIAL PRIMARY KEY,
        webhook_id INTEGER NOT NULL REFERENCES sla_webhooks(id) ON DELETE CASCADE,
        ticket_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE,
        event TEXT NOT NULL,
        ok BOOLEAN NOT NULL,
        http_status INTEGER,
        error TEXT,
        dedup_key TEXT,
        resolved_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sla_webhook_deliveries_hook ON sla_webhook_deliveries(webhook_id, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sla_webhook_deliveries_open
      ON sla_webhook_deliveries(ticket_id) WHERE dedup_key IS NOT NULL AND resolved_at IS NULL AND ok = TRUE`);

    // Auto-assignment policies. Same (priority, project_id) scoping as
    // sla_policies — project-specific row beats org default. Strategy
    // controls how an agent is picked from agent_pool:
    //   round_robin  — cycle through agent_pool by index; cursor stored
    //                  on the row, incremented atomically per pick.
    //   case_load    — pick the agent with the fewest currently open
    //                  tickets (resolved_at IS NULL + status not closed).
    //   specific_user — return specific_user_id (pool ignored).
    // enabled=FALSE leaves tickets falling through to project default.
    await client.query(`
      CREATE TABLE IF NOT EXISTS assignment_policies (
        id SERIAL PRIMARY KEY,
        priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 5),
        project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
        strategy TEXT NOT NULL DEFAULT 'specific_user'
          CHECK (strategy IN ('round_robin', 'case_load', 'specific_user')),
        agent_pool INTEGER[] NOT NULL DEFAULT '{}'::int[],
        specific_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        round_robin_cursor INTEGER NOT NULL DEFAULT 0,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // priority_op lets one policy cover a priority range. With operators,
    // multiple rows can match the same ticket priority — resolution
    // picks the most specific (project-scoped beats org-default, '='
    // beats range operators, newest beats older). The old unique
    // indexes are dropped (idempotent: only drops if present).
    await client.query(`ALTER TABLE assignment_policies ADD COLUMN IF NOT EXISTS priority_op TEXT NOT NULL DEFAULT '=' CHECK (priority_op IN ('=', '<', '>', '<=', '>='))`);
    await client.query(`DROP INDEX IF EXISTS idx_assignment_policies_org_default`);
    await client.query(`DROP INDEX IF EXISTS idx_assignment_policies_project`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_assignment_policies_lookup
      ON assignment_policies(project_id, priority, priority_op) WHERE enabled = TRUE`);

    // Dedup-omit rules. Automated/reporter mail (e.g. monitoring alerts)
    // reuses an identical subject on every message, which collides with
    // the inbound auto-create dedup heuristics (same-title → comment-append,
    // strong-overlap → defer to manual queue). A matching enabled rule
    // tells tryAutoCreate to SKIP dedup entirely so each report spins up
    // its own ticket. `pattern` is a JS-regex source compiled with `flags`
    // (validated on write). `scope` decides which inbound field(s) the
    // pattern is tested against. See services/dedupOmit.js.
    await client.query(`
      CREATE TABLE IF NOT EXISTS dedup_omit_rules (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        pattern TEXT NOT NULL,
        flags TEXT NOT NULL DEFAULT 'i',
        scope TEXT NOT NULL DEFAULT 'title'
          CHECK (scope IN ('title', 'body', 'title_body')),
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_dedup_omit_enabled
      ON dedup_omit_rules(enabled) WHERE enabled = TRUE`);

    // Escalation chains. One row = one step. Steps grouped by
    // (priority, project_id, trigger); step_order drives execution.
    // Trigger names mirror the four SLA milestones surfaced by
    // tickWarnings + tickBreaches. delay_minutes = grace period after
    // the trigger before this step fires (0 = immediately). Actions:
    //   notify_user / notify_role  — fan out to user or all users in role
    //   reassign_user / reassign_role — UPDATE assigned_to (role pick
    //     uses the first active user with that role on the project;
    //     refine in a later PR if round-robin among managers is needed)
    // Tickets track which steps have fired via tickets.escalation_steps_fired
    // so a single trigger doesn't re-fire a step on every scheduler tick.
    await client.query(`
      CREATE TABLE IF NOT EXISTS escalation_chain_steps (
        id SERIAL PRIMARY KEY,
        priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 5),
        project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
        trigger TEXT NOT NULL CHECK (trigger IN (
          'warning_response', 'warning_resolve',
          'breach_response',  'breach_resolve'
        )),
        step_order INTEGER NOT NULL DEFAULT 1,
        delay_minutes INTEGER NOT NULL DEFAULT 0 CHECK (delay_minutes >= 0),
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`ALTER TABLE escalation_chain_steps ADD COLUMN IF NOT EXISTS priority_op TEXT NOT NULL DEFAULT '=' CHECK (priority_op IN ('=', '<', '>', '<=', '>='))`);
    await client.query(`DROP INDEX IF EXISTS idx_escalation_lookup`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_escalation_lookup
      ON escalation_chain_steps(priority, priority_op, project_id, trigger, enabled)`);

    // Multi-action support: one step can fan out to multiple actions
    // on the same (trigger, delay) without duplicating rows. Each entry
    // is { kind, target_user_id?, target_role? } — kind ∈ notify_user /
    // notify_role / notify_assignee / reassign_user / reassign_role.
    // 'notify_assignee' targets the ticket's current assignee directly,
    // avoiding the ambiguity of notify_role when many users share a role.
    await client.query(`ALTER TABLE escalation_chain_steps ADD COLUMN IF NOT EXISTS actions JSONB NOT NULL DEFAULT '[]'::jsonb`);
    // Backfill from legacy single-action columns into the actions array
    // only when those columns still exist (first run after upgrade).
    // Subsequent boots skip the UPDATE because the cols have been dropped.
    await client.query(`
      DO $do$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_name='escalation_chain_steps' AND column_name='action'
        ) THEN
          UPDATE escalation_chain_steps
             SET actions = jsonb_build_array(
                   jsonb_strip_nulls(jsonb_build_object(
                     'kind', action,
                     'target_user_id', target_user_id,
                     'target_role', target_role
                   ))
                 )
           WHERE jsonb_array_length(actions) = 0
             AND action IS NOT NULL;
        END IF;
      END
      $do$;
    `);
    // Drop legacy single-action columns + their CHECK constraint. New
    // code reads/writes only the actions[] array. Safe because the
    // module shipped in the current (held) v0.7.0 work — no prior
    // release depended on this shape.
    await client.query(`ALTER TABLE escalation_chain_steps DROP COLUMN IF EXISTS action`);
    await client.query(`ALTER TABLE escalation_chain_steps DROP COLUMN IF EXISTS target_user_id`);
    await client.query(`ALTER TABLE escalation_chain_steps DROP COLUMN IF EXISTS target_role`);

    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS escalation_steps_fired INTEGER[] NOT NULL DEFAULT '{}'::int[]`);
    // Snapshot of the priority the chain first matched against on this
    // ticket. Written the first time a `bump_priority` action fires.
    // After that, the chain matcher uses this column instead of
    // effective_priority so bumping doesn't re-enter the chain at the
    // newly elevated tier (would cascade indefinitely). NULL = never
    // bumped; matcher falls back to effective_priority. Reset only on
    // ticket delete; admin re-priority does NOT clear it (intentional —
    // an admin overriding priority on a previously-escalated ticket
    // shouldn't re-arm the chain at a different tier).
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS escalation_priority_snapshot INTEGER CHECK (escalation_priority_snapshot BETWEEN 1 AND 5)`);

    // On-call rotations for notify_oncall / reassign_oncall escalation
    // actions. A rotation cycles member_ids in order, shift_hours each,
    // starting at handoff_at — who is on call is computed, not stored
    // (services/oncall.js). project_id NULL = org-wide; a project's own
    // rotations beat org-wide ones. Overrides put a user on call for a
    // window (swaps, leave cover) and beat the rotation.
    await client.query(`
      CREATE TABLE IF NOT EXISTS oncall_rotations (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
        member_ids INTEGER[] NOT NULL DEFAULT '{}'::int[],
        shift_hours INTEGER NOT NULL DEFAULT 168 CHECK (shift_hours BETWEEN 1 AND 8760),
        handoff_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_oncall_rotations_project ON oncall_rotations(project_id) WHERE enabled = TRUE`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS oncall_overrides (
        id SERIAL PRIMARY KEY,
        rotation_id INTEGER NOT NULL REFERENCES oncall_rotations(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        starts_at TIMESTAMPTZ NOT NULL,
        ends_at TIMESTAMPTZ NOT NULL,
        note TEXT,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (ends_at > starts_at)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_oncall_overrides_rotation ON oncall_overrides(rotation_id, ends_at)`);

    // Sensible org-default targets per priority. Idempotent: only inserts
    // when the row doesn't already exist. Customers tune these in the
    // admin UI; these are starting values.
    //   P1: respond within 30 min, resolve within 4 hrs   (critical)
    //   P2: respond within 1 hr,    resolve within 8 hrs   (high)
    //   P3: respond within 4 hrs,   resolve within 24 hrs  (normal)
    //   P4: respond within 8 hrs,   resolve within 72 hrs  (low)
    //   P5: respond within 1 day,   resolve within 7 days  (cosmetic / planning)
    await client.query(`
      INSERT INTO sla_policies (priority, project_id, response_target_minutes, resolve_target_minutes)
      VALUES
        (1, NULL,   30,    240),
        (2, NULL,   60,    480),
        (3, NULL,  240,   1440),
        (4, NULL,  480,   4320),
        (5, NULL, 1440,  10080)
      ON CONFLICT DO NOTHING
    `);

    // One-time backfill: any pre-existing ticket without sla_*_due_at
    // gets timers stamped from its created_at + the matching policy
    // target. Tickets already past due will be flagged on the next
    // breach tick. Updates only rows where the column is currently null
    // — re-running the migration is a no-op once stamped.
    //
    // WARNING: this stamps WALL-CLOCK (no business-hours math). It is a
    // safety net for pre-A3 rows only; create paths (POST /api/tickets,
    // inboundProcessor) must call sla.applyPolicyOnCreate so new tickets
    // never reach this backfill with NULL columns. If you see a recent
    // ticket getting wall-clock timers, fix the create path — do not
    // teach this backfill about business hours.
    await client.query(`
      UPDATE tickets t
         SET sla_response_due_at = t.created_at + (sp.response_target_minutes || ' minutes')::interval,
             sla_resolve_due_at  = t.created_at + (sp.resolve_target_minutes  || ' minutes')::interval
        FROM sla_policies sp
       WHERE sp.project_id IS NULL
         AND sp.priority = COALESCE(t.effective_priority, 3)
         AND t.sla_response_due_at IS NULL
         AND t.sla_resolve_due_at IS NULL
    `);
    // ── BYO-AI text rewrite ──────────────────────────────────────────────
    // Per-user encrypted API key for the user's chosen AI provider.
    // Non-secret config (provider id, endpoint, model, default tone /
    // verbosity, enabled flag) lives under users.preferences.ai_assist
    // JSONB — no schema needed. The api key is always encrypted at rest
    // via the standard envelope wrapper.
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_api_key_enc BYTEA`);

    // Org-level kill switch. Admin can disable BYO-AI for the entire org
    // (compliance / data-handling override). Default ON — feature is
    // opt-in per user; org-level just gates whether per-user opt-in is
    // possible at all.
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS ai_assist_enabled BOOLEAN NOT NULL DEFAULT TRUE`);
    // Org-wide toggle for the project AI context feature. When OFF, no
    // project's ai_context_md is ever included in the rewrite prompt
    // regardless of per-project / per-user settings. Default ON.
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS ai_project_context_enabled BOOLEAN NOT NULL DEFAULT TRUE`);
    // Org-wide visibility tier for the AI usage badge on comments +
    // tickets. 'self_and_admin' (default) = author + Admins see; 'admin_only'
    // = Admins only; 'all_users' = every internal user sees (vendors never).
    // A per-comment ai_publish_consent (snapshotted from the author's user
    // pref at apply time) can override admin_only/self_and_admin upward to
    // org-wide visibility for that single comment.
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS ai_disclosure_audience TEXT NOT NULL DEFAULT 'self_and_admin' CHECK (ai_disclosure_audience IN ('self_and_admin','admin_only','all_users'))`);
    // Org-wide default project (e.g. Incident). A user's own
    // users.default_project_id overrides it; NULL there = use this.
    await client.query(`ALTER TABLE branding ADD COLUMN IF NOT EXISTS default_project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL`);

    // Per-rewrite log. Every successful /api/ai/rewrite call writes a
    // row. When the user clicks 'Apply' in the modal, the consuming
    // endpoint (comment POST / ticket description PATCH) takes the
    // log_id, validates ownership + un-applied state, copies the
    // provider/model/tokens onto the saved row, and marks the log as
    // applied. Logs are kept long-term for usage reporting; one-shot
    // 'applied' flag prevents replay.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_rewrite_logs (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        surface TEXT NOT NULL,
        project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        tone TEXT,
        verbosity TEXT,
        eli5 BOOLEAN NOT NULL DEFAULT FALSE,
        applied_to_table TEXT,
        applied_to_id INTEGER,
        applied_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ai_rewrite_logs_user_created ON ai_rewrite_logs(user_id, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ai_rewrite_logs_unapplied ON ai_rewrite_logs(user_id) WHERE applied_at IS NULL`);
    // Track whether the project AI context was actually injected on this
    // call. Surfaces in the badge popover as an extra disclosure line.
    await client.query(`ALTER TABLE ai_rewrite_logs ADD COLUMN IF NOT EXISTS project_context_used BOOLEAN NOT NULL DEFAULT FALSE`);
    // Source of credentials — 'user' (BYOK) or 'org' (admin-managed).
    // Lets usage reports attribute cost to the right party.
    await client.query(`ALTER TABLE ai_rewrite_logs ADD COLUMN IF NOT EXISTS config_source TEXT`);

    // Per-comment AI usage metadata. Set when an AI rewrite was applied
    // before posting. ai_publish_consent snapshots the author's
    // 'publish my AI usage' pref at apply time so future pref changes
    // don't retroactively widen visibility.
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS ai_provider TEXT`);
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS ai_model TEXT`);
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS ai_input_tokens INTEGER`);
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS ai_output_tokens INTEGER`);
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS ai_tone TEXT`);
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS ai_verbosity TEXT`);
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS ai_eli5 BOOLEAN`);
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS ai_publish_consent BOOLEAN`);
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS ai_project_context_used BOOLEAN`);

    // v0.8.0 — author / handler can edit a posted comment. edited_at NULL
    // means "never edited". Editing clears the ai_* snapshot above because
    // the comment is no longer purely AI output once a human revises it.
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ`);

    // v0.8.0 — distributed_at marks the first moment the comment was
    // exposed to a non-author user via either internal fanout (follower /
    // mention notification) or a non-author UI read. Used to suppress
    // the "(edited)" badge when nobody but the author saw the original.
    // Vendor outbound (sendVendorEmail) does NOT stamp this — vendors are
    // out of band and the user-facing badge is for internal recipients.
    await client.query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS distributed_at TIMESTAMPTZ`);
    // Backfill: pre-existing comments were all visible to everyone before
    // the column existed, so an edit on an old comment must surface
    // "(edited)". The 1-minute floor avoids stamping rows that landed
    // moments before startup — those genuinely may not have been seen
    // yet and the live read/fanout paths will stamp them organically.
    await client.query(`
      UPDATE comments
         SET distributed_at = created_at
       WHERE distributed_at IS NULL
         AND created_at < NOW() - INTERVAL '1 minute'
    `);

    // Same metadata for tickets (description / title rewrites).
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS ai_provider TEXT`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS ai_model TEXT`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS ai_input_tokens INTEGER`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS ai_output_tokens INTEGER`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS ai_tone TEXT`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS ai_verbosity TEXT`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS ai_eli5 BOOLEAN`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS ai_publish_consent BOOLEAN`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS ai_project_context_used BOOLEAN`);

    // ── Login security — attempt audit + IP-based blocking ──────────────
    // Logs every /auth/local/login + bootstrap attempt for forensics and
    // to feed the IP rate limiter. Indexed by ip + email for fast
    // lookback windows. Rows are small; long retention OK.
    await client.query(`
      CREATE TABLE IF NOT EXISTS login_attempts (
        id BIGSERIAL PRIMARY KEY,
        email_attempted TEXT,
        ip TEXT,
        user_agent TEXT,
        success BOOLEAN NOT NULL,
        reason TEXT,
        honeypot_filled BOOLEAN NOT NULL DEFAULT FALSE,
        form_dwell_ms INTEGER,
        attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_login_attempts_ip_time ON login_attempts(ip, attempted_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_login_attempts_email_time ON login_attempts(email_attempted, attempted_at DESC) WHERE email_attempted IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_login_attempts_failures ON login_attempts(ip, attempted_at DESC) WHERE success = FALSE`);

    // ── AI Settings — dedicated singleton table ──────────────────────────
    // Centralizes BYO-AI / org-managed-AI configuration that previously
    // lived under branding.ai_*. Three admin-facing layers:
    //   1. Integration  — org provider / endpoint / model + encrypted key
    //   2. Permissions  — enabled, disclosure audience, BYOK policy
    //   3. Project ctx  — feature toggle lives here, content edited inline
    //
    // When org_locked=TRUE, users cannot override the org config — every
    // rewrite uses the org credentials. When allow_user_byok=TRUE and
    // org_locked=FALSE, users may set their own provider/model/key.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ai_settings (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        org_provider TEXT,
        org_endpoint TEXT,
        org_model TEXT,
        org_api_key_enc BYTEA,
        org_locked BOOLEAN NOT NULL DEFAULT FALSE,
        allow_user_byok BOOLEAN NOT NULL DEFAULT TRUE,
        project_context_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        disclosure_audience TEXT NOT NULL DEFAULT 'self_and_admin'
          CHECK (disclosure_audience IN ('self_and_admin','admin_only','all_users')),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Backfill from existing branding.ai_* on first run. Idempotent —
    // only inserts when the singleton row is missing.
    await client.query(`
      INSERT INTO ai_settings (id, enabled, project_context_enabled, disclosure_audience)
      SELECT 1,
             COALESCE((SELECT ai_assist_enabled FROM branding WHERE id = 1), TRUE),
             COALESCE((SELECT ai_project_context_enabled FROM branding WHERE id = 1), TRUE),
             COALESCE((SELECT ai_disclosure_audience FROM branding WHERE id = 1), 'self_and_admin')
      ON CONFLICT DO NOTHING
    `);

    // ── Knowledge Base — per-project articles with version history ───────
    // BlockNote editor stores rich content as JSON; content_text is the
    // plain-text extraction kept in sync for FTS + summaries. Slug is
    // unique per project so different projects can use the same slug.
    // Soft delete via status='archived'.
    await client.query(`
      CREATE TABLE IF NOT EXISTS kb_articles (
        id SERIAL PRIMARY KEY,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        content_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        content_text TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'draft'
          CHECK (status IN ('draft','published','archived')),
        author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        last_edited_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        published_at TIMESTAMPTZ,
        view_count INTEGER NOT NULL DEFAULT 0,
        UNIQUE(project_id, slug)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_kb_articles_project ON kb_articles(project_id, status, updated_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_kb_articles_fts ON kb_articles USING GIN (to_tsvector('english', coalesce(title,'') || ' ' || coalesce(content_text,'')))`);

    // KB tagging + ticket linking (Phase: KB ↔ Tickets).
    //
    // tags       — admin-curated per-article topic labels. Powers the
    //              "Related articles" / suggestion ranker (matched
    //              against ticket titles via pg_trgm similarity) and
    //              a future tag-filter on the KB index.
    // keywords   — optional manual match-boost terms. When the title
    //              alone is too generic ("Printer offline"), the
    //              keywords list ("HP ColorJet OfficeNet 4840 paper
    //              jam toner") gives the similarity ranker more to
    //              chew on without polluting the human-facing title.
    // Validation lives in the route (lowercase, length, count caps);
    // the column shape is intentionally permissive so we can adjust
    // rules without a migration.
    await client.query(`ALTER TABLE kb_articles ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}'::text[]`);
    await client.query(`ALTER TABLE kb_articles ADD COLUMN IF NOT EXISTS keywords TEXT[] NOT NULL DEFAULT '{}'::text[]`);
    // v0.8.x — agent_only restricts both read AND write of the article
    // to "handlers" on the article's project — same gate as Notes
    // (global Admin/Manager/Tech, OR a project member with a handler
    // role_override / is_agent=TRUE on that project). Submitters /
    // Viewers / non-agent project members can't see the row at all.
    // Delete on an agent_only article is further restricted to global
    // Admin.
    await client.query(`ALTER TABLE kb_articles ADD COLUMN IF NOT EXISTS agent_only BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_kb_articles_agent_only ON kb_articles(project_id) WHERE agent_only = TRUE`);

    // v0.8.x — runbook variant of KB articles. kind='runbook' marks an
    // article whose content is a step-by-step checklist (BlockNote
    // checkListItem blocks) with optional @canned:<slug> pill insertions
    // that prefill the comment composer when clicked from a ticket.
    // Editing / version history / agent_only / suggestion ranker all
    // ride existing kb_articles plumbing — kind is just a flag the
    // ticket-side runbook panel uses to filter the picker.
    await client.query(`ALTER TABLE kb_articles ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'article'
      CHECK (kind IN ('article','runbook'))`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_kb_articles_runbooks ON kb_articles(project_id) WHERE kind = 'runbook'`);
    // Optional source PDF attached to a local KB article (e.g. a vendor
    // manual). Served inline at /api/kb/articles/:id/pdf so links can carry
    // #page=/#search= anchors; stored like ticket attachments (UPLOADS_DIR,
    // encrypted at rest in standard mode).
    await client.query(`ALTER TABLE kb_articles ADD COLUMN IF NOT EXISTS pdf_filename TEXT`);
    await client.query(`ALTER TABLE kb_articles ADD COLUMN IF NOT EXISTS pdf_original_name TEXT`);
    await client.query(`ALTER TABLE kb_articles ADD COLUMN IF NOT EXISTS pdf_size INTEGER`);
    await client.query(`ALTER TABLE kb_articles ADD COLUMN IF NOT EXISTS pdf_encrypted BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE kb_articles ADD COLUMN IF NOT EXISTS pdf_uploaded_at TIMESTAMPTZ`);

    // Per-ticket runbook execution state. One row per (ticket, runbook)
    // — opening the same runbook on two tickets has independent
    // checkbox state. step_states is { "<blockId>": { checked: bool,
    // checked_by: int, checked_at: tsISO } } so we don't have to
    // schema-up every block id. started_by/_at stamp the first
    // toggle; completed_at flips when all known steps are checked
    // (computed client-side, server stamps when caller POSTs complete).
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_runbook_runs (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        article_id INTEGER NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
        step_states JSONB NOT NULL DEFAULT '{}'::jsonb,
        started_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ,
        UNIQUE(ticket_id, article_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_runbook_runs_ticket ON ticket_runbook_runs(ticket_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_kb_articles_tags ON kb_articles USING GIN(tags)`);
    // Trigram index on plain title for the suggestion ranker. Postgres
    // refuses to index expressions containing array_to_string (STABLE,
    // not IMMUTABLE), so we keep the composite "title + tags +
    // keywords" matching at query time (similarity() works fine without
    // an index; KB sizes stay small enough for sequential scans). The
    // title trigram index alone still accelerates substring matches in
    // the future picker / search endpoints.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_kb_articles_title_trgm ON kb_articles USING GIN (title gin_trgm_ops)`);

    // Ticket -> KB junction. One row per (ticket, article). kind
    // tracks how the link was created so we can later tell suggestion
    // adoption from manual linking and from system-generated promotes.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_kb_links (
        ticket_id  INTEGER NOT NULL REFERENCES tickets(id)     ON DELETE CASCADE,
        article_id INTEGER NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
        kind       TEXT    NOT NULL DEFAULT 'manual'
                   CHECK (kind IN ('manual', 'suggested_accepted', 'system')),
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (ticket_id, article_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_kb_links_article ON ticket_kb_links(article_id)`);

    // Per-ticket free-text resolution summary. Captured (optional) on
    // close. Drives the "Fix applied" filter together with kb_links:
    //   has_fix = (resolution_summary IS NOT NULL) OR EXISTS(kb_links)
    // No CHECK on length — the column is TEXT to allow markdown.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS resolution_summary TEXT`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS resolution_summary_enc BYTEA`);

    // Version snapshots — written on every save. Lets editors revert
    // and shows a change history surface. version_no monotonic per
    // article (computed at insert time).
    await client.query(`
      CREATE TABLE IF NOT EXISTS kb_article_versions (
        id SERIAL PRIMARY KEY,
        article_id INTEGER NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
        version_no INTEGER NOT NULL,
        title TEXT NOT NULL,
        content_json JSONB NOT NULL,
        content_text TEXT NOT NULL,
        author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        change_summary TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(article_id, version_no)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_kb_versions_article ON kb_article_versions(article_id, version_no DESC)`);

    // First-class deduped alert records. Distinct from external_alert_event
    // (immutable audit log): alerts is one row per (source_id,
    // external_event_id), state-machine'd between firing → recovered.
    // Ticket creation is no longer automatic — it goes through
    // alert_rules below.
    await client.query(`
      CREATE TABLE IF NOT EXISTS alerts (
        id BIGSERIAL PRIMARY KEY,
        source_id INTEGER NOT NULL REFERENCES external_alert_source(id) ON DELETE CASCADE,
        external_event_id TEXT NOT NULL,
        external_ref TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'firing' CHECK (state IN ('firing','acknowledged','recovered','suppressed')),
        severity TEXT,
        severity_rank SMALLINT,
        title TEXT,
        title_enc BYTEA,
        description TEXT,
        description_enc BYTEA,
        user_email TEXT,
        vendor_ref TEXT,
        raw_payload JSONB,
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        recovered_at TIMESTAMPTZ,
        refire_count INTEGER NOT NULL DEFAULT 0,
        ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
        promoted_at TIMESTAMPTZ,
        promoted_by_rule_id INTEGER,
        promoted_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        evaluated_at TIMESTAMPTZ,
        next_evaluation_at TIMESTAMPTZ,
        suppression_reason TEXT,
        UNIQUE(source_id, external_event_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_alerts_state_source ON alerts(state, source_id)`);
    // Widen the state enum: 'acknowledged' was added so an alert-driven
    // ticket leaving Open can flip its linked alert off the default
    // Problems board without losing the link. New deployments inherit
    // the new CHECK via the CREATE TABLE above; existing tenants get
    // the rebuilt constraint here. Idempotent.
    await client.query(`ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_state_check`);
    await client.query(`ALTER TABLE alerts ADD CONSTRAINT alerts_state_check
      CHECK (state IN ('firing','acknowledged','recovered','suppressed'))`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_alerts_ticket ON alerts(ticket_id) WHERE ticket_id IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_alerts_next_eval ON alerts(next_evaluation_at) WHERE next_evaluation_at IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_alerts_last_seen ON alerts(last_seen_at DESC)`);

    // Per-integration rules that decide whether an inbound alert gets
    // promoted to a ticket. First match (lowest priority value) wins.
    // match_conditions JSON shape — clauses AND'd:
    //   { severity_min_rank: 1..5,
    //     title_contains: ['needle','word'],     // any-of, case-insensitive
    //     title_excludes: ['ignore'],            // none-of
    //     description_contains: [...],
    //     description_excludes: [...],
    //     user_email_domain: '@example.com'  }
    // action: create_ticket | suppress | ignore
    // delay_minutes: 0 = immediate; >0 = stamp next_evaluation_at and let
    //   the scheduler re-check after the window before promoting.
    await client.query(`
      CREATE TABLE IF NOT EXISTS alert_rules (
        id SERIAL PRIMARY KEY,
        integration_id INTEGER NOT NULL REFERENCES external_alert_source(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 100,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        match_conditions JSONB NOT NULL DEFAULT '{}'::jsonb,
        action TEXT NOT NULL CHECK (action IN ('create_ticket','suppress','ignore')),
        delay_minutes INTEGER NOT NULL DEFAULT 0,
        ticket_overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_alert_rules_integration ON alert_rules(integration_id, enabled, priority)`);

    // Monitored items: one row per thing an integration watches (an
    // Uptime Kuma monitor, a host, a container), discovered the first
    // time an alert for it arrives. Admins can pin an item to a project;
    // the pin wins over rule overrides and the source default when the
    // alert is promoted to a ticket.
    //
    // alerts.item_key ties alert rows to their item and lets adapters
    // whose vendors don't send a per-outage id (Kuma sends only a
    // monitor id) correlate a recovery with the open outage.
    await client.query(`
      CREATE TABLE IF NOT EXISTS alert_monitored_items (
        id SERIAL PRIMARY KEY,
        source_id INTEGER NOT NULL REFERENCES external_alert_source(id) ON DELETE CASCADE,
        item_key TEXT NOT NULL,
        label TEXT,
        detail TEXT,
        project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
        pinned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        pinned_at TIMESTAMPTZ,
        last_state TEXT,
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(source_id, item_key)
      )
    `);
    await client.query(`ALTER TABLE alerts ADD COLUMN IF NOT EXISTS item_key TEXT`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_alerts_item ON alerts(source_id, item_key) WHERE item_key IS NOT NULL`);

    // Live status for monitored items, filled by adapters that expose a
    // pullStatus() (Uptime Kuma /metrics). last_state is shared with the
    // webhook path; state_since marks the last change. active = FALSE
    // when the item stopped appearing in its source's poll.
    await client.query(`ALTER TABLE alert_monitored_items ADD COLUMN IF NOT EXISTS external_id TEXT`);
    await client.query(`ALTER TABLE alert_monitored_items ADD COLUMN IF NOT EXISTS item_type TEXT`);
    await client.query(`ALTER TABLE alert_monitored_items ADD COLUMN IF NOT EXISTS uptime_1d NUMERIC(7,6)`);
    await client.query(`ALTER TABLE alert_monitored_items ADD COLUMN IF NOT EXISTS uptime_30d NUMERIC(7,6)`);
    await client.query(`ALTER TABLE alert_monitored_items ADD COLUMN IF NOT EXISTS response_ms INTEGER`);
    await client.query(`ALTER TABLE alert_monitored_items ADD COLUMN IF NOT EXISTS cert_days INTEGER`);
    await client.query(`ALTER TABLE alert_monitored_items ADD COLUMN IF NOT EXISTS polled_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE alert_monitored_items ADD COLUMN IF NOT EXISTS state_since TIMESTAMPTZ`);
    await client.query(`ALTER TABLE alert_monitored_items ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE`);
    // Services: an item can belong to a parent item (Uptime Kuma group
    // monitor = service, its monitors = components). is_primary marks
    // the component the service can't run without; when it is down the
    // service is down, when only supporting components are down the
    // service is a partial outage.
    await client.query(`ALTER TABLE alert_monitored_items ADD COLUMN IF NOT EXISTS parent_item_id INTEGER REFERENCES alert_monitored_items(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE alert_monitored_items ADD COLUMN IF NOT EXISTS is_primary BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_monitored_items_parent ON alert_monitored_items(parent_item_id) WHERE parent_item_id IS NOT NULL`);
    // Separate API base (polled, often an internal Docker URL) from the
    // human-facing web URL used for links in tickets.
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS web_url TEXT`);
    await client.query(`ALTER TABLE external_alert_source ADD COLUMN IF NOT EXISTS last_status_poll_at TIMESTAMPTZ`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS alert_item_state_changes (
        id BIGSERIAL PRIMARY KEY,
        item_id INTEGER NOT NULL REFERENCES alert_monitored_items(id) ON DELETE CASCADE,
        from_state TEXT,
        to_state TEXT NOT NULL,
        via TEXT,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_item_state_changes ON alert_item_state_changes(item_id, changed_at DESC)`);

    // Status pages: admin-curated views over monitored items, visible
    // to every logged-in user. section is free text; items render
    // grouped by section in sort_order.
    await client.query(`
      CREATE TABLE IF NOT EXISTS status_pages (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        description TEXT,
        sort_order INTEGER NOT NULL DEFAULT 100,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS status_page_items (
        id SERIAL PRIMARY KEY,
        page_id INTEGER NOT NULL REFERENCES status_pages(id) ON DELETE CASCADE,
        item_id INTEGER NOT NULL REFERENCES alert_monitored_items(id) ON DELETE CASCADE,
        section TEXT,
        display_name TEXT,
        sort_order INTEGER NOT NULL DEFAULT 100,
        UNIQUE(page_id, item_id)
      )
    `);
    // Visibility: public pages are readable by every logged-in user;
    // private pages only by Admin / Manager / Tech. Existing pages stay
    // public (prior behaviour).
    await client.query(`ALTER TABLE status_pages ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT TRUE`);
    // Email subscriptions: notify_state = up/down alerts for the page's
    // services; notify_changes = page changes (a service added).
    await client.query(`
      CREATE TABLE IF NOT EXISTS status_page_subscriptions (
        id SERIAL PRIMARY KEY,
        page_id INTEGER NOT NULL REFERENCES status_pages(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        notify_state BOOLEAN NOT NULL DEFAULT TRUE,
        notify_changes BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(page_id, user_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_status_page_subs_user ON status_page_subscriptions(user_id)`);
    // Optional project restriction: when a page has rows here, only
    // members of at least one of these projects see it (Admin / Manager
    // always do). See services/statusPageAccess.js.
    await client.query(`
      CREATE TABLE IF NOT EXISTS status_page_projects (
        page_id INTEGER NOT NULL REFERENCES status_pages(id) ON DELETE CASCADE,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        PRIMARY KEY (page_id, project_id)
      )
    `);
    // Notifier cursor over alert_item_state_changes (single row). NULL
    // last_change_id = not started; first tick jumps to the current max
    // so history is never emailed.
    await client.query(`
      CREATE TABLE IF NOT EXISTS status_page_notifier_state (
        id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        last_change_id BIGINT,
        last_run_at TIMESTAMPTZ
      )
    `);

    // Maintenance windows. While a window covering an item is active,
    // alerts for that item are recorded but not promoted to tickets;
    // promotion is re-checked when the window ends. work_notes is the
    // "what was done" write-up shown on status pages.
    await client.query(`
      CREATE TABLE IF NOT EXISTS maintenance_windows (
        id SERIAL PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT,
        work_notes TEXT,
        starts_at TIMESTAMPTZ NOT NULL,
        ends_at TIMESTAMPTZ NOT NULL,
        ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (ends_at > starts_at)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_maintenance_windows_time ON maintenance_windows(starts_at, ends_at)`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS maintenance_window_items (
        window_id INTEGER NOT NULL REFERENCES maintenance_windows(id) ON DELETE CASCADE,
        item_id INTEGER NOT NULL REFERENCES alert_monitored_items(id) ON DELETE CASCADE,
        PRIMARY KEY (window_id, item_id)
      )
    `);

    // Scheduled work calendars. A maintenance window belongs to a
    // project (its project feed) and is assigned to the techs doing the
    // work (their personal feeds).
    await client.query(`
      ALTER TABLE maintenance_windows
        ADD COLUMN IF NOT EXISTS project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS maintenance_window_assignees (
        window_id INTEGER NOT NULL REFERENCES maintenance_windows(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (window_id, user_id)
      )
    `);
    // One subscribable .ics token per user. Calendar apps can't log in,
    // so the token in the URL is the credential: looked up by hash,
    // kept encrypted so the user can copy their links again, revoked by
    // regenerating.
    await client.query(`
      CREATE TABLE IF NOT EXISTS calendar_feeds (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        token_enc BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_used_at TIMESTAMPTZ
      )
    `);

    // Seed a default "create ticket for anything" rule per existing
    // integration so existing deployments keep producing tickets out of
    // the box. Admins edit the rule to add filters as they go.
    await client.query(`
      INSERT INTO alert_rules (integration_id, name, priority, action, match_conditions)
      SELECT s.id, 'Default: create ticket for any alert', 1000, 'create_ticket', '{}'::jsonb
        FROM external_alert_source s
       WHERE NOT EXISTS (SELECT 1 FROM alert_rules r WHERE r.integration_id = s.id)
    `);

    // Backfill: every currently-open ticket linked to an alert source
    // gets a synthetic firing alerts row so day-1 Alerts page is
    // consistent. Skip rows we already have (re-runs are no-ops).
    await client.query(`
      INSERT INTO alerts (source_id, external_event_id, external_ref, state, ticket_id, first_seen_at, last_seen_at, promoted_at)
      SELECT t.external_alert_source_id, split_part(t.external_ref, ':', 2), t.external_ref,
             CASE WHEN t.internal_status = 'Closed' THEN 'recovered' ELSE 'firing' END,
             t.id, t.created_at, t.updated_at, t.created_at
        FROM tickets t
       WHERE t.external_ref IS NOT NULL
         AND t.external_alert_source_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM alerts a
            WHERE a.source_id = t.external_alert_source_id
              AND a.external_event_id = split_part(t.external_ref, ':', 2))
    `);

    // Internal-only notes on a ticket, visible to handler roles only
    // (Admin/Manager/Tech). Distinct from comments — never sent outbound,
    // never visible to Submitters or Vendors. Body is encrypted under the
    // same FIELD_MAP entry as comments.body so the standard-mode cutover
    // covers it automatically.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_notes (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        body TEXT,
        body_enc BYTEA,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_notes_ticket ON ticket_notes(ticket_id, created_at)`);
    // v0.8.0 — author / handler can edit a note in place. No distribution
    // gating: notes never fan out outbound and are only seen by handlers,
    // so the "(edited)" badge always reflects something useful.
    await client.query(`ALTER TABLE ticket_notes ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ`);

    // Label printer config — single row, admin-edited. Used by the
    // asset/consumable label print flow over raw TCP :9100 to a Zebra
    // (or compatible) ZPL printer. media_*_dots match the calibrated
    // label size in dots at the configured DPI; top_offset_dots nudges
    // every render down so the printhead's natural high-bias is
    // corrected without rewriting every template.
    await client.query(`
      CREATE TABLE IF NOT EXISTS label_printer_config (
        id INTEGER PRIMARY KEY DEFAULT 1,
        enabled BOOLEAN NOT NULL DEFAULT FALSE,
        host TEXT,
        port INTEGER NOT NULL DEFAULT 9100,
        dpi INTEGER NOT NULL DEFAULT 203,
        media_w_dots INTEGER NOT NULL DEFAULT 406,
        media_h_dots INTEGER NOT NULL DEFAULT 152,
        top_offset_dots INTEGER NOT NULL DEFAULT 15,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (id = 1)
      )
    `);
    await client.query(`INSERT INTO label_printer_config (id) VALUES (1) ON CONFLICT DO NOTHING`);
    await client.query(`ALTER TABLE label_printer_config ADD COLUMN IF NOT EXISTS property_line TEXT`);

    // Asset checkouts — lightweight custody log. One row per
    // checkout/checkin pair. Holder is users.id; admin/tech who recorded
    // the action is captured separately in out_by / in_by so we can
    // tell "I handed the laptop to Jane" apart from "Jane took it from
    // the closet". Partial unique index keeps only one active row per
    // asset — re-checking out an already-out asset 4xx's at the route
    // layer.
    await client.query(`
      CREATE TABLE IF NOT EXISTS asset_checkouts (
        id SERIAL PRIMARY KEY,
        asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        out_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        out_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        out_note TEXT,
        in_at TIMESTAMPTZ,
        in_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        in_note TEXT
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_asset_checkouts_asset ON asset_checkouts(asset_id, out_at DESC)`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_checkouts_active ON asset_checkouts(asset_id) WHERE in_at IS NULL`);

    // Consumables — inventory of supplies (toner, drums, batteries, etc.)
    // separate from durable assets so the navbar surfaces are distinct
    // and the stock-movement model doesn't pollute the assets table.
    // Stock is materialised on the row (current_stock) for fast list
    // queries; consumable_movements is the ledger of every adjustment
    // so the trail is reconstructable. Movements always run in the same
    // transaction as the row UPDATE — no drift.
    await client.query(`
      CREATE TABLE IF NOT EXISTS consumables (
        id SERIAL PRIMARY KEY,
        part_no TEXT NOT NULL,
        title TEXT,
        category TEXT,
        vendor_company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
        current_stock INTEGER NOT NULL DEFAULT 0,
        low_stock_threshold INTEGER NOT NULL DEFAULT 0,
        notes TEXT,
        is_archived BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(part_no)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_consumables_category ON consumables(category) WHERE category IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_consumables_vendor ON consumables(vendor_company_id) WHERE vendor_company_id IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_consumables_active ON consumables(is_archived) WHERE is_archived = FALSE`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS consumable_movements (
        id SERIAL PRIMARY KEY,
        consumable_id INTEGER NOT NULL REFERENCES consumables(id) ON DELETE CASCADE,
        delta INTEGER NOT NULL,
        reason TEXT,
        ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
        by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        note TEXT
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_consumable_movements_consumable ON consumable_movements(consumable_id, at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_consumable_movements_ticket ON consumable_movements(ticket_id) WHERE ticket_id IS NOT NULL`);

    // custom_field_values.consumable_id parallels asset_id/ticket_id so
    // consumable custom-field values store the same way (one of the *_id set
    // per row). Defined here, after the consumables table exists, so the FK
    // target is present. Value read/write UI on the consumable page is future.
    await client.query(`ALTER TABLE custom_field_values ADD COLUMN IF NOT EXISTS consumable_id INTEGER REFERENCES consumables(id) ON DELETE CASCADE`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_cfv_consumable ON custom_field_values(def_id, consumable_id) WHERE consumable_id IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_cfv_consumable ON custom_field_values(consumable_id) WHERE consumable_id IS NOT NULL`);

    // Restock + sourcing fields:
    //   purchase_url     — self-serve order URL surfaced in OOS / low-stock
    //                      alerts and the canned vendor RFQ template.
    //   vendor_part_no   — vendor-branded part number (their SKU, often
    //                      different from our internal part_no). Embedded
    //                      in the canned RFQ so the vendor can fulfil
    //                      without translation.
    //   is_metered       — printer-leased / contract-supplied consumable
    //                      that we can't buy on the open market. Toggles
    //                      the UI between "self-serve" (purchase URL +
    //                      RFQ template) and "metered" (no URL; restock
    //                      template pages local/regional support).
    await client.query(`ALTER TABLE consumables ADD COLUMN IF NOT EXISTS purchase_url TEXT`);
    await client.query(`ALTER TABLE consumables ADD COLUMN IF NOT EXISTS vendor_part_no TEXT`);
    await client.query(`ALTER TABLE consumables ADD COLUMN IF NOT EXISTS is_metered BOOLEAN NOT NULL DEFAULT FALSE`);
    // reorder_qty — how many units we order at a time. Surfaced in the
    // canned RFQ template as {consumable.reorder_qty} so admins can fire
    // the vendor email without retyping the quantity on every restock.
    await client.query(`ALTER TABLE consumables ADD COLUMN IF NOT EXISTS reorder_qty INTEGER NOT NULL DEFAULT 0`);
    // location — free-text bin/shelf/room where this stock lives. Printed
    // on the standalone consumable shelf label (renderConsumableShelfLabel).
    await client.query(`ALTER TABLE consumables ADD COLUMN IF NOT EXISTS location TEXT`);

    // Seed two global canned responses for consumable restock workflows.
    // Idempotent: inserts only when no global response already carries
    // the same category tag. Admins can edit the body freely after seed.
    // Placeholders use the existing canned-render syntax expected by
    // services/cannedRender.js — {ticket.ref}, {ticket.url}, etc., plus
    // consumable-specific tokens resolved at send time.
    await client.query(`
      INSERT INTO canned_responses (scope, title, body, category)
      SELECT 'global',
             'Consumable restock — self-serve RFQ',
             $$Hi {vendor.name},

We need to restock the following consumable:

- **Part:** {consumable.part_no} ({consumable.title})
- **Vendor P/N:** {consumable.vendor_part_no}
- **Qty:** {consumable.reorder_qty}
- **Direct order link:** {consumable.purchase_url}

Triggering ticket: {ticket.ref} — {ticket.url}

Please confirm availability and ETA when you can.

Thanks,
{user.display_name}$$,
             'consumable_restock'
       WHERE NOT EXISTS (
         SELECT 1 FROM canned_responses
          WHERE scope = 'global'
            AND category = 'consumable_restock'
            AND title = 'Consumable restock — self-serve RFQ'
       )
    `);
    await client.query(`
      INSERT INTO canned_responses (scope, title, body, category)
      SELECT 'global',
             'Consumable restock — metered / leased printer',
             $$Hi {vendor.name},

We're out of the following metered consumable and need it dispatched as soon as possible:

- **Printer-branded P/N:** {consumable.vendor_part_no}
- **Internal part:** {consumable.part_no} ({consumable.title})
- **Affected device:** {ticket.host}
- **Urgency:** end-user is blocked

Triggering ticket: {ticket.ref} — {ticket.url}

Please ship a replacement under the existing service agreement.

Thanks,
{user.display_name}$$,
             'consumable_restock'
       WHERE NOT EXISTS (
         SELECT 1 FROM canned_responses
          WHERE scope = 'global'
            AND category = 'consumable_restock'
            AND title = 'Consumable restock — metered / leased printer'
       )
    `);

    // ── Scheduled (recurring) tickets ─────────────────────────────────
    // Cron-driven template that materialises a real ticket every time
    // its next_fire_at lands. Tracks one schedule -> many fired tickets
    // via ticket_schedule_runs for an audit trail. Schema:
    //   recurrence_kind  'preset' | 'cron'
    //   cron_expr        always populated (presets compile to cron)
    //   preset_kind      labels the preset family for the UI when
    //                    recurrence_kind='preset' (daily/weekly/etc).
    //                    NULL for raw cron.
    //   preset_config    jsonb shape varies per preset_kind. Stored so
    //                    the UI can round-trip without re-deriving from
    //                    the cron expression (which loses preset intent
    //                    after "every 2nd Wednesday" round-trips).
    //   timezone         IANA tz the cron is evaluated in. Defaults to
    //                    the cluster's TZ. Lets a single tenant span
    //                    timezones without each schedule drifting on DST.
    //   end_kind         'never' | 'count' | 'date'
    //   end_count        positive int when end_kind='count'
    //   end_date         timestamptz when end_kind='date'
    //   fires_count      monotonically increasing; compared to end_count
    //   next_fire_at     scheduler poll uses <= NOW() to fire; advanced
    //                    after each successful materialisation. NULL =
    //                    paused / exhausted; scheduler ignores.
    //   contact_ids      pre-pinned external contacts; copied to the
    //                    fired ticket via ticket_contacts.
    //   title_enc /
    //   description_enc  matched to the existing fields encryption shape
    //                    so PII-bearing templates respect standard mode.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_schedules (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT,
        title_enc BYTEA,
        description TEXT,
        description_enc BYTEA,
        impact INTEGER NOT NULL DEFAULT 2,
        urgency INTEGER NOT NULL DEFAULT 2,
        assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
        contact_ids INTEGER[] NOT NULL DEFAULT '{}'::int[],
        recurrence_kind TEXT NOT NULL CHECK (recurrence_kind IN ('preset','cron')),
        cron_expr TEXT NOT NULL,
        preset_kind TEXT,
        preset_config JSONB,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        end_kind TEXT NOT NULL DEFAULT 'never' CHECK (end_kind IN ('never','count','date')),
        end_count INTEGER,
        end_date TIMESTAMPTZ,
        fires_count INTEGER NOT NULL DEFAULT 0,
        last_fired_at TIMESTAMPTZ,
        next_fire_at TIMESTAMPTZ,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_schedules_next_fire
      ON ticket_schedules(next_fire_at) WHERE enabled = TRUE AND next_fire_at IS NOT NULL`);
    // Pre-pinned followers (typically project members). Optional. Each
    // fired ticket gets the listed users inserted into ticket_followers
    // so they receive the standard fanout without re-adding them
    // manually per occurrence.
    await client.query(`ALTER TABLE ticket_schedules ADD COLUMN IF NOT EXISTS follower_ids INTEGER[] NOT NULL DEFAULT '{}'::int[]`);
    // Requestor / submitted_by override. NULL = fall back to created_by
    // (the admin who authored the schedule), preserving prior behavior.
    // When set, every fired ticket is attributed to this user as the
    // submitter so SLA + assignment + label resolution treat it as if
    // they filed it themselves.
    await client.query(`ALTER TABLE ticket_schedules ADD COLUMN IF NOT EXISTS requestor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL`);

    // Optional runbook to attach (auto-start a ticket_runbook_runs row)
    // on every fire. Audit trail: per-fire row in ticket_runbook_runs
    // proves the runbook was attached even if no one toggled steps.
    // ON DELETE SET NULL so deleting the source runbook just detaches
    // future fires without killing the schedule.
    await client.query(`ALTER TABLE ticket_schedules ADD COLUMN IF NOT EXISTS runbook_article_id INTEGER REFERENCES kb_articles(id) ON DELETE SET NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_schedules_project
      ON ticket_schedules(project_id)`);

    // Per-fire ledger. ticket_id may be NULL when materialisation
    // failed (project archived, encryption issue, etc.); error_message
    // carries the reason for the admin UI's "Last 10 runs" pane.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_schedule_runs (
        id SERIAL PRIMARY KEY,
        schedule_id INTEGER NOT NULL REFERENCES ticket_schedules(id) ON DELETE CASCADE,
        fired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK (status IN ('ok','error')),
        error_message TEXT
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_schedule_runs_schedule
      ON ticket_schedule_runs(schedule_id, fired_at DESC)`);

    // Ticket source, creator and due date.
    //  - source: where the ticket came from (services/ticketSources.js).
    //    Backfilled once from what older rows already record.
    //  - created_by: who actually created it (submitted_by is who it's
    //    filed for, which Admins/Managers may set to someone else). NULL
    //    for system-created tickets (email, alerts, schedules).
    //  - due_at: an optional hand-set due date. With the SLA setting
    //    drop_resolve_when_due_date on, it replaces the resolve SLA.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS due_at TIMESTAMPTZ`);
    const hadSource = await client.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'tickets' AND column_name = 'source'`
    );
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'web'
      CHECK (source IN ('web','email','email_forwarded','phone','sms','teams','scheduled','api','alert'))`);
    if (!hadSource.rows.length) {
      await client.query(`UPDATE tickets SET source = 'alert'
        WHERE external_alert_source_id IS NOT NULL OR external_source IS NOT NULL`);
      await client.query(`UPDATE tickets SET source = 'email'
        WHERE source = 'web' AND source_inbound_email_id IS NOT NULL`);
      await client.query(`UPDATE tickets t SET source = 'scheduled'
        WHERE t.source = 'web' AND EXISTS (SELECT 1 FROM ticket_schedule_runs r WHERE r.ticket_id = t.id)`);
    }
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_source ON tickets(source)`);
    // 'import' (Admin → Import → Tickets) joined the list later: widen the
    // CHECK once, on databases created before it.
    await client.query(`
      DO $$
      DECLARE c TEXT;
      BEGIN
        SELECT con.conname INTO c
          FROM pg_constraint con
         WHERE con.conrelid = 'tickets'::regclass AND con.contype = 'c'
           AND pg_get_constraintdef(con.oid) LIKE '%''alert''%'
           AND pg_get_constraintdef(con.oid) LIKE '%source%'
           AND pg_get_constraintdef(con.oid) NOT LIKE '%''import''%';
        IF c IS NOT NULL THEN
          EXECUTE format('ALTER TABLE tickets DROP CONSTRAINT %I', c);
          ALTER TABLE tickets ADD CONSTRAINT tickets_source_check
            CHECK (source IN ('web','email','email_forwarded','phone','sms','teams','scheduled','api','alert','import'));
        END IF;
      END $$;
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_due_at ON tickets(due_at) WHERE due_at IS NOT NULL`);

    // Org-wide SLA rules (single row).
    //  - drop_resolve_when_due_date: a ticket with a due date has no
    //    resolve SLA; the due date is the target instead.
    //  - drop_response_self_assigned: when an agent creates a ticket and
    //    assigns it to themselves, there's no response SLA (they already
    //    responded, e.g. on the phone). self_assigned_sources limits it to
    //    those sources; empty = any source.
    await client.query(`
      CREATE TABLE IF NOT EXISTS sla_settings (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        drop_resolve_when_due_date BOOLEAN NOT NULL DEFAULT FALSE,
        drop_response_self_assigned BOOLEAN NOT NULL DEFAULT FALSE,
        self_assigned_sources TEXT[] NOT NULL DEFAULT '{}',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`INSERT INTO sla_settings (id) VALUES (1) ON CONFLICT DO NOTHING`);
    await client.query(`INSERT INTO system_jobs (name) VALUES ('ticket_schedule_tick') ON CONFLICT DO NOTHING`);

    // ── Personal tasks ────────────────────────────────────────────────
    // Lightweight todo list with optional recurrence. Each row is
    // owned by one user — no ticket fanout, no SLA, no notifications
    // yet. Used for personal nudges ("re-check this thing on Friday")
    // and admin-only recurring chores ("monthly cert review").
    //
    // recurrence_kind:
    //   'once'   — single-shot. next_due_at is the only relevant time.
    //              status flips to 'completed' when done.
    //   'preset' — preset_kind + preset_config drive a cron expression
    //              (same shape as ticket_schedules).
    //   'cron'   — raw cron expression.
    //
    // status: 'pending' | 'completed' | 'cancelled'. Recurring tasks
    // stay 'pending' between completions; per-occurrence completions
    // live in task_completions for an audit trail.
    //
    // body holds markdown so admins can drop checklists / links into
    // the note. Encrypted via FIELD_MAP (mirrors tickets).
    await client.query(`
      CREATE TABLE IF NOT EXISTS tasks (
        id SERIAL PRIMARY KEY,
        owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
        title TEXT,
        title_enc BYTEA,
        body TEXT,
        body_enc BYTEA,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','completed','cancelled')),
        recurrence_kind TEXT NOT NULL DEFAULT 'once'
          CHECK (recurrence_kind IN ('once','preset','cron')),
        cron_expr TEXT,
        preset_kind TEXT,
        preset_config JSONB,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        end_kind TEXT NOT NULL DEFAULT 'never'
          CHECK (end_kind IN ('never','count','date')),
        end_count INTEGER,
        end_date TIMESTAMPTZ,
        fires_count INTEGER NOT NULL DEFAULT 0,
        next_due_at TIMESTAMPTZ,
        last_completed_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        cancelled_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tasks_owner_due
      ON tasks(owner_user_id, next_due_at) WHERE status = 'pending'`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tasks_project
      ON tasks(project_id) WHERE project_id IS NOT NULL`);

    // Per-completion ledger. Recurring tasks complete many times; the
    // detail page shows the run history. One-shot tasks usually have
    // exactly one row here (the completion event).
    await client.query(`
      CREATE TABLE IF NOT EXISTS task_completions (
        id SERIAL PRIMARY KEY,
        task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        note TEXT
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_task_completions_task
      ON task_completions(task_id, completed_at DESC)`);
    // Optional ticket linkage — set when the task is created from a
    // ticket's "follow up" affordance so the row carries the context
    // (and the detail page can deep-link back). ON DELETE SET NULL
    // keeps the personal task alive when the source ticket is hard
    // deleted; admins almost always want the reminder preserved.
    await client.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tasks_ticket ON tasks(ticket_id) WHERE ticket_id IS NOT NULL`);

    // Inbound reply routing tunables. reply_stale_days caps how old a
    // referenced ticket can be before an inbound [PREFIX-N] reply is
    // refused and falls through to the auto-create path (otherwise a
    // year-old closed ticket can be resurrected by a stray reply).
    // suppress_ooo_replies toggles passive handling of "Automatic Reply"
    // / out-of-office bouncebacks: comment lands muted, no status change,
    // no follower fanout. Both defaults match prior conservative behavior
    // for a fresh install.
    await client.query(`ALTER TABLE auto_resolve_settings ADD COLUMN IF NOT EXISTS reply_stale_days INTEGER NOT NULL DEFAULT 30`);
    await client.query(`ALTER TABLE auto_resolve_settings ADD COLUMN IF NOT EXISTS suppress_ooo_replies BOOLEAN NOT NULL DEFAULT TRUE`);
    // External-escalation auto-advance: the first time a vendor ref is
    // written onto a ticket still in the initial external status, move
    // external forward (Unacknowledged → Acknowledged by default) and let
    // 'mirror' status mappings carry the internal status along.
    await client.query(`ALTER TABLE auto_resolve_settings ADD COLUMN IF NOT EXISTS external_ref_auto_advance BOOLEAN NOT NULL DEFAULT TRUE`);

    // ── Trove KB (external knowledge base) ──────────────────────────────────
    // Trove KB (trove-kb.gomotx.com) is the company documentation platform.
    // Resolvd reads articles from it with ONE API key and enforces who
    // sees what on its own side: handlers (Admin/Manager/Tech or project
    // handlers) see internal + public collections, everyone else public
    // only. Collection ids are Trove KB UUIDs; names are a display snapshot
    // refreshed on every successful "test connection". Key is encrypted
    // under RESOLVD_MASTER_KEY like ai_settings.org_api_key_enc.
    // Renamed from "Bothy" (the product's old name) on 2026-10-07. Rename in
    // place so a deployment that still has the old tables keeps its rows;
    // a fresh install never sees the old names. Idempotent.
    await client.query(`
      DO $$
      BEGIN
        IF to_regclass('public.bothy_settings') IS NOT NULL AND to_regclass('public.trove_kb_settings') IS NULL THEN
          ALTER TABLE bothy_settings RENAME TO trove_kb_settings;
        END IF;
        IF to_regclass('public.ticket_bothy_links') IS NOT NULL AND to_regclass('public.ticket_trove_kb_links') IS NULL THEN
          ALTER TABLE ticket_bothy_links RENAME TO ticket_trove_kb_links;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'ticket_runbook_runs' AND column_name = 'bothy_article_id') THEN
          ALTER TABLE ticket_runbook_runs RENAME COLUMN bothy_article_id TO trove_kb_article_id;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'ticket_runbook_runs' AND column_name = 'bothy_title') THEN
          ALTER TABLE ticket_runbook_runs RENAME COLUMN bothy_title TO trove_kb_title;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'projects' AND column_name = 'bothy_collection_id') THEN
          ALTER TABLE projects RENAME COLUMN bothy_collection_id TO trove_kb_collection_id;
        END IF;
        ALTER INDEX IF EXISTS idx_ticket_bothy_links_article RENAME TO idx_ticket_trove_kb_links_article;
        ALTER INDEX IF EXISTS idx_ticket_runbook_runs_bothy RENAME TO idx_ticket_runbook_runs_trove_kb;
      END $$
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS trove_kb_settings (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        enabled BOOLEAN NOT NULL DEFAULT FALSE,
        base_url TEXT,
        public_url TEXT,
        api_key_enc BYTEA,
        internal_collection_ids TEXT[] NOT NULL DEFAULT '{}'::text[],
        public_collection_ids TEXT[] NOT NULL DEFAULT '{}'::text[],
        collection_names JSONB NOT NULL DEFAULT '{}'::jsonb,
        suggestions_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        last_ok_at TIMESTAMPTZ,
        last_error TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`INSERT INTO trove_kb_settings (id) VALUES (1) ON CONFLICT DO NOTHING`);
    // Non-handlers only see articles Trove KB marks public (held-back articles stay hidden).
    await client.query(`ALTER TABLE trove_kb_settings ADD COLUMN IF NOT EXISTS public_strict BOOLEAN NOT NULL DEFAULT TRUE`);
    // The built-in per-project KB stays on until "Replace local knowledge base" runs.
    await client.query(`ALTER TABLE trove_kb_settings ADD COLUMN IF NOT EXISTS local_kb_enabled BOOLEAN NOT NULL DEFAULT TRUE`);
    // Signed webhooks from Trove KB (kb.article.upserted|archived) drop our
    // read cache. Secret encrypted like the key; never returned to a client.
    await client.query(`ALTER TABLE trove_kb_settings ADD COLUMN IF NOT EXISTS webhook_secret_enc BYTEA`);
    await client.query(`ALTER TABLE trove_kb_settings ADD COLUMN IF NOT EXISTS last_webhook_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE trove_kb_settings ADD COLUMN IF NOT EXISTS last_webhook_event TEXT`);
    await client.query(`ALTER TABLE trove_kb_settings ADD COLUMN IF NOT EXISTS snapshots_refreshed_at TIMESTAMPTZ`);
    // New collections Trove KB gains are picked up automatically: a public
    // one is mapped Public, anything else is left for an admin. known_* keeps
    // an admin's "Hidden" choice from being undone by the next sync.
    await client.query(`ALTER TABLE trove_kb_settings ADD COLUMN IF NOT EXISTS auto_map_public BOOLEAN NOT NULL DEFAULT TRUE`);
    await client.query(`ALTER TABLE trove_kb_settings ADD COLUMN IF NOT EXISTS known_collection_ids TEXT[] NOT NULL DEFAULT '{}'::text[]`);
    await client.query(`ALTER TABLE trove_kb_settings ADD COLUMN IF NOT EXISTS collections_synced_at TIMESTAMPTZ`);
    // Where "Promote to KB" writes: our own write-ups go to one private
    // collection, kept apart from the vendor / scraped collections that
    // projects are mapped to for reading. NULL = the project's collection.
    await client.query(`ALTER TABLE trove_kb_settings ADD COLUMN IF NOT EXISTS promote_collection_id TEXT`);

    // Noise filter for knowledge briefs: comments that must never be fed to
    // a brief, by regex, literal text, or author. Built-in rules are seeded
    // as rows so an admin can disable or edit them without a redeploy.
    await client.query(`
      CREATE TABLE IF NOT EXISTS trove_kb_noise_rules (
        id SERIAL PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('regex', 'literal', 'user')),
        pattern TEXT,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        note TEXT,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        builtin BOOLEAN NOT NULL DEFAULT FALSE,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK ((kind = 'user' AND user_id IS NOT NULL) OR (kind <> 'user' AND pattern IS NOT NULL AND length(pattern) > 0))
      )
    `);
    // Runbook runs can point at a Trove KB runbook (uuid) instead of a local
    // article. step_states is then keyed by Trove KB step id.
    await client.query(`ALTER TABLE ticket_runbook_runs ADD COLUMN IF NOT EXISTS trove_kb_article_id UUID`);
    await client.query(`ALTER TABLE ticket_runbook_runs ALTER COLUMN article_id DROP NOT NULL`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_runbook_runs_trove_kb ON ticket_runbook_runs(ticket_id, trove_kb_article_id) WHERE trove_kb_article_id IS NOT NULL`);
    await client.query(`ALTER TABLE ticket_runbook_runs ADD COLUMN IF NOT EXISTS trove_kb_title TEXT`);

    // Ticket -> Trove KB article junction. Separate from ticket_kb_links
    // (local articles, integer ids) so the local KB keeps working until
    // its content has moved. title/collection_name are snapshots so a
    // ticket still shows what it was linked to when Trove KB is unreachable.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_trove_kb_links (
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        article_id UUID NOT NULL,
        title TEXT NOT NULL,
        collection_id UUID,
        collection_name TEXT,
        kind TEXT NOT NULL DEFAULT 'manual'
             CHECK (kind IN ('manual', 'suggested_accepted', 'system')),
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (ticket_id, article_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_trove_kb_links_article ON ticket_trove_kb_links(article_id)`);
    // A project's home collection in Trove KB: suggestions search it first,
    // resolution drafts prefer it, and (later) promote-to-KB writes to it.
    await client.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS trove_kb_collection_id UUID`);

    // Knowledge briefs: the audited inputs behind an assisted response.
    // One row per "scope with knowledge" run on a ticket: what the user
    // reported (trusted), the tech's draft (trusted), corrections the
    // tech added (the tribal knowledge the user left out), the project
    // context in force, the Trove KB articles included/excluded, and what
    // was produced (extractive or AI). This is where a poorly scoped
    // prompt gets fixed and where that fix is reviewable afterwards.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_assist_briefs (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        inputs JSONB NOT NULL DEFAULT '{}'::jsonb,
        output JSONB,
        mode TEXT NOT NULL DEFAULT 'extractive' CHECK (mode IN ('extractive', 'ai')),
        ai_log_id INTEGER REFERENCES ai_rewrite_logs(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_assist_briefs_ticket ON ticket_assist_briefs(ticket_id, created_at DESC)`);

    // Technician time tracking. Org-wide policy lives in a singleton
    // settings row; per-user running/paused timers in ticket_timers;
    // logged work in time_entries.
    //
    // Visibility and billing are deliberately separate axes. A work note
    // is private (handler-only, stored as a ticket_notes row) unless the
    // admin lets it be public (a regular thread comment). `billable` is
    // its own flag, default FALSE, and is the ONLY thing a future
    // Xero / QuickBooks export should key off — never visibility. A
    // public note is not billable work and vice versa.
    await client.query(`
      CREATE TABLE IF NOT EXISTS time_tracking_settings (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        auto_start_on_take BOOLEAN NOT NULL DEFAULT TRUE,
        auto_start_on_open BOOLEAN NOT NULL DEFAULT FALSE,
        discard_untouched TEXT NOT NULL DEFAULT 'auto_started'
          CHECK (discard_untouched IN ('off', 'auto_started', 'all')),
        warn_after_minutes INTEGER NOT NULL DEFAULT 30,
        default_visibility TEXT NOT NULL DEFAULT 'private'
          CHECK (default_visibility IN ('private', 'public')),
        visibility_choice TEXT NOT NULL DEFAULT 'admins'
          CHECK (visibility_choice IN ('admins', 'handlers')),
        min_note_chars INTEGER NOT NULL DEFAULT 10,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`INSERT INTO time_tracking_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
    // Billable-hours rules (Admin → Time tracking → Billable hours). Applied
    // on read to entries flagged billable; logged minutes never change.
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS billable_by_default BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS billing_round_increment INTEGER NOT NULL DEFAULT 1`);
    // Org default unit for a ticket's "time needed" (projects can override).
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS estimate_default_unit TEXT NOT NULL DEFAULT 'days'`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS billing_round_mode TEXT NOT NULL DEFAULT 'up'`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS billing_session_minimum INTEGER NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS billing_ticket_minimum INTEGER NOT NULL DEFAULT 0`);
    // Integrity: overlapping sessions (allow / warn → confirm / block) and
    // the timesheet lock (techs can't edit entries older than N days).
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS overlap_policy TEXT NOT NULL DEFAULT 'warn'`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS edit_lock_days INTEGER NOT NULL DEFAULT 0`);
    // Billing rule changes: 'uninvoiced' re-prices everything not yet
    // invoiced (default); 'at_log' keeps each entry at the rules stored
    // with it when it was logged (time_entries.billing_rules).
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS billing_reprice TEXT NOT NULL DEFAULT 'uninvoiced'`);

    // Admin-managed work types (Remote, Onsite, Travel, Internal…). The
    // type's `billable` seeds a new entry's billable flag, so internal /
    // admin time never lands billable by accident.
    await client.query(`
      CREATE TABLE IF NOT EXISTS time_work_types (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        billable BOOLEAN NOT NULL DEFAULT FALSE,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // One row per (user, ticket). running_since NULL = paused. Elapsed =
    // accumulated_seconds + (NOW() - running_since). status_at_start lets
    // the discard-untouched rule tell whether the tech moved the ticket.
    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_timers (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        running_since TIMESTAMPTZ,
        accumulated_seconds INTEGER NOT NULL DEFAULT 0,
        auto_started BOOLEAN NOT NULL DEFAULT FALSE,
        start_trigger TEXT NOT NULL DEFAULT 'manual',
        status_at_start TEXT,
        warned_at TIMESTAMPTZ,
        UNIQUE (user_id, ticket_id)
      )
    `);
    // Why a paused timer stopped: NULL = the tech paused it, 'switched' =
    // they started another timer, 'status:<name>' = the ticket moved into
    // a hold / resolved / terminal status. Cleared on resume.
    await client.query(`ALTER TABLE ticket_timers ADD COLUMN IF NOT EXISTS pause_reason TEXT`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_timers_running ON ticket_timers(running_since) WHERE running_since IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_timers_ticket ON ticket_timers(ticket_id)`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS time_entries (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        started_at TIMESTAMPTZ,
        ended_at TIMESTAMPTZ,
        duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
        note TEXT,
        note_enc BYTEA,
        visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public')),
        billable BOOLEAN NOT NULL DEFAULT FALSE,
        source TEXT NOT NULL DEFAULT 'timer' CHECK (source IN ('timer', 'manual')),
        ticket_note_id INTEGER REFERENCES ticket_notes(id) ON DELETE SET NULL,
        comment_id INTEGER REFERENCES comments(id) ON DELETE SET NULL,
        -- Reserved for a future accounting export: stamped when the entry
        -- lands on an invoice so it is never exported twice.
        invoiced_at TIMESTAMPTZ,
        invoice_ref TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        edited_at TIMESTAMPTZ
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_time_entries_ticket ON time_entries(ticket_id, created_at)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_time_entries_user ON time_entries(user_id, created_at)`);
    await client.query(`ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS work_type_id INTEGER REFERENCES time_work_types(id) ON DELETE SET NULL`);
    // Billing rules in force when the entry was logged; used when
    // billing_reprice = 'at_log'. NULL on entries logged before this column.
    await client.query(`ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS billing_rules JSONB`);

    // --- MSP billing (only surfaced when customer companies / MSP mode
    // is on). Rate cards price billable minutes; contracts tie a customer
    // to a bill type + rate card; bill types carry the external code an
    // accounting integration passes through. No products / line items.
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS billing_ticket_minimum_scope TEXT NOT NULL DEFAULT 'ticket'`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS billing_require_approval BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS billing_currency TEXT NOT NULL DEFAULT 'USD'`);
    // Prepaid block alerts: warn at this % used (0 = only when used up).
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS billing_block_alert_percent INTEGER NOT NULL DEFAULT 80`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS rate_cards (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        hourly_rate NUMERIC(10,2) NOT NULL DEFAULT 0,
        after_hours_multiplier NUMERIC(4,2) NOT NULL DEFAULT 1,
        weekend_multiplier NUMERIC(4,2) NOT NULL DEFAULT 1,
        is_default BOOLEAN NOT NULL DEFAULT FALSE,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_rate_cards_one_default ON rate_cards(is_default) WHERE is_default`);
    // Overrides on a card: by work type, by tech, or both. Most specific wins.
    await client.query(`
      CREATE TABLE IF NOT EXISTS rate_card_rates (
        id SERIAL PRIMARY KEY,
        rate_card_id INTEGER NOT NULL REFERENCES rate_cards(id) ON DELETE CASCADE,
        work_type_id INTEGER REFERENCES time_work_types(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        hourly_rate NUMERIC(10,2) NOT NULL,
        CHECK (work_type_id IS NOT NULL OR user_id IS NOT NULL)
      )
    `);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_rate_card_rates_key
      ON rate_card_rates(rate_card_id, work_type_id, user_id) NULLS NOT DISTINCT`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS billing_types (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        behavior TEXT NOT NULL CHECK (behavior IN ('hourly', 'prepaid_block', 'covered', 'non_billable')),
        external_code TEXT,
        description TEXT,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS contracts (
        id SERIAL PRIMARY KEY,
        company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        billing_type_id INTEGER NOT NULL REFERENCES billing_types(id),
        rate_card_id INTEGER REFERENCES rate_cards(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        starts_on DATE NOT NULL DEFAULT CURRENT_DATE,
        ends_on DATE,
        block_hours NUMERIC(8,2),
        block_period TEXT NOT NULL DEFAULT 'term' CHECK (block_period IN ('term', 'monthly')),
        external_ref TEXT,
        notes TEXT,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_contracts_company ON contracts(company_id)`);
    // A contract's own fee, separate from time: a flat project fee billed
    // once (on the start date) or a recurring fee billed every month (on
    // the start date's day). Exported as its own line; time on a covered
    // contract still bills $0 alongside it.
    await client.query(`ALTER TABLE contracts ADD COLUMN IF NOT EXISTS fee_amount NUMERIC(10,2)`);
    await client.query(`ALTER TABLE contracts ADD COLUMN IF NOT EXISTS fee_schedule TEXT NOT NULL DEFAULT 'none'`);
    await client.query(`DO $$ BEGIN
      ALTER TABLE contracts ADD CONSTRAINT contracts_fee_schedule_check CHECK (fee_schedule IN ('none', 'one_time', 'monthly'));
    EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    // Which tickets a contract prices (services/billingRules TICKET_TIME):
    // 'default' (any ticket that doesn't pick another), 'pick' (only
    // tickets pointed at it) or 'none' (products / fees only).
    await client.query(`ALTER TABLE contracts ADD COLUMN IF NOT EXISTS ticket_time TEXT NOT NULL DEFAULT 'default'`);
    await client.query(`DO $$ BEGIN
      ALTER TABLE contracts ADD CONSTRAINT contracts_ticket_time_check CHECK (ticket_time IN ('default', 'pick', 'none'));
    EXCEPTION WHEN duplicate_object THEN NULL; END $$`);
    // A ticket's own contract choice: a contract of its customer, or
    // billing_no_contract for plain hourly at the default rate card.
    // Neither set = the customer's default contract.
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS billing_contract_id INTEGER REFERENCES contracts(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS billing_no_contract BOOLEAN NOT NULL DEFAULT FALSE`);
    // One row per alert sent, so each contract warns once per block period
    // per level ('threshold', 'exhausted').
    await client.query(`
      CREATE TABLE IF NOT EXISTS contract_block_alerts (
        contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
        period TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('threshold', 'exhausted')),
        used_minutes INTEGER NOT NULL,
        sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (contract_id, period, level)
      )
    `);

    // Contract fees already put on an invoice (one row per contract and
    // fee period: 'once' or the month), so an export never bills one twice.
    await client.query(`
      CREATE TABLE IF NOT EXISTS contract_fee_invoices (
        contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
        period TEXT NOT NULL,
        invoice_ref TEXT,
        invoiced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (contract_id, period)
      )
    `);
    // Xero invoice export defaults (Admin → Time tracking → Xero invoices).
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS xero_account_code TEXT NOT NULL DEFAULT '200'`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS xero_tax_type TEXT NOT NULL DEFAULT ''`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS xero_date_format TEXT NOT NULL DEFAULT 'MM/DD/YYYY'`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS xero_due_days INTEGER NOT NULL DEFAULT 30`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS xero_invoice_prefix TEXT NOT NULL DEFAULT 'INV-'`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS xero_next_invoice_number INTEGER NOT NULL DEFAULT 1001`);
    await client.query(`ALTER TABLE time_tracking_settings ADD COLUMN IF NOT EXISTS xero_code_as TEXT NOT NULL DEFAULT 'item'`);

    // Direct Xero connection (Admin → Time tracking → Xero). One org per
    // install. The app's client secret and the OAuth tokens are encrypted
    // through services/fields (FIELD_MAP.xero_connection).
    await client.query(`
      CREATE TABLE IF NOT EXISTS xero_connection (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        client_id TEXT,
        client_secret TEXT,
        client_secret_enc BYTEA,
        scope_mode TEXT NOT NULL DEFAULT 'granular' CHECK (scope_mode IN ('granular', 'broad')),
        push_status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (push_status IN ('DRAFT', 'AUTHORISED')),
        access_token TEXT,
        access_token_enc BYTEA,
        refresh_token TEXT,
        refresh_token_enc BYTEA,
        expires_at TIMESTAMPTZ,
        scope TEXT,
        tenant_id TEXT,
        tenant_name TEXT,
        connection_id TEXT,
        connected_at TIMESTAMPTZ,
        connected_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`INSERT INTO xero_connection (id) VALUES (1) ON CONFLICT DO NOTHING`);
    // The Xero contact a customer company maps to, learnt from the first
    // invoice pushed for it (so renaming either side doesn't duplicate it).
    await client.query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS xero_contact_id TEXT`);
    // Invoices created in Xero through the API.
    await client.query(`
      CREATE TABLE IF NOT EXISTS xero_invoice_log (
        id SERIAL PRIMARY KEY,
        xero_invoice_id TEXT NOT NULL,
        invoice_number TEXT,
        company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
        contact_name TEXT,
        total_cents INTEGER NOT NULL,
        status TEXT,
        entries INTEGER NOT NULL DEFAULT 0,
        fees INTEGER NOT NULL DEFAULT 0,
        pushed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        pushed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Products / services resold on contracts (RMM, MDR, email security…):
    // what they cost the MSP and what they sell for. A customer can have
    // its own price for a product, which beats the list price on every
    // contract of theirs. Contract lines put a quantity of a product on a
    // contract; monthly lines bill on the contract's monthly day, one-time
    // lines once on the line's start date.
    await client.query(`
      CREATE TABLE IF NOT EXISTS products (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        code TEXT,
        description TEXT,
        unit_label TEXT NOT NULL DEFAULT 'each',
        billing TEXT NOT NULL DEFAULT 'monthly' CHECK (billing IN ('monthly', 'one_time')),
        unit_cost NUMERIC(10,2) NOT NULL DEFAULT 0,
        unit_price NUMERIC(10,2) NOT NULL DEFAULT 0,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS customer_product_prices (
        company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        unit_price NUMERIC(10,2) NOT NULL,
        note TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (company_id, product_id)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS contract_products (
        id SERIAL PRIMARY KEY,
        contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL REFERENCES products(id),
        quantity NUMERIC(10,2) NOT NULL DEFAULT 1 CHECK (quantity > 0),
        starts_on DATE NOT NULL DEFAULT CURRENT_DATE,
        ends_on DATE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_contract_products_contract ON contract_products(contract_id)`);
    // Product charges already invoiced (per line and period: 'once' or the
    // month), with the quantity and price billed, so nothing bills twice.
    await client.query(`
      CREATE TABLE IF NOT EXISTS contract_product_invoices (
        contract_product_id INTEGER NOT NULL REFERENCES contract_products(id) ON DELETE CASCADE,
        period TEXT NOT NULL,
        quantity NUMERIC(10,2) NOT NULL,
        unit_price NUMERIC(10,2) NOT NULL,
        invoice_ref TEXT,
        invoiced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (contract_product_id, period)
      )
    `);

    // Which customer a ticket bills to. NULL → the customer its project is
    // linked to (when exactly one is).
    await client.query(`ALTER TABLE tickets ADD COLUMN IF NOT EXISTS billing_company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL`);

    // Approval of billable time before it's exported / invoiced.
    await client.query(`ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL`);
    // Overlap checks scan a tech's entries by time range.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_time_entries_user_span ON time_entries(user_id, started_at, ended_at)`);

    // ── Automatic updates (Admin → System health) ───────────────────────
    // The admin's update policy, read by the host updater
    // (deploy/resolvd-update.sh) over /api/system-updates/policy. The app
    // never runs Docker itself; it only stores the choice and the reports
    // the host sends back. Defaults to manual: nothing updates until an
    // admin opts in.
    await client.query(`
      CREATE TABLE IF NOT EXISTS update_settings (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        channel TEXT NOT NULL DEFAULT 'manual'
          CHECK (channel IN ('production', 'development', 'manual')),
        update_hour INTEGER NOT NULL DEFAULT 3 CHECK (update_hour BETWEEN 0 AND 23),
        update_requested_at TIMESTAMPTZ,
        host_last_seen_at TIMESTAMPTZ,
        last_report JSONB,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`INSERT INTO update_settings (id) VALUES (1) ON CONFLICT DO NOTHING`);
    // Updates, rollbacks and failures the host reported (routine "checked,
    // nothing new" reports only refresh update_settings.last_report).
    await client.query(`
      CREATE TABLE IF NOT EXISTS update_events (
        id BIGSERIAL PRIMARY KEY,
        at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        status TEXT NOT NULL,
        channel TEXT,
        from_version TEXT,
        to_version TEXT,
        message TEXT
      )
    `);
    // Change files (backend/changes/*.md) from the build the host is about
    // to install, sent by the updater so admins can preview what's coming.
    await client.query(`ALTER TABLE update_settings ADD COLUMN IF NOT EXISTS pending_changes JSONB`);

    // ── What's new (services/whatsNew.js) ───────────────────────────────
    // A release is the set of change files a build brought in for the
    // first time; each entry is one change file. The user's pointer marks
    // the newest release whose pop-up they've closed.
    await client.query(`
      CREATE TABLE IF NOT EXISTS change_releases (
        id SERIAL PRIMARY KEY,
        version TEXT,
        commit TEXT,
        deployed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS change_entries (
        id TEXT PRIMARY KEY,
        release_id INTEGER NOT NULL REFERENCES change_releases(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('feature', 'improvement', 'fix')),
        audience TEXT NOT NULL CHECK (audience IN ('everyone', 'staff')),
        items JSONB NOT NULL
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS change_entries_release_idx ON change_entries (release_id)`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS whats_new_seen_release_id INTEGER`);

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Atomic per-project ticket counter — returns "PREFIX-NNNN"
async function nextInternalRef(client, projectId) {
  const result = await client.query(
    'UPDATE projects SET ticket_counter = ticket_counter + 1 WHERE id = $1 RETURNING ticket_counter, prefix',
    [projectId]
  );
  if (!result.rows[0]) throw new Error(`Project ${projectId} not found`);
  const { ticket_counter, prefix } = result.rows[0];
  return `${prefix}-${String(ticket_counter).padStart(4, '0')}`;
}

function computePriority(impact, urgency) {
  const raw = impact + urgency - 1;
  return Math.min(Math.max(raw, 1), 5);
}

module.exports = { initSchema, nextInternalRef, computePriority };
