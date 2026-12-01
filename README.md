# Resolvd

![License: FSL-1.1-ALv2](https://img.shields.io/badge/license-FSL--1.1--ALv2-2da44e)

Internal issue and project tracking — keep every ticket in reach until it's closed.

## Stack

- **Frontend**: React + Vite + Tailwind CSS, light/dark theming with system match
- **Backend**: Node.js + Express
- **Database**: PostgreSQL 16
- **Auth**: Microsoft Entra ID, Google OAuth (Workspace + consumer), and/or local username/password (configurable). MFA per role.
- **Email**: OAuth-connected Microsoft 365 / Gmail mailboxes (per-account), or legacy SMTP/Graph-app/service-account fallbacks.
- **Encryption**: AES-256-GCM envelope encryption at rest (off / standard / vault). HMAC blind index keeps title search working under encryption.
- **Proxy**: nginx (Docker) + host reverse proxy or Cloudflare Tunnel.

---

## Quick Start

```bash
cp .env.example .env
# Fill in required values — see Environment Variables below
mkdir -p data/uploads
docker compose up -d
docker compose logs -f
```

`docker compose up` pulls the published images (`ghcr.io/joshhearne/resolvd-backend` / `-frontend`) for `RESOLVD_IMAGE_TAG` (default `stable`, the latest release). To build from this checkout instead, see [Building from source](#building-from-source).

The stack binds to `127.0.0.1:8090`. A host proxy (nginx, Caddy) or `cloudflared` tunnel handles TLS and forwards there. For a full server setup, see [Running on a VPS](#running-on-a-vps).

---

## Running on a VPS

Any Linux VPS with **2 GB RAM or more** works (the frontend build needs the headroom). Commands assume Ubuntu/Debian.

**1. Install Docker and point DNS at the server.**

```bash
curl -fsSL https://get.docker.com | sh
```

Create an A (and AAAA, if the server has IPv6) record for your hostname, e.g. `issues.example.com`. Skip this if you'll use a Cloudflare Tunnel, which creates its own DNS record.

**2. Configure and start the stack.**

```bash
git clone https://github.com/joshhearne/resolvd.git
cd resolvd
cp .env.example .env
```

Set at least these in `.env` (full list under [Environment Variables](#environment-variables)):

| Variable | Value |
|---|---|
| `POSTGRES_PASSWORD` | `openssl rand -hex 24` |
| `SESSION_SECRET` | `openssl rand -hex 32` |
| `FRONTEND_URL` | `https://issues.example.com` |
| `COOKIE_SECURE` | `true` |
| `RESOLVD_MASTER_KEY` | `openssl rand -base64 32`. **Store a copy off the server**; encrypted data and AI keys can't be recovered without it. |
| `RESOLVD_INITIAL_ENCRYPTION` | `standard` on a new install: encryption is on from the first boot. |

Leave the Entra / Google variables empty to start with local accounts only. Then start it (this pulls the latest release's images):

```bash
docker compose up -d
```

The stack listens on `127.0.0.1:8090` only, so nothing is public yet.

**3. Put HTTPS in front.** Pick one; details in [Host reverse proxy](#host-reverse-proxy).

- **Caddy**: simplest; gets and renews Let's Encrypt certificates itself. `sudo apt install caddy`, then set `/etc/caddy/Caddyfile` to:
  ```caddy
  issues.example.com {
      reverse_proxy 127.0.0.1:8090 {
          header_up -CF-Connecting-IP
      }
  }
  ```
  and `sudo systemctl reload caddy`.
- **Cloudflare Tunnel**: no inbound ports at all. Install `cloudflared`, create a tunnel in the Cloudflare dashboard (Zero Trust → Networks → Tunnels), and route your hostname to `http://localhost:8090`.
- **nginx**: if you already run it on the host. Use the snippet below, or `nginx/host-proxy.conf` with Cloudflare origin certificates.

**4. Firewall.** With Caddy or nginx:

```bash
sudo ufw allow OpenSSH && sudo ufw allow 80,443/tcp && sudo ufw enable
```

With a Cloudflare Tunnel, only SSH needs to be open.

**5. First login.** Open `https://issues.example.com`. With no users yet, the login page offers to create the first admin (see [First-time setup](#first-time-setup-bootstrap)).

**6. Automatic updates (optional).** Install the host updater, then pick a channel in **Admin → System health → Updates**:

```bash
sudo deploy/install-updater.sh
```

Details in [Updates](#updates).

**Updating by hand.** Without the updater (or on the Manual channel), check out the release you want and pull its images. Schema changes apply automatically when the backend starts:

```bash
git fetch --tags && git checkout v1.4.0
sed -i 's/^RESOLVD_IMAGE_TAG=.*/RESOLVD_IMAGE_TAG=v1.4.0/' .env   # add the line if it's missing
docker compose pull && docker compose up -d
```

**Backups.** Schedule the commands in [Backup](#backup) (e.g. a nightly cron job) and copy the files off the server. Keep `RESOLVD_MASTER_KEY` with them, but stored separately.

### On AWS

The steps above work unchanged on AWS, and so does the automatic updater. The published images are built for both x86 and ARM, so Graviton instances work.

- **Lightsail** (simplest): an Ubuntu 24.04 instance with **2 GB** RAM.
  - Attach a static IP.
  - Under Networking, allow 80 and 443, and limit SSH to your IP.
  - Turn on automatic daily snapshots.
  - You can export it to EC2 later.
- **EC2** (more control):
  - Instance: `t4g.small` (ARM, 2 GB) or `t3.small`, with a 20–30 GB gp3 volume and an Elastic IP.
  - Security group: 80 and 443 open, SSH from your IP only. With a Cloudflare Tunnel, only SSH.
  - Backups: daily EBS snapshots with AWS Backup or Data Lifecycle Manager.

On a new install, add `RESOLVD_INITIAL_ENCRYPTION=standard` to `.env` along with `RESOLVD_MASTER_KEY` before the first `docker compose up`. Resolvd then switches encryption on at first boot, so nothing is ever stored unencrypted. Snapshots cover the server, but still copy the [Backup](#backup) dumps off it, and keep the master key somewhere separate: a backup is unreadable without it.

---

## Environment Variables

### Core

| Variable | Required | Description |
|---|---|---|
| `POSTGRES_PASSWORD` | yes | Postgres password |
| `SESSION_SECRET` | yes | `openssl rand -hex 32` |
| `FRONTEND_URL` | yes | Public base URL (e.g. `https://issues.example.com`). Required for OAuth callbacks and inbox webhooks. |
| `COOKIE_SECURE` | yes | `true` when behind HTTPS |
| `PORT` | no | Backend port (default `3001`) |
| `UPLOADS_DIR` | no | Attachment dir (default `/data/uploads`) |
| `MAX_UPLOAD_MB` | no | Max attachment size (default `50`) |
| `COMPOSE_PROJECT_NAME` | no | Override Compose project (preserve volumes after dir rename) |
| `RESOLVD_IMAGE_TAG` | no | Which published images to run: a release (`v1.4.0`), a dev build (`dev-<sha>`), or `stable` (default). Managed by the host updater when it's installed. |
| `RESOLVD_UPDATER_TOKEN` | no | Shared secret between the host updater and the app. `deploy/install-updater.sh` generates it. |

### Microsoft Entra ID (login + email backend OAuth)

| Variable | Description |
|---|---|
| `AZURE_TENANT_ID` | Directory tenant ID |
| `AZURE_CLIENT_ID` | App Registration client ID |
| `AZURE_CLIENT_SECRET` | Client secret |
| `AZURE_REDIRECT_URI` | Login redirect (`https://yourdomain/auth/callback`) |
| `AZURE_ALLOWED_ORIGINS` | Comma-separated allowed origins |

The same App Registration powers SSO and OAuth-connected email backends. For email backends, also add `https://yourdomain/api/email-backends/oauth/callback` as a redirect URI and grant **delegated** API permissions: `User.Read`, `Mail.Send`, `offline_access`. For inbox monitoring add no extra perm — `Mail.Send` covers reading too in delegated context.

### Google OAuth (login + email backend OAuth)

| Variable | Description |
|---|---|
| `GOOGLE_CLIENT_ID` | OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | OAuth client secret |
| `GOOGLE_REDIRECT_URI` | Login redirect (`https://yourdomain/auth/google/callback`) |

Add `https://yourdomain/api/email-backends/oauth/callback` to the OAuth client's authorized redirect URIs for the email-backend flow. Workspace + consumer support is controlled in **Admin → Authentication** (`google_workspace_domain` + `google_allow_consumer`).

### Xero (MSP billing)

Optional. Admins can enter the Xero app's client ID and secret in **Admin → Time tracking → Xero invoices** instead (stored encrypted when encryption is on).

| Variable | Description |
|---|---|
| `XERO_CLIENT_ID` | Client ID of your Xero app (developer.xero.com → My Apps → New app, type **Web app**) |
| `XERO_CLIENT_SECRET` | Its client secret |

Register `https://yourdomain/api/integrations/xero/callback` as the app's redirect URI (it uses `FRONTEND_URL`). The app asks for `offline_access`, `accounting.invoices`, `accounting.contacts` and `accounting.settings.read`. Older apps that still use the broad `accounting.transactions` scope can switch the scope set on the same card. The server needs outbound HTTPS to `login.xero.com`, `identity.xero.com` and `api.xero.com`.

### Encryption

| Variable | Description |
|---|---|
| `RESOLVD_MASTER_KEY` | base64 of 32 random bytes. Required when `encryption_settings.mode` is `standard` **and** before AI Assist will accept API keys. Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` (or click **Generate master key** in Admin → AI Assist → Integration). **Losing this key after enabling encryption or saving any AI provider key permanently destroys access.** |
| `RESOLVD_INITIAL_ENCRYPTION` | Set to `standard` (with `RESOLVD_MASTER_KEY`) to switch encryption on at first boot of an **empty** database, so a new install never stores plaintext. Ignored once there are users or tickets; existing installs follow Admin → Encryption. A key that doesn't work stops the app at boot. |

### Web Push (browser notifications)

| Variable | Required | Description |
|---|---|---|
| `VAPID_PUBLIC_KEY` | for push | Public VAPID key. Generate once with `npx web-push generate-vapid-keys`. |
| `VAPID_PRIVATE_KEY` | for push | Private VAPID key. Treat as a secret — never commit. |
| `VAPID_SUBJECT` | for push | `mailto:` or `https://` identifying the operator (e.g. `mailto:ops@example.com`). |

When unset, push silently no-ops; in-app and email channels are unaffected. Subscriptions live in `push_subscriptions`. HTTPS is required for browsers to register a service worker — Cloudflare Tunnel or a real cert works.

### Inbound email pipeline

| Variable | Description |
|---|---|
| `INBOUND_WEBHOOK_SECRET` | Required header value on `POST /api/inbound/generic` (`X-Inbound-Secret`). When unset, the endpoint refuses with 503. |
| `INBOUND_REPLY_TO` | Optional. When set, vendor outbound emails carry this address as `Reply-To` so vendor replies route to the inbound pipe. |
| `GMAIL_PUBSUB_TOPIC` | When using Gmail inbox monitoring: `projects/<gcp>/topics/<topic>`. Operators must grant `gmail-api-push@system.gserviceaccount.com` Publisher on the topic. |
| `GMAIL_PUBSUB_TOKEN` | Optional shared secret on `?token=` for Pub/Sub Push subscriptions. |

### Legacy email fallbacks

When no email backend account is connected via the UI, the app falls back to the legacy env-driven config:

| Variable | Description |
|---|---|
| `MAIL_FROM` | Sender address for Graph app-only flow |
| `SMTP_HOST/PORT/USER/PASSWORD/SECURE/FROM` | SMTP fallback |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Workspace service account JSON for Gmail API fallback |

Recommend connecting an OAuth backend through `/admin/email-backends` instead of using these — Microsoft and Google are deprecating SMTP basic auth and shared-credential flows.

---

## Authentication

Configurable at runtime in **Admin → Authentication**:

- **Local** — username/password with Argon2, lockout after 8 failed attempts
- **Microsoft Entra ID** — SSO via MSAL
- **Google OAuth** — Workspace, consumer, or both. Domain enforcement when `google_workspace_domain` is set; `google_allow_consumer` widens to consumer Gmail.

MFA (TOTP) can be enforced per role. Recovery codes generated on enrollment.

### First-time setup (bootstrap)

Fresh install with local auth enabled shows a **Create Admin Account** form. First user becomes Admin. Subsequent users are invited by Admin or Manager.

---

## User Roles

| Role | Permissions |
|---|---|
| **Admin** | Everything — branding, auth, encryption mode, support grants, email templates, email backends, status workflows, all Manager actions |
| **Manager** | Projects, users, tickets, exports, invites, vendor companies/contacts, comments + attachments, vendor-visible comments, delete any comment |
| **Tech** | Handler tier between Manager and Submitter. Edit any ticket they have project access to, manage assets + custom-field values, edit KB articles, post handler-only notes, receive assignment + escalation pages. Cannot configure org settings, branding, auth, or run bulk admin actions. |
| **Submitter** | Create tickets, comment, follow, upload attachments |
| **Viewer** | Read-only |
| **Support** | External support principals — every request blocked unless an active grant exists (see "JIT support access") |

Tech is the v0.7.0 addition — the role NinjaOne / Action1 / ConnectWise customers expect for the day-to-day workstation operators who shouldn't be Admin but need to do more than file tickets.

---

## Projects

- Tickets are scoped to projects
- Projects can be marked with or without an external vendor — when off, the External Vendor section, vendor outbound, and Team-Input blocker are hidden
- Each project has a prefix used for ticket references (e.g. `WEB-0042`). The same prefix powers email-to-ticket auto-create.
- **Default assignee**: Admin/Manager can pick a default assignee per project. New tickets in that project auto-assign to the chosen user when the creator doesn't pick one. Eligible: Admin / Manager / Submitter.
- **Bulk add members**: project member panel takes a multi-select picker with search and "Select all" — pick a role override once, apply to every chosen user. Capped at 500 per call.
- **Auto-add new users**: per-project toggle. When on, every newly-activated user (SSO first login or invite acceptance) is added as a member here. Use it for org-wide queues like the helpdesk / incident project where every employee should be able to file or follow.
- **Move tickets**: any role can move a ticket between projects they have access to. Admin/Manager can move to any project; Submitters need membership of both source and target. The ticket gets a fresh `internal_ref` from the new project's counter; vendor contacts detach (vendor scope is project-bound).
- **Cross-project visibility**: per-project tri-state controls for `@mentions` autocomplete/resolution and the "add follower" picker — `Inherit` (org default), `Restrict to project members`, or `Open to all users`. Org defaults live in **Admin → Branding → Cross-project visibility** (both default ON / restricted). Admins (global role) bypass these gates.

---

## Ticket workflow

### Statuses and the chain

Internal statuses ship with semantic tags that drive workflow logic (admin can rename the names without breaking behavior):

| Tag | Default name | Role |
|---|---|---|
| _none_ | Open | Initial |
| `in_progress` | In Progress | Active work |
| `awaiting_input` | Awaiting Input | External block (waiting on vendor / customer) |
| `on_hold` | On Hold | Internal block (team can't proceed) |
| `pending_review` | Pending Review | Awaiting verification |
| `resolved_pending_close` | Resolved | Verified, in grace period before auto-close |
| _none_ (terminal) | Closed | Done |
| `reopened` | Reopened | Resumed after closure / auto-reopen |

**Advance button** on the ticket status card walks the chain `Open → In Progress → Pending Review → Resolved → Closed`. Side states (`awaiting_input`, `on_hold`, `reopened`) are skipped from the next step; from any of them the button resumes to `in_progress`.

### Resolved auto-close

Any internal status with `semantic_tag='resolved_pending_close'` carries an `auto_close_after_days` value (default 3 on the seeded `Resolved` row, edited per status under **Admin → Statuses**). Tickets sitting in such a status past the grace period get promoted to the kind's terminal status by an hourly cron, with an audit row.

Inbound email replies during the grace window, and web UI comments on any terminal ticket, auto-reopen the ticket unless the body matches the editable gratitude phrase list (also under **Admin → Statuses**). "Thanks" → leave alone. Anything substantive → flip to `Reopened`. This covers the case where a ticket is closed in someone else's name and the actual reporter follows up with a still-open issue. Auto-reopens also fire a `ticket_reopened` vendor outbound email if the ticket has attached contacts and they have been previously contacted.

### Notifications matrix

Each user has a 6-row × 3-column preference matrix at **Account → Preferences → Notifications**. Rows are event types (assignment, mention, comment, status change, pending review, follow-up). Columns are channels (in-app, email, push). Toggle any cell to opt in or out per channel.

`pending_review` and `follow_up` rows are server-side LOCKED_ON: in-app + email always fire and bypass the digest cadence — these are action-required events that shouldn't be silently batched. Push remains opt-in even for locked rows.

**Email digest cadence** lives next to the matrix as a per-user dropdown: `instant` (default) sends each notification immediately; `hourly` / `12h` / `daily` buffer to the `notification_outbox` table and a 5-minute scheduler tick flushes ripe rows into a single digest email per user, grouped by ticket; `off` suppresses notification email entirely (in-app + push still fire if those channels are on).

The bell tray itself is generic — it renders whatever the matrix populated. Mention notifications scroll to and flash the specific comment so the user lands on the exact context, not just the page.

### AI Assist (BYO-AI)

Optional, opt-in **bring-your-own-AI** rewrite for comments + ticket text. Each user configures their own provider in **Account → Preferences → AI Assist** — Resolvd ships the integration surface, you ship the API key. Provider, endpoint, model, default tone, default verbosity, and the API key (encrypted at rest via the standard envelope wrapper) all live per-user.

> **Admin must enable AI Assist before users can save keys.** API keys (user *and* org) are encrypted at rest with `RESOLVD_MASTER_KEY`. The feature stays disabled org-wide until that env var is set. Easiest path: visit **Admin → Integrations → AI Assist → Integration** — when the key is missing, a banner offers a one-click **Generate master key** button. Copy the value, paste into `.env`, restart the backend, and AI Assist comes online. The server never persists the generated key, so back it up separately (password manager / KMS); losing it after any AI keys are saved makes them unrecoverable.

Three adapters out of the box:

| Adapter | Notes |
|---|---|
| `openai` | OpenAI Chat Completions endpoint. Compatible with Azure OpenAI, OpenRouter, vLLM, LM Studio, and anything else speaking `/v1/chat/completions`. |
| `anthropic` | Anthropic Messages API (Claude models). |
| `ollama` | Self-hosted Ollama. No API key required by default. |

New providers drop in by adding a file under `backend/services/aiProviders/` and registering it in `index.js`.

Each provider ships a curated `recommendedModels` list (cheap / balanced / heavy tiers) grouped by an admin-friendly tier system. A **Refresh from provider** button on the model dropdown pulls the live model catalog via the provider's `/v1/models` (or `/api/tags` for Ollama) using your saved key. Per-provider helper banner with deep link to the provider's key console makes setup explicit (OpenAI: platform.openai.com/api-keys, Anthropic: console.anthropic.com/settings/keys, Ollama: ollama.com/library).

A ✨ AI button shows up on any composer wired with an `aiSurface` prop — internal comment composer, vendor comment composer (auto-flips when "Share with vendor" is on), ticket title (single-line surface, terse-default), ticket description (rich), admin email-template Subject + Body, canned response body, project description. Click opens a preview-before-send modal with tone (7 options), verbosity (3 options), and an ELI5 toggle (Admin/Manager only). The model output renders side-by-side with the original — Apply commits, Re-roll generates a new variant, Cancel discards.

**Project context glossary**: at **Admin → Integrations → AI Assist → Project contexts**, admins author a markdown blob per project (8KB cap) covering its sites, integrations, and lingo. The blob gets prepended to every AI rewrite fired from a ticket in that project so the model uses those names verbatim. Three layers of opt-in (org admin / project admin / per-user) all must be ON for the context to ship with a call. Per-comment badge shows "project context applied" when the blob fired.

**Org-managed AI** (the lock + BYOK story): at **Admin → Integrations → AI Assist → Integration**, the org can set its own provider/endpoint/model + encrypted org API key. The Permissions section controls how users interact with the org config:

- **Lock users to org config** — every rewrite uses the org credentials, no override possible
- **Allow user BYOK** (default on, only when not locked) — users can set personal credentials and bypass the org fallback
- **AI usage disclosure** — three tiers controlling who sees the ✨ AI badge: author + Admin / Admin only / all internal users (vendors never see). Per-user "Publish my AI usage" override lets users opt their own posts up to org-wide visibility.
- **Org kill switch** — when off, every AI surface hides regardless of per-user opt-in.

**Usage badge**: every AI-rewritten comment + ticket description carries a compact ✨ AI pill inline. Hover for the full readout (provider, model, tokens, tone, verbosity, project context applied). Click copies the metadata block to clipboard — useful when reporting issues back to admin or support.

**Friendly provider errors**: adapters wrap non-ok responses + fetch errors in a `ProviderError` carrying a kind-aware friendly message (`auth`, `billing`, `rate_limit`, `model_not_found`, `bad_request`, `server_error`, `network`). Rendered inline with an expandable "Provider details" disclosure carrying the raw upstream body for debugging.

Template-aware: when the input contains `{tag.path}` placeholders (the email-template substitution syntax), the prompt explicitly tells the model to preserve every `{...}` token verbatim and reword only the surrounding prose.

### Login security

Layered protections on the local-login path:

- **Argon2id** password hashing
- **Per-user lockout** — 8 failed attempts → 15-minute auto-unlock
- **IP rate limit** — 8 attempts per 15-min window per IP; successes don't count
- **Persistent IP block** — 20+ failures in 24h refuses for 1h past last failure (catches credential stuffing rotating across rate-limit windows)
- **Honeypot field** on the login form + sub-800ms form-dwell rejection (bot detection without CAPTCHA)
- **Session regeneration** on every successful login (closes session fixation)
- **Response security headers** — CSP with explicit AI provider connect-src allowlist, HSTS (HTTPS only), X-Frame-Options DENY, Referrer-Policy, Permissions-Policy

Admins access forensics at `GET /api/security/login-attempts[/summary]` — raw log + per-IP and per-email aggregates. A dedicated UI page is queued for v0.6.1.

### Pending Review follow-ups

Any internal status with `semantic_tag='pending_review'` accepts a follow-up reminder (1–90 days, default 3). Click "Schedule follow-up" on the ticket; an in-app notification + email fire when the timer elapses. Status advancement is blocked while a reminder is pending — cancel it or wait for it to fire (then ack via the bell tray) before moving on. Another reminder can be scheduled afterwards.

### SLA tracker

Two clocks per ticket: **response** (closes when someone other than the submitter posts a non-system comment) and **resolve** (closes when `resolved_at` is set). Targets come from `sla_policies` keyed on `priority` (org default) or `priority + project_id` (project override beats default). Default policies seeded P1 30m/4h, P2 1h/8h, P3 4h/24h, P4 8h/72h, P5 1d/7d — admins tune them at **Admin → SLA policies**.

Both clocks **pause** when the ticket transitions into a status tagged `awaiting_input` or `on_hold` (vendor / customer wait time doesn't count against you), and **resume** on transition out — the due-at timestamps shift forward by the paused duration. A 5-minute breach scheduler flips the breached flag + stamps the breach timestamp + fans out via the `sla_breach` notification event (in-app + immediate email — bypasses the digest cadence since breaches are action-required) to assignee + followers + submitter, deduped.

The dashboard gets a **SLA — Month to date** card: stat tiles for MTD response/resolve breach counts, currently-breached count (clickable to a filtered ticket list), open-with-SLA-clock count, plus a per-project breakdown table when MTD breaches exist. Admin / Manager see "All projects"; Submitter / Viewer see only their `project_members` rows. Empty-state collapses to a single line.

### Escalation chains

Per-priority + per-project step chains that fire on the four SLA triggers (`warning_response`, `warning_resolve`, `breach_response`, `breach_resolve`). Configured at **Admin → Escalation policies**. Each step carries a non-empty `actions[]` array — multiple actions on the same step fan out together. Action kinds:

- `notify_assignee` — DM the current owner. NULL-safe (no-op if unassigned).
- `notify_user` — DM a specific user.
- `notify_role` — DM every active user in a role (`Admin`/`Manager`/`Tech`) **scoped to the triggering ticket's project** — Org-Wide steps don't broadcast across every project.
- `reassign_user` — set `assigned_to` to a specific user.
- `reassign_role` — set `assigned_to` to the first active agent in a role on the ticket's project (`is_agent = TRUE`).
- `reassign_agent` — defer to the project's assignment policy (round-robin / lowest-case-load), excluding the current assignee. Falls back to any other active project agent if no policy or the pool is empty.
- `bump_priority` — raise the ticket's urgency to surface it on boards / queues. `levels` (1–4) is how many tiers to escalate toward more urgent (P3 with `levels: 1` becomes P2). `floor` (1–5, default 1) is the most urgent tier the action is allowed to reach. Writes both `effective_priority` and `priority_override` so a later impact/urgency edit recomputes against the bumped tier instead of reverting it. Audit row recorded with action `priority_bump_escalation`.

  *Cascade prevention:* the first time a bump fires on a ticket, `tickets.escalation_priority_snapshot` is locked to the original priority. The chain matcher uses `COALESCE(escalation_priority_snapshot, effective_priority, 3)` thereafter — a bumped P3 → P2 ticket still matches P3 chain rows, so it doesn't fall into P2's chain on the next tick. Per-step dedup (`escalation_steps_fired`) still prevents a single step from re-running. The snapshot is *not* cleared by admin re-priority; once a ticket has been escalated, its chain identity is its original tier.

Matching is additive: an Org-Wide step (project_id NULL) and a project-scoped step both apply if both exist — this differs deliberately from `sla_policies` / `assignment_policies` (which pick one or the other). The `priority_op` column on steps (`=`, `<`, `>`, `<=`, `>=`) lets one row cover a range of priorities. `delay_minutes` is the grace period after the trigger timestamp before the step fires.

### Other ticket admin tools

- **Submit on behalf**: Admin/Manager can pick a different submitter at creation time, or change the submitter on an existing ticket.
- **Manage followers**: Admin/Manager can add / remove followers via a popover next to the Follow button (audited).
- **Inline title edit**: anyone with edit access (Admin / Manager / Submitter) can rename a ticket from its header.
- **@mentions**: type `@` in the comment box to open a dropdown scoped to members of the ticket's project. Up/Down to navigate, Right arrow or Enter to inject the token, Escape to dismiss. Token format: `@first.last` derived from the user's display name. Matched users auto-follow the ticket and receive an in-app notification + best-effort email (gated by recipient's `email_on_comment` preference).
- **Ctrl+Enter posts a comment** (per-user pref).
- **Bulk Edit** (Admin only): button next to the "Tickets (##)" header swaps the search bar + New Ticket button for an action bar (Status / Assignee / Project) and adds a checkbox column. Select up to 500 rows, pick the fields to change, hit Apply. Each ticket is updated in its own transaction (one failure doesn't roll back the batch), audited, and assignment / status-change notifications fan out per recipient prefs. Vendor outbound is skipped for bulk to avoid noise — fire per-ticket if needed. Project moves re-issue `internal_ref` and detach vendor contacts (mirrors single-move semantics).
- **Merge tickets** (Admin only): search-driven picker by ticket reference (e.g. `WEB-0042`), title, or description — no more guessing numeric IDs. Inline from a ticket (the current ticket is pre-filled as one side; pick the partner) or standalone via **Admin → Merge tickets** with both sides empty. Direction is chosen with a "Swap winner ⇄" toggle, not by which ticket you opened first. Comments, attachments, audit history, vendor contacts, and followers reassign to the winner; loser is closed with a pointer.

### Notes tab (handler-only)

Admin / Manager / Tech see a **Notes** tab on every ticket. Notes are project-handler-only internal commentary — separate from comments, never visible to submitters or vendors, never fanned out via email/push to non-handlers. `@mentions` inside notes resolve only against active agents on the ticket's project. Useful for triage scratchpad ("checked DNS, ServiceNow IP responding"), shift handoffs, or anything that shouldn't bleed into the comment thread the submitter reads.

### Ticket nav (Mine + filters + recents)

The ticket list landing page is filter-driven, not sidebar-driven. Header carries a `Mine` quick-toggle, a `Filters` button (date range / projects / statuses / priorities / Flagged / Has fix / sort), and a saved-views dropdown. The breadcrumb chip below the title renders a plain-English summary of the active filter set (`Active · last 60d · all projects · P1/P2`). The left rail is a per-user **Recently opened** history (capped 20, deduped, populated on row click + TicketDetail mount) — that's the navigation surface; the filter modal is the query surface. Default landing: active (not Closed) · last 60 days · sort priority P1 → P5 with updated_at as the tie-breaker. URL `?preset=open|in_progress|awaiting_mot|pending_review|flagged|closed|mine|sla_breached` overlays on the persisted filter once per nav (so dashboard tiles + email links still deep-link). Backend accepts CSV `project_id` / `internal_status` / `effective_priority`, plus `assigned_to=me` (resolved server-side so saved-view URLs stay user-portable) and `since=ISO`.

### Bulk reply

Admin / Manager can post the same comment to many tickets at once from the bulk-edit action bar. Mirror of the existing bulk-status / bulk-assignee / bulk-project flow. Each post goes through the same comment pipeline as a single post — `@mention` resolution, vendor visibility, follower notifications. Skipped tickets surface in the toast.

---

## Dashboard

`/dashboard` lands on a wide grid of status tiles, a Priority Distribution bar chart, the SLA card, an Active alerts widget (Admin / Manager / Tech), a Time-in-status report, plus Recent Activity + Pending Review.

### Global filters

A single **Filters** button (top right of the dashboard header) opens a modal that drives every module on the page: date range (7 / 30 / 60 / 90 / 180 / 365 / all-time), projects multi-select, internal-status multi-select. Selection persists in `localStorage.resolvd.dashboardFilters.v1`. Active filters render as chips above the modules with × quick-clear and a `Reset` link. Submitter / Viewer requested project_id is intersected with their `project_members` set so they can never widen past their access.

Pending Review tile bypasses the status filter (its whole purpose is that one status). SLA dashboard skips the status filter (SLA scope is inherently breached / open).

---

## Inventory + assets

`/inventory` is Resolvd's CMDB-lite. The `assets` table carries `id`, `hostname`, `fqdn`, `asset_type_id`, `company_id`, `project_id`, `source` (`action1` / `screenconnect` / `manual`), `source_id`, `last_seen_at`, `attributes` JSONB, and an encrypted `attribute_enc` payload for fields tagged sensitive at the type level. `asset_types` + `asset_type_fields` drive per-type schema (laptop / server / printer / network device / generic — admin-extensible). Tickets gain `asset_id` FK; ticket detail renders the asset's hostname instead of an opaque `#id`.

### Manual CRUD + per-type schemas

Admin / Manager / Tech can create / edit / archive assets from the inventory page. The asset-type picker drives which fields appear; each `asset_type_fields` row carries `kind` (text / number / select / multiselect / date / boolean / sensitive), `required`, `default`, `options` (for select), and a `sort_order`. Sensitive fields land in the encrypted column so they don't show up in plaintext database dumps. **Admin → Custom fields** also exposes `entity='asset'` custom-field defs that surface across asset types.

### Action1 inventory pull

When an `external_alert_source` with `preset='action1'` has its **Feed inventory module** capability enabled, Resolvd periodically polls Action1's REST API for endpoint inventory (hostname, OS, last-online, installed software). Reuses the encrypted `api_token_enc` storage pattern on the source row. Polling cadence is bounded by `services/action1RateLimit.js` (token bucket per source) + 429 retry-after backoff so we don't trip Action1's API limits at scale. On-demand software inventory sync runs from the asset detail page for any computer-type asset. Hudu-style **org → company mapping** handles the MSP silo case where one Action1 tenant feeds multiple Resolvd companies; per-source company override pins all unmapped assets to a default.

### Offline detection

The inventory list flags assets with `last_seen_at` older than 14 days as **Offline**. Filter pill on the list narrows to offline-only.

### Software-name normalization

`software_aliases` maps vendor-specific names ("Microsoft 365 Apps for Enterprise" / "M365 Apps" / "Office 365") to a canonical product so software reports don't fragment per vendor. Admin manage page at **Admin → Software aliases**. Action1's `ReportRow` `{fields:{Name,Version,...}}` shape is unwrapped on ingest so we don't store the wrapper in the DB.

### Patches + vulnerabilities

Each asset row surfaces patch counts (`critical` / `other`) and vulnerability counts pulled from the source's reports endpoint. Drill-in on the asset detail page lists the open CVEs and pending patches.

### CSV export

`GET /api/assets/export.csv?…` streams the current filtered view as CSV. The `:id(\\d+)` digit constraint on the asset-detail route prevents `/inventory/export.csv` from colliding with the `:id` param.

---

## Knowledge Base

`/kb` is per-project rich-text documentation with version history, tagging, and ticket linking. Every project owns its own articles — editors author them in **BlockNote** (block-based editor on top of ProseMirror), readers see a rendered surface that matches the Resolvd theme.

### Schema

`kb_articles` carries `project_id` + `slug` (unique per project), `title`, `content_json` (BlockNote document), `content_text` (plain-text mirror used for FTS + summaries), `status` (`draft` / `published` / `archived`), `author_id`, `last_edited_by`, `view_count`, `tags TEXT[]`, `keywords TEXT[]`. `kb_article_versions` snapshots every save with an optional `change_summary`; the API can restore any past version (writes a fresh version row marked `Restored from vN`). `ticket_kb_links` is the ticket↔KB junction with `kind` `manual` / `suggested_accepted` / `system`.

### Authoring

Admin / Manager / Tech can create + edit + archive articles. Editor surfaces a title input, slug input (auto-generates from title), status dropdown (draft / published / archived), change-summary field, and the BlockNote canvas. Tags and keywords are chip inputs — both are lowercase / length-capped / dedup'd. Keywords differ from tags in that they don't surface as filter chips on the index, but they boost the trigram similarity score when matching an article to a ticket (use them for SKU codes, model numbers, error strings that would clutter a tag chip but are searchable signal).

### Reading + filtering

`/kb/:projectId` is the article index with a search input, status filter (draft / published / archived), and **tag filter chips** above the list. Multiple tags AND together via `tags @> $1::text[]`. Article rows show their own tag pills (brighter shade when part of the active filter). Article detail at `/kb/:projectId/:slug` renders the BlockNote document read-only and surfaces version history + archive controls for editors. Per-user starred projects shared between Projects + KB.

### Ticket ↔ KB linking

The ticket Resolution tab carries a **Knowledge** panel. The suggestion ranker uses pg_trgm similarity over the article's `title || array_to_string(tags, ' ') || array_to_string(keywords, ' ')` vs the ticket's title. Auto-surface fires on ticket open for high-confidence matches (score > 0.4 by default). Accepting a suggestion stamps a `kind='suggested_accepted'` link; manually picking from the picker stamps `kind='manual'`; ticket-promote-to-KB stamps `kind='system'`.

### Promote-to-KB + close-time nudge

`POST /api/kb/from-ticket/:id` (Admin / Manager only) drafts a new KB article seeded from the ticket's title, description, and `resolution_summary`. Resulting article is `status='draft'` so an editor reviews it before publish; a `kind='system'` link back to the source ticket is recorded. At ticket close time, a small nudge prompts the closer to capture a one-line resolution summary — this drives the "Fix applied" ticket-list filter (`resolution_summary IS NOT NULL` OR a `ticket_kb_links` row exists). KB shortcut button on **ProjectDetail** opens the project's KB directly.

---

## Alerts

`/alerts` is the deduped state-machined alerts page — distinct from `external_alert_event` (the immutable audit log per vendor webhook). The `alerts` table is one row per `(source_id, external_event_id)` pair, transitioning `firing` → `recovered` as the vendor fires + clears. Alerts can carry an `endpoint_hostname` that links to an inventory asset when the host is known to Resolvd.

### Promotion rules

`alert_rules` per source decide which firing alerts auto-promote to tickets. Each rule combines severity threshold, source preset, optional title regex, and an action (`promote_ticket` / `notify_only` / `ignore`). Manual promote from the alert detail page records a `kind='manual'` audit row.

### Dashboard widget

The dashboard's **Active alerts** card lists the top 8 firing alerts (severity badge, source label, ticket ref where promoted). Visible to Admin / Manager / Tech.

---

## Assignment policies

`assignment_policies` per project govern auto-assign on ticket create and on escalation `reassign_agent` actions. Strategies: `round_robin` (across an active-agent pool), `least_open_tickets` (lowest current case load), or `fixed` (a single user). Configured at **Admin → Assignment policies**. `services/assignmentPolicies.js` is the resolver — used by ticket POST + by escalation `reassign_agent` to defer agent selection back to the project's policy rather than hardcoding the pool in the chain step. Excludes the current assignee on reassign so a stuck ticket actually moves.

---

## User preferences

`Account settings → Preferences` exposes per-user toggles. Store: `users.preferences` JSONB with merged defaults from `/api/users/me/prefs`.

| Pref | Default | Effect |
|---|---|---|
| `scope_follows_filter` | on | "+ New Ticket" from a filtered list preselects that project |
| `ctrl_enter_to_post` | on | Ctrl+Enter posts a comment |
| `auto_follow_on_comment` | on | Posting a comment auto-follows the ticket |
| `confirm_before_close` | off | Post & Close prompts before firing |
| `default_ticket_sort` | Recently updated | Initial sort on the ticket list |
| `email_on_comment` | on | Email on followed-ticket comments |
| `email_on_status_change` | on | Email on followed-ticket status changes |
| `email_on_assignment` | on | Email when a ticket is assigned to you |
| `push_on_assignment` | off | Browser push when a ticket is assigned to you (requires enabling browser notifications first) |
| `push_on_mention` | off | Browser push when you're @mentioned in a comment (requires enabling browser notifications first) |
| `date_style_override` | inherit | Override org date style (`iso` / `us` / `eu`); empty = follow Branding admin |
| `time_style_override` | inherit | Override org time style (`iso` / `12h`); empty = follow Branding admin |
| `timezone_override` | inherit | Override org timezone (any IANA zone); empty = follow Branding admin |
| `compact_mode` | off | Tighter padding + smaller font |

### Browser push notifications

Per-device opt-in lives in `Account settings → Preferences → Browser notifications`. First enable prompts the browser for notification permission and registers a Web Push subscription against the backend (multi-device — each browser is its own row in `push_subscriptions`). Stale endpoints (HTTP 410 Gone from the push service) are auto-pruned on next send. Requires `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` env vars; generate once with `npx web-push generate-vapid-keys`.

---

## Companies (CRM)

Resolvd's CRM is multi-modal. **Admin → Branding → Company modes** toggles which kinds are active:

| Kind | Default | Use case |
|---|---|---|
| **Vendor** | on | External party you escalate to (printer vendor, ISP, software support). Project-scoped; drives existing vendor outbound + inbound flows. |
| **Customer** (MSP) | off | External party you serve. One customer can map to multiple projects (helpdesk + infra + security). Off by default — flip on for MSP installs. |
| **Internal** | on | Your own org units (Internal IT, DevOps, departments). Members are Resolvd users, optionally pinned to a Location. |

**Admin → Companies** is master-detail (account list left, selected company detail right). Detail tabs vary by kind:

- **Vendor**: Contacts, Locations, Notification prefs
- **Customer**: Contacts, Locations, Linked projects (multi-select)
- **Internal**: Members (Resolvd users + optional location + role label), Locations

### Locations

Available on all kinds. Track sites with `name`, optional `location_code` (HQ, EAST), `address`, `timezone`, `phone`, `is_primary`, and `use_extensions`.

When a contact is created against a location whose `use_extensions=true` AND has a phone number, the contact form locks the phone field to the location's number and asks only for an extension. If `use_extensions=false` or there's no location phone, you provide a DID phone manually. Contact rows render as `(555) 123-4567 ext. 1234`.

Locations are soft-archived — deleting preserves contact `location_id` references.

### Members (internal companies)

Internal kind tracks which Resolvd users belong to that org unit, with optional location assignment and a free-text role label. Single source of truth for "who's on the IT team" / "who's in DevOps".

#### Auto-join by email domain

Each internal company carries an `auto_add_domains` list (e.g. `acme.com, acme.co.uk`). On any user activation event — SSO first login, invite acceptance — Resolvd matches the user's email domain against every internal company's list and auto-adds matching users to `company_members`. Idempotent. Saving an updated domain list also retroactively syncs existing matching users.

Match is exact apex (no subdomain wildcards). List both `acme.com` and `dev.acme.com` if you need both.

### Contacts

External-kind companies (vendor + customer) carry contact lists:

- **Contacts** belong to a company, optionally pinned to a location for routing + extension pre-fill. Name, email, phone, extension, role/title — all encrypted under standard mode. Email is also HMAC'd into a blind index for inbound webhook lookup.
- **Generic mailboxes** (`support@`, `helpdesk@`, `noreply@`, …) are rejected at write time to prevent reply loops with the vendor's helpdesk. The list is extensible per-workspace via `auth_settings.email_blocklist`.
- **Tickets** can attach contacts. Attached contacts receive vendor-visible comments and can be CC'd in inbound creation flows.

### Vendor outbound (admin-curated)

Comments marked **Share with vendor** by an Admin/Manager fire an outbound email per attached contact, rendered through an admin-editable template (see "Email templates"). Outbound carries:

- `Auto-Submitted: auto-generated`
- `X-Resolvd-No-Reply: 1`
- `Reply-To: $INBOUND_REPLY_TO` when configured (defaults to the connected mailbox's `from_address` so replies always loop back to the system)

so vendor helpdesks don't auto-reply and reflective loops are dropped on ingest.

**From identity.** The `From` address is always the connected mailbox (e.g. `resolvd@motorhomesoftexas.com`). The acting human rides as the display name in the `Actor via SiteName` convention — `"Josh Hearne via Resolvd" <resolvd@…>`. Outlook, Gmail, and anti-spoof gateways (Inky VIP, Mimecast Impersonation Protect, Proofpoint) recognize `via` as legitimate proxied mail and don't override the display name with a directory match. No Exchange "Send As" permission required.

**Reply-above-this-line marker.** Every vendor outbound prepends a visible `--- Type your reply above this line — ticket {ref} ---` divider. The inbound parser cuts at the marker so quoted history, mail-client headers, and signatures drop automatically — the comment ends up as exactly what the vendor typed.

**Comment pills.** Vendor-visible comments show a brand-colored `TO VENDOR` pill. Inbound vendor replies (auto-ingested via email match) show a `FROM {company}` pill in a deterministic per-vendor color hashed from the company id — same vendor, same color across renders, sessions, and users. Hue spread is theme-aware (pastel + dark text on light, muted dark + light text on dark) so multiple vendors on one ticket stay readable.

Images attached to the ticket are included as file attachments only on the `new_ticket` and `new_comment` events. Status-change and resolved emails send body text only — keeps the inbox light when a ticket churns through several states (Graph, SMTP, and Gmail backends all supported).

The `new_ticket` event is **not** fired automatically on ticket creation. An Admin/Manager must click the **Notify Vendor** button on the ticket detail page to send the initial vendor notification. This gives staff a chance to review the ticket before contacting the vendor.

Status-change and resolved notifications are only sent if the vendor has already been contacted (i.e. a `new_ticket` or vendor-visible comment outbound succeeded at least once — stamped on `tickets.vendor_notified_at`). Attaching contacts to a ticket does not automatically enroll them in status updates.

### Per-company notification preferences

Each company in **Admin → Companies** has a notification preferences panel controlling which automated emails that company's contacts receive:

| Toggle | Default | Behaviour |
|---|---|---|
| Status change notifications | on | Fires on `status_change` events |
| Filter to specific statuses | (all) | Uncheck "All statuses" to select individual status names |
| Ticket resolved | on | Fires on `ticket_resolved` |
| Ticket reopened | off | Fires on `ticket_reopened` (auto-reopen or manual reopen) |

`new_ticket` and `new_comment` always send regardless of company preferences — those are explicitly triggered by staff.

### Send As

When an Admin or Manager sends a vendor-visible comment or clicks **Notify Vendor**, the system prompts a **Send As** choice so vendor correspondence stays attributed to a real person.

**Ticket has a submitter (and the actor isn't them):**
- **Send as me** — outbound uses the acting Admin's name/email
- **Send as submitter** — outbound uses the ticket's original submitter as the sender identity

**Ticket has no submitter** (e.g. imported tickets, omitted submitter field):
- **Send as** — pick any project member; outbound uses their identity once. Ticket unchanged.
- **Submit as** — pick any project member; ticket's `submitted_by` is backfilled and the email goes out under their name. Best for cleaning up imports.

Goal: drop the rate of vendor mail leaking out under the system's `MAIL_FROM` fallback.

### Mute vendor + daily digest

Each ticket has an **Auto-mute vendor replies** toggle. When on, matched vendor replies still land in the thread but with `is_muted=true`; the UI collapses them into a "N muted vendor replies" bucket. Followers don't get paged.

A **daily digest** at the configured local time (default 15:00 in `auth_settings.muted_digest_timezone`) catches up every follower with a summary of muted replies in the prior 24h. Admin/Manager can un-mute any single comment to bring it back into the main thread.

---

## Email-to-ticket ingestion

Authorized internal users (Admin/Manager/Submitter) can create tickets by emailing the inbound mailbox with a subject prefixed `#PREFIX`:

```
To:      inbound@yourdomain.com
Cc:      jane@vendor.com
Subject: #WEB Login button crashes on submit
Body:    Steps to reproduce: ...
```

Behaviour:

- **`#WEB`** matches the project with prefix `WEB`
- **Sender** must be an active internal user with role Admin/Manager/Submitter (matched by email). Otherwise the row stays in the unmatched queue with `reject_reason: sender_not_authorized`.
- **Body** is signature-stripped (RFC 3676 `-- `, "On <date> wrote:", Outlook quoted headers, mobile sigs) before becoming the ticket description
- **Attachments** are persisted with the same encrypted-at-rest treatment as direct uploads
- **CC** addresses that match an existing active contact in the project auto-attach to the ticket. Unknowns are recorded on the queue row's `reject_reason: unknown_cc:...` for admin curation.
- **Confirmation email** goes only to the originator — CCs are never re-mailed by the auto-create flow

### Dedup

Before auto-creating, the inbound flow checks for duplicates:

1. **exact** — same project + same submitter + open ticket created in the last 7 days + identical title (case-insensitive). Email body is appended as a comment on the existing ticket; no new ticket is created.
2. **similar** — same project + open ticket from the last 24h whose title shares ≥80% of meaningful tokens. Auto-create bails; the row stays in the unmatched queue with `reject_reason: possible_dup:TICKET_REF` so an admin decides.

Anything that doesn't match the `#PREFIX` rule, or fails project/sender checks, falls through to the existing manual-match queue at **Admin → Inbound**.

### Provider adapters (auto-fed inbound)

For each connected OAuth email backend, an admin can toggle **Monitor inbox** in `/admin/email-backends`:

- **Microsoft Graph** — creates a `/subscriptions` resource pointed at `/api/inbound/graph`, validates with `clientState`, renews every ~70h
- **Gmail** — calls `users.watch` with the configured Pub/Sub topic, resumes on `historyId`, renews every 7 days

The renewal scheduler runs hourly and re-issues any subscription within 12h of expiry. Without these adapters, you can still pipe email into the system manually via the generic webhook (`POST /api/inbound/generic`).

---

## Email backends

**Admin → Email backends** lets an admin connect outbound mailboxes:

- **Microsoft 365** — OAuth flow, MFA handled by Microsoft. Refresh token encrypted under the workspace key.
- **Gmail** — OAuth flow, same shape.
- **SMTP** — legacy form for self-hosters. Use Gmail/Workspace App Passwords (`smtp.gmail.com:587`, STARTTLS, 16-char app password) when SMTP is the only option.

The active account is enforced single-row by a partial unique index. Token refresh runs automatically before expiry.

### Project scope (helpdesk routing)

Each connected mailbox can be scoped to one or more projects via **Admin → Email backends → {account} → Project scope**. Many-to-many with per-direction toggles (`send`, `recv`).

- **Multiple-project scope**: inbound mail still requires `#PREFIX` in the subject; scope just authorizes the mailbox to dispatch outbound for those projects.
- **Single-project scope** (helpdesk pattern): inbound mail with no `#PREFIX` auto-creates tickets in that one project. Mailbox = dedicated queue. Because this is high-power config, an Admin must approve before auto-routing activates — Manager-created single-scope assignments fire an Admin notification ("Approve mailbox scope"). Until approved, inbound falls back to the existing `#PREFIX` flow.
- **Outbound resolution**: `sendMail({ projectId })` prefers a `send_enabled` scoped account for that project, falls through to the global active account otherwise. Vendor outbound, follower notifications, and assignment emails all pass `ticket.project_id` so per-project sender identities work end-to-end.

Sender authorization on the inbound side still applies: the sender must be a Submitter+ user (Admin/Manager/Submitter). External-customer auto-create through a scoped helpdesk inbox is a separate feature (planned).

### Inbound banner stripping (per account)

Mail-security gateways (Inky, Mimecast, Proofpoint, Avanan) inject recipient banners on inbound mail flagging external/first-time/VIP senders. The banner sits **above** the user's reply, so cutting at it would discard real content. Per-account banner-strip patterns let the admin remove banners inline before the body lands in the queue.

**Try the gateway first.** If the connected inbox is a licensed resource mailbox (no human user), most gateways let you suppress recipient banners per-mailbox while keeping malware/phishing scans active. That's cleaner than regex stripping.

When upstream suppression isn't an option, **Admin → Email backends → {account} → Inbound banner stripping** accepts a list of regex patterns (one per line, applied case-insensitive multi-line). Preset buttons drop in the known regex for Inky, Mimecast, Proofpoint, and Avanan.

### Email templates

**Admin → Email templates** — admin-editable subject + body per `(event_type, audience)` with click-to-insert tag chips:

```
{vendor.name}        {vendor.contact}        {vendor.contact_email}
{ticket.ref}         {ticket.title}          {ticket.description}
{ticket.status}      {ticket.priority}       {ticket.url}
{ticket.reply}       {ticket.replies.N}      (last N vendor-visible comments, 1..20)
{actor.name}         {site.name}             {site.url}
```

Internal-only comments never leak through `{ticket.replies.N}` — the renderer filters on `is_external_visible=true`.

Seeded events: `new_ticket`, `new_comment`, `status_change`, `ticket_resolved`, `inbound_matched`, `ticket_created_via_email`.

---

## Markdown formatting

Comment bodies and ticket descriptions support **GitHub Flavored Markdown** (GFM). The editor has Write and Preview tabs with a formatting toolbar.

**Toolbar actions**: Bold, Italic, Inline code, Code block, Heading, Bullet list, Numbered list, Blockquote, Link.

**Keyboard shortcuts**: `Ctrl+B` bold · `Ctrl+I` italic · `Ctrl+`` ` inline code · `Ctrl+Enter` post comment.

On mobile, the toolbar collapses to the most-used tools (Bold, Italic, Code, Code block, Bullet list); the full toolbar is available at `sm:` breakpoint and wider.

The comment box uses the same mention-aware textarea as before — @mention autocomplete works inside the markdown editor.

---

## Help & Documentation

A built-in **Help** page (`/help`, linked in the nav) provides role-aware documentation for every section of the app:

- Content is filtered to the logged-in user's global role — irrelevant sections show access-denied banners rather than being hidden entirely, so users understand what exists and who to ask
- Each feature row lists which roles can use it, or shows **All roles** when universal
- Warns Submitter/Viewer/Support where features are restricted, and notes project-level role overrides where applicable
- Includes a **Support Access** section explaining the JIT grant workflow for Support-role users
- Screenshots in every section render via the `<HelpScreenshot>` wrapper — real PNGs live under `frontend/public/help/<slug>.png` and fall back to a dashed placeholder when an image is missing (useful while shots are being authored or reshot)

---

## JIT support access

Resolvd's "support deposit box" model. Users with role `Support` are blocked on every API request until an Admin approves an active grant.

- **Workflow**: support files a request → admin approves with a TTL (1..14 days, default 3) → grant activates with `expires_at` → grant lapses automatically when the clock crosses `expires_at`. Admin can revoke at any time.
- **Audit log**: every fine-grained read by a support principal (ticket views, attachment downloads) lands in `support_access_log` and is visible at **Admin → Support access → Access log**.
- **Read-only by default**: `scope='read'` blocks non-GET methods even with an active grant; `scope='read_write'` opens up.

---

## Encryption at rest

`encryption_settings.mode` controls behaviour:

- **off** (default) — plaintext storage; identical behaviour to a non-encrypted deployment
- **standard** — server-managed master key wraps per-row data encryption keys (envelope, AES-256-GCM, AAD bound to `<table>.<col>`). Sensitive columns (ticket title/description/notes, comment bodies, audit_log values, attachment names + on-disk file bytes, vendor company/contact details, OAuth refresh tokens, SMTP passwords, inbound queue subject/body) all encrypt. HMAC blind index on `tickets.title_blind_idx` keeps word-equality search working.
- **vault** — customer-held key (browser-derived). Reserved for zero-knowledge tenants. Schema supports it; UI flow not yet shipped.

### Enabling Standard mode

```bash
# 1. Generate a key and add to .env
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
echo "RESOLVD_MASTER_KEY=$KEY" >> .env

# 2. Force-recreate so .env reloads
docker compose up -d --force-recreate backend

# 3. Flip the mode
docker compose exec postgres psql -U resolvd -d resolvd \
  -c "UPDATE encryption_settings SET mode='standard' WHERE id = 1;"

# 4. Backfill existing rows (idempotent; --verify on first run)
docker compose exec backend node /app/scripts/encrypt-backfill.js --verify
```

The backfill encrypts plaintext into `*_enc` shadow columns, NULLs the plaintext under standard mode, populates `title_blind_idx`, and encrypts attachment file bodies on disk.

**Honest scope**: outbound email content goes in cleartext to recipients (unavoidable — recipient has no key). Encryption-at-rest is a server-side discipline, not E2EE.

---

## Theming and Branding

- **Light / Dark mode** — Light, Dark, or Auto (matches OS) from the user menu. Persists in `localStorage`.
- **Custom accent color** — Admin → Branding has a "Use custom accent color" toggle.
- **Logo orientation** — admins pick whether the logo "works best with Light Mode" or "Dark Mode"; the app smart-flips when displayed in the opposite mode.
- **Favicon & home-screen icon** — Admin → Branding accepts a custom square PNG (recommended 512×512, minimum 192×192) used for the browser tab favicon, iOS home-screen icon (Safari → Add to Home Screen), and Android PWA install icon. Served at `/api/branding/favicon`; the dynamic web app manifest at `/api/branding/manifest` references it for installs. Removing the upload reverts to the default Resolvd favicon.
- **Print export** — always renders in light mode regardless of UI theme.
- **Localization** — Admin → Branding sets org-wide date style (ISO / US / EU), time style (24-hour / 12-hour), and IANA timezone. UI uses hybrid rendering (relative if <7 days, absolute after); reports / CSV exports always render absolute timestamps.

---

## Host reverse proxy

The Docker stack does not terminate TLS. The bundled `nginx` service is plain HTTP only — it does not mount any certs (the `nginx/certs/` path is gitignored, so a cert volume on a fresh clone would point at nothing). Terminate TLS upstream with one of:

- **Cloudflare Tunnel (host-based, recommended)** — run `cloudflared` as a host service (systemd) pointing at `http://localhost:8090` (or `localhost:80` if a host nginx fans out by `Host` header for multiple apps). Keeps the tunnel out of the Compose lifecycle so `docker compose down` doesn't drop it, and lets one tunnel front several stacks.
- **nginx / Caddy** — forward HTTPS to `127.0.0.1:8090`. Caddy config is in [Running on a VPS](#running-on-a-vps); for nginx with Cloudflare origin certificates, see `nginx/host-proxy.conf`. Without Cloudflare:

```nginx
server {
    listen 443 ssl;
    server_name issues.example.com;
    ssl_certificate     /etc/letsencrypt/live/issues.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/issues.example.com/privkey.pem;
    client_max_body_size 55M;   # match or exceed MAX_UPLOAD_MB
    location / {
        proxy_pass http://127.0.0.1:8090;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header CF-Connecting-IP "";
    }
}
```

**Client IPs.** Login security blocks by IP, so the backend needs each visitor's real address. The bundled nginx takes it from `CF-Connecting-IP` when Cloudflare is in front, otherwise from the first `X-Forwarded-For` entry. Whatever sits in front must therefore **set** those headers rather than pass a visitor's own values through:

- Cloudflare (Tunnel or proxied DNS) sets `CF-Connecting-IP` itself.
- Caddy overwrites `X-Forwarded-For` by default. Strip `CF-Connecting-IP` with `header_up -CF-Connecting-IP` unless Cloudflare is in front.
- nginx: use `X-Forwarded-For $remote_addr` (not `$proxy_add_x_forwarded_for`, which keeps the visitor's value first) and clear `CF-Connecting-IP` as above.

To check, sign in as an Admin and open `/api/security/login-attempts/summary`. If every attempt shows the same address, the proxy isn't forwarding it.

---

## Backup

Postgres data lives in the `<project>_pg-data` volume and uploads in `<project>_uploads-data`, where `<project>` is the Compose project name: the checkout's directory name (`resolvd` for a default clone) unless `COMPOSE_PROJECT_NAME` is set. `docker volume ls` shows the exact names. Encrypted ciphertext backs up exactly the same as plaintext — but **the master key is not in the dump**. Lose `RESOLVD_MASTER_KEY` and your backup is unrecoverable.

```bash
docker compose exec postgres pg_dump -U resolvd resolvd > backup-$(date +%Y%m%d).sql
```

Restore:

```bash
docker compose exec -T postgres psql -U resolvd resolvd < backup.sql
```

Uploaded files (encrypted on disk under standard mode):

```bash
docker run --rm -v resolvd_uploads-data:/src:ro -v "$(pwd)":/dst alpine \
  tar czf /dst/uploads-$(date +%Y%m%d).tar.gz -C /src .
```

**Always back up `RESOLVD_MASTER_KEY` separately** to a password manager / KMS / sealed envelope.

---

## Admin layout reference

Admin uses a left-rail grouped sidebar (mobile collapses to a hamburger that auto-closes on selection). Manager role sees a subset (Users, Companies, Inbound email, System health, Export); Admin sees everything.

| Group | Item | Role | Purpose |
|---|---|---|---|
| **People** | Users | Admin/Mgr | Invite, role, MFA, status |
| | Companies | Admin/Mgr | Multi-modal CRM (vendor / customer / internal) — see [Companies](#companies-crm) |
| | Support access | Admin | JIT grants — approve, revoke, deny, view access log |
| **Workflow** | Statuses | Admin | Internal/external status workflow |
| | Canned responses | Admin/Mgr | Reusable comment templates with tag substitution + project scope — see [Canned responses](#canned-responses) |
| | Merge tickets | Admin | Search-driven picker for merging two tickets |
| **Integrations** | Alert sources | Admin | Inbound webhooks from monitoring tools (Zabbix today; Alertmanager + generic next) — see [Alert sources](#alert-sources-monitoring-integrations) |
| | Inbound email | Admin/Mgr | Manual-match queue, with auto-create reject reasons surfaced |
| | Email backends | Admin | Connect M365/Gmail via OAuth, SMTP fallback, monitor inbox toggle |
| | Email templates | Admin | Tag-substitution editor + preview + test-send |
| **Site** | Branding | Admin | Site name, logo, favicon / home-screen icon, accent color, company-mode toggles |
| | Authentication | Admin | SSO providers, MFA enforcement, email blocklist, digest schedule |
| | Encryption | Admin | Mode reference + Standard-mode runbook |
| **Data** | System health | Admin/Mgr | Scheduler heartbeats, integration last-seen, key counts, DB stats — see [System health](#system-health) |
| | Export | Admin/Mgr | Bulk PDF/print export and CSV download; toggle to include/exclude images |

### Page width + tables

- Pages opt into a width via `<PageShell variant="wide|standard|narrow">` (`Layout.jsx` no longer caps to `max-w-7xl`). Lists/dashboards use `wide`; ticket/project detail uses `standard`; settings forms use `narrow`.
- The ticket list table supports per-user **column visibility** via the ⚙ Columns popover. Hidden column ids persist to `users.preferences.hidden_columns.tickets[]`. Ref + Title are always-on. Reusable component (`<ColumnPicker>` + `useColumnPrefs(tableKey)` hook) ready for other tables.
- Tables wrap in `overflow-x-auto` so horizontal scroll handles overflow on narrow viewports.

---

## Alert sources (monitoring integrations)

**Admin → Integrations → Alert sources** turns Resolvd into a direct receiver for monitoring webhooks. No Zapier middleman.

Built-in adapters (`services/integrations/registry.js`): **Zabbix** (webhook, optional API for backfill), **Action1** (REST poll — see the v0.7.0 disclaimer at the bottom of the page). Anything else uses the **generic webhook** intake with a tabular field-map editor that maps inbound JSON paths to Resolvd ticket fields with optional `value_map` lookups — no code change required to onboard a new vendor.

Each source has:
- A **preset** (Zabbix, Action1, generic webhook; Alertmanager fast-follow)
- A **vendor + kind** pair the registry resolves to an adapter
- A **token** (hashed at rest; raw token shown once on create + rotate)
- A **capabilities** picker — toggle which roles the source plays: alerts / inventory / software / vulnerabilities / companies
- A **default project** + optional default assignee
- A configurable **severity → priority** map (preset defaults preloaded; reset button)
- An **auto-resolve on recovery** toggle
- An optional **API connection** (URL + encrypted token / client id + secret) for backfill of existing open problems and for periodic inventory polling
- Per-account **inbound banner-strip patterns** so gateway VIP banners (Inky / Mimecast / Proofpoint / Avanan) don't bleed into the ticket description

See the **Alerts** section above for what happens after ingest (deduped alerts page + rule-driven ticket promotion).

### Live ingestion

`POST /api/webhooks/<preset>/<token>` — token-auth via URL, no session. The mapper for the preset normalizes the payload. Behavior:

- **`event_status=problem`** — dedups by `external_ref = '<preset>:<event_id>'`. Existing open ticket → severity-update comment. New event → creates a ticket in the source's default project, severity → priority via the configured map.
- **`event_status=recovery`** — finds the open ticket by `external_ref`, appends recovery comment, optionally auto-resolves to the first `resolved_pending_close` status.
- **`user_email`** — when supplied (e.g. Zabbix `{INVENTORY.POC.PRIMARY.EMAIL}`), Resolvd looks up an active local user by that email; matched users are stamped as both `submitted_by` and `assigned_to`, auto-followed for notification fan-out. Unmatched emails surface in the ticket description and an `alert_unmatched_contact` audit row so they can be re-attributed once the user signs in.
- **Dedup**: `UNIQUE(source_id, external_event_id, event_type)` blocks dup tickets from Zabbix retries.
- **Audit**: every event (deduped or not) lands in `external_alert_event` with the raw payload for debugging.

### Zabbix media-type setup

The source detail page renders a copy-able JS snippet for Zabbix's Webhook media type. Required parameters set in the Zabbix media-type Parameters tab:

```
event_id        {EVENT.ID}
event_status    {EVENT.VALUE}        # 1 = problem, 0 = recovery
severity        {EVENT.SEVERITY}
host_name       {HOST.NAME}
trigger_name    {TRIGGER.NAME}
trigger_description  {TRIGGER.DESCRIPTION}
operational_data     {EVENT.OPDATA}
event_tags      {EVENT.TAGS}
event_url       {$ZABBIX.URL}/tr_events.php?triggerid={TRIGGER.ID}&eventid={EVENT.ID}
user_email      {INVENTORY.POC.PRIMARY.EMAIL}
```

Replace `<your-token>` in the snippet with the source's token, paste into Zabbix → Administration → Media types → Webhook → script, then create an Action that scopes to the host group(s) you want ticketed.

### Backfill of currently-open problems

When the source has an `api_url` + `api_token` set, the source detail page exposes a **Backfill open problems** button (with optional host-group filter). Resolvd calls Zabbix's `problem.get` + `event.get` (selectHosts) + `host.get` (selectInventory: poc_1_email), normalizes each row to a synthetic webhook payload, and ingests via the same pipeline as a live fire. Idempotent. Bearer auth tried first; falls back to legacy `auth` field for older Zabbix.

API tokens grant read of all monitored data — treat as prod creds. Encrypted at rest under the workspace key.

### Tickets carry the alert ref

Two new togglable columns on the ticket list:

- **Vendor ref** — `external_ticket_ref` (existing field, now exposed)
- **Alert ref** — `external_ref` (`zabbix:1234567`)

Both render with the same NATO phonetic readback popover as the internal ref, so ops can read codes verbatim over the phone.

---

## Canned responses

**Admin → Workflow → Canned responses** — saved comment templates for repeat replies. Two scopes (mix freely):

- **Global** — Admin/Manager-managed, visible to everyone
- **Personal** — your own; only you see them

Each response also has a project scope (default **All**, or pick specific projects) so the picker on a ticket only shows relevant entries.

### Tag substitution

| Tag | Resolves to |
|---|---|
| `{ticket.ref}` / `{ticket.title}` / `{ticket.priority}` / `{ticket.url}` | Current ticket |
| `{ticket.vendor_ref}` | `external_ticket_ref` |
| `{submitter.name}` / `{submitter.firstName}` / `{submitter.email}` | Ticket submitter |
| `{ticket.submitter}` | Alias for `{submitter.name}` |
| `{assignee.name}` / `{assignee.firstName}` / `{assignee.email}` | Assigned user |
| `{actor.name}` / `{actor.firstName}` / `{actor.email}` | The user inserting the response |
| `{site.name}` / `{site.url}` | Branding site name + frontend URL |

Unknown or unfilled tags pass through verbatim — the response never breaks. Insert via the **📋 Canned** button next to the comment composer. Inserting increments `use_count` so frequently-used responses float to the top of the picker.

---

## System health

**Admin → Data → System health** — single-page operational dashboard. Auto-refreshes every 30s.

Surfaces:

- Top-line counters: active tickets / P1+P2 / flagged / inbound queue / active users + projects / DB size + uptime
- **Scheduled jobs** — heartbeats from the in-process schedulers (`muted_digest`, `inbox_subscription_renewal`, `auto_close`) with a health dot (ok / stale / error / never_ran). "Stale" = last run older than 2× cadence.
- **Alert sources** — event count + last_seen per source, with link to manage
- **Email backends** — active, inbox monitor, last test
- **Inbound email queue** — counts per status (unmatched / matched / discarded / spam)
- **Updates** (Admin only) — update channel and hour, what's running vs. available, the host updater's last check-in, recent updates and rollbacks. See [Updates](#updates).

Manager role gets read access; Admin sees the same view.

---

## Updates

Docker installs can update themselves overnight. A small script on the host (`deploy/resolvd-update.sh`, run by a systemd timer every 10 minutes) does the work. The containers never get Docker access: the app only stores the admin's choice and shows the results.

**Channels** (Admin → System health → Updates):

| Channel | Gets | Use for |
|---|---|---|
| **Production** | Each new release (`vX.Y.Z` tag on `main`) | Live servers |
| **Development** | The latest `dev` build, nightly | Test / staging servers |
| **Manual** (default) | Nothing automatically; the panel shows what's available | Admins who update by hand |

At the chosen **update hour** (server time), or when an admin presses **Update now**, the host script:

1. Skips the update if the target isn't newer than what's running. It never moves to an older build, because the schema only migrates forward. Switching a server from Development to Production therefore waits until a release includes the dev build it's running.
2. Backs up the database to `backups/pre-update-*.sql.gz`, keeping the last 7.
3. Checks out the target commit, sets `RESOLVD_IMAGE_TAG` to its images, and restarts the stack. That's a few seconds of downtime.
4. Waits for `/api/version` to report the new commit. If it doesn't within 3 minutes, it rolls back to the previous commit and images, and skips that build until a newer one appears or an admin presses Update now.

**Install** (once per server, from the Resolvd folder):

```bash
sudo deploy/install-updater.sh             # runs as the folder's owner
sudo deploy/install-updater.sh --user ops  # or another user
```

The user it runs as needs Docker access (the `docker` group). The installer first checks that the images for `RESOLVD_IMAGE_TAG` can be pulled, and changes nothing if they can't. `:stable` only exists once a release is published; to follow `dev` before then, set `RESOLVD_IMAGE_TAG=dev-<commit>` for the checked-out commit, and the installer suggests the exact line. It then generates `RESOLVD_UPDATER_TOKEN` in `.env`, starts the stack on those images, and enables `resolvd-update.timer`. Logs: `journalctl -u resolvd-update.service`. To remove it: `sudo systemctl disable --now resolvd-update.timer`.

Auto-updates expect the standard setup: a git checkout with no local edits to tracked files (put local overrides in `.env` or `docker-compose.override.yml`), running the published images.

**What's new.** After an update, people get a **What's new: `<version>`** pop-up (`v1.2.3` on Production, `dev-<commit>` on Development) and a "Resolvd was updated" entry in the notification bell that reopens it. Changes are listed as new features (blue), improvements (green) and fixes (orange). Admins, Managers and Techs see every change; Submitters and Viewers see only the ones marked for everyone, and get nothing when an update has none. Before an update installs, admins can preview its changes under Admin → System health → Updates. The lists come from the change files described under [Releases](#change-files).

### Building from source

To run images built from your checkout instead of the published ones:

```bash
./scripts/build-with-version.sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d
```

Source builds are tagged `resolvd-*:local`. Don't combine them with the host updater, which manages the published images.

---

## Releases

Resolvd follows **semantic versioning** (`vMAJOR.MINOR.PATCH`):

- **patch** (`v1.2.X`) — bug fixes, security patches. Cut as needed; no migration drama expected.
- **minor** (`v1.X.0`) — new features, additive schema changes. Roughly monthly.
- **major** (`vX.0.0`) — breaking schema migrations or API changes. Read the release notes carefully before upgrading.

### Branches

- **`dev`** — integration branch. Feature branches merge here by PR. Each merge publishes `:dev-<sha>` images, and Development-channel servers pick them up that night.
- **`main`** — releases only. It moves forward when `dev` is promoted.

### Change files

Every PR with a user-visible change adds a file to `backend/changes/`. These files feed the in-app What's new pop-up and the admin update preview. See [`backend/changes/README.md`](backend/changes/README.md) for the format:

```markdown
---
type: improvement    # feature | improvement | fix
audience: everyone   # everyone | staff (default)
---
The ticket list loads faster on large projects.
```

Mark an entry `audience: everyone` only when Submitters and Viewers will notice the change. Dependency bumps, refactors and CI changes don't need a file. Smaller, more frequent updates keep each pop-up short.

### Cutting a release

```bash
# 1. Open a PR dev -> main and merge it with a MERGE COMMIT (not squash/rebase).
#    Servers only move forward along history, so main must contain dev's commits.
# 2. Tag the merge and push the tag:
git fetch origin && git tag v1.2.3 origin/main
git push origin v1.2.3
```

3. Merge `main` back into `dev` (a PR `main → dev`) so `dev` contains the release merge commit. Without it, a server on the release can't switch to the Development channel: the updater would see `dev` as older, because `dev` doesn't contain that release commit.

Pushing the tag runs `.github/workflows/images.yml`, which publishes `:v1.2.3` (and moves `:stable`) through the `production` environment. Production-channel servers install it at their next update hour. `.github/workflows/release.yml` also:
- generates release notes from every commit since the previous tag,
- publishes a GitHub Release with that body,
- marks any tag containing a hyphen (`v1.2.3-rc.1`, `v1.2.3-beta.0`) as a pre-release.

- POSTs the marketing site's deploy hook (Vercel / Netlify / Cloudflare Pages; set `RESOLVD_DEPLOY_HOOK_URL` in repo Secrets) so its changelog rebuilds with the new release.

### Repository setup (one time)

In GitHub **Settings**:

- **Environments**
  - `development`: deployment branches limited to `dev`.
  - `production`: deployment tags limited to `v*`, with required reviewers (the release approvers). Image publishing for a release waits for their approval.
- **Branches** → rulesets for `dev` and `main`: require a PR and passing CI (`Backend (lint + test)`, `Frontend (build)`). On `main`, allow merge commits; `dev → main` must not be squashed.
- **Packages**: after the first publish, open each package (`resolvd-backend`, `resolvd-frontend`) → Package settings → set visibility to **Public**, so servers can pull without logging in.
- **General → Pull Requests**: "Automatically delete head branches" on.

### Pre-release tracks

```bash
git tag v1.3.0-rc.1
git push origin v1.3.0-rc.1
```

Pre-release tags are flagged on GitHub and skipped by the website's "latest stable" pill but still appear in the full changelog.

---

## License

Resolvd is **source-available** under the [Functional Source License (FSL-1.1-ALv2)](./LICENSE).

- ✓ Free to self-host, fork, modify, and audit
- ✓ Free for internal commercial use at your company
- ✓ Free to use in client work and managed services
- ✗ Not for reselling Resolvd as a hosted SaaS (during the 2-year non-compete window)

Each release converts to **Apache 2.0** two years after publication.

Plain-English explainer: https://resolvd.dev/license
Need a different license for procurement? hosted@resolvd.dev

### Contributing

By contributing, you agree your contribution is licensed under the same FSL-1.1-ALv2 terms as the rest of the project. We use the **Developer Certificate of Origin (DCO)** instead of a CLA — every commit must be signed off (`git commit -s`). See [CONTRIBUTING.md](./.github/CONTRIBUTING.md) for details.

---

<sub>\* This integration is an independent community project and is not affiliated with, endorsed by, sponsored by, or supported by Action1 Corporation. Action1 has not reviewed, tested, certified, or audited this integration for security, performance, or compliance purposes and is not responsible for its operation, availability, or use. &ldquo;Action1&rdquo; is a trademark of Action1 Corporation and is used solely to identify compatibility with the Action1 platform.</sub>
