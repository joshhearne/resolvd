// Inbound email queue + admin match flow.
//
// Webhook adapters (Graph subscription, Gmail push, SMTP/Mailgun) post
// JSON to /api/inbound/generic with the X-Inbound-Secret header. Inbound
// messages NEVER auto-create tickets or comments. They land in
// inbound_email_queue with status='unmatched' and an admin matches them
// to a target ticket via /api/inbound/:id/match.
//
// Loop prevention:
//   - Messages carrying X-Resolvd-No-Reply: 1 are dropped on ingest
//     (these are our own outbound bouncing back through a forwarder).
//   - Auto-Submitted: auto-replied is treated as discarded so a vendor
//     helpdesk's "we received your ticket" auto-ack doesn't surface to
//     the admin queue.

const express = require('express');
const { pool } = require('../db/pool');
const { requireAuth, requireRole } = require('../middleware/auth');
const { buildWritePatch, decryptRow, decryptRows } = require('../services/fields');
const { hashWhole } = require('../services/blindIndex');
const { fanoutNewComment } = require('../services/notificationFanout');
const inboundProcessor = require('../services/inboundProcessor');

const router = express.Router();

// PREFIX-0001, or a workstream ticket: PREFIX-A001 / PREFIX-AA01.
const TICKET_REF_RE = /\b([A-Z][A-Z0-9]+-[A-Z]{0,2}\d+)\b/;

function extractCandidateRef(...sources) {
  for (const src of sources) {
    if (!src) continue;
    const m = String(src).match(TICKET_REF_RE);
    if (m) return m[1];
  }
  return null;
}

// Classifies auto-mail headers into two tiers.
//
//   hard — X-Resolvd-No-Reply: 1. We stamp this on our own outbound, so it
//          is only ever our own mail bouncing back through a forwarder.
//          Never a genuine reply; always discarded.
//
//   soft — Auto-Submitted / Precedence: bulk. Usually noise, but NOT proof
//          of a loop. Exchange quarantine release re-injects a message via
//          the transport and stamps Auto-Submitted: auto-generated on it,
//          so a released vendor reply looks identical to an autoresponder.
//          Soft hits still get a shot at the reply path, which independently
//          verifies the sender is a contact/participant on the referenced
//          ticket before appending anything. They never reach auto-create.
//
// Returns null when nothing matched.
function classifyAutoLoop(headers) {
  if (!headers || typeof headers !== 'object') return null;
  let soft = null;
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    const val = String(v).trim();
    // Hard wins outright, so return the moment we see it.
    if (lk === 'x-resolvd-no-reply' && val === '1') return { kind: 'hard', tag: 'x-resolvd-no-reply' };
    if (!soft && lk === 'auto-submitted' && /auto-(replied|generated)/i.test(val)) {
      soft = { kind: 'soft', tag: `auto-submitted=${val}` };
    }
    if (!soft && lk === 'precedence' && /^bulk$/i.test(val)) {
      soft = { kind: 'soft', tag: 'precedence=bulk' };
    }
  }
  return soft;
}

// POST /api/inbound/generic — webhook ingestion
router.post('/generic', async (req, res) => {
  const secret = process.env.INBOUND_WEBHOOK_SECRET;
  if (!secret) {
    return res.status(503).json({ error: 'Inbound webhook not configured (INBOUND_WEBHOOK_SECRET unset)' });
  }
  const provided = req.get('X-Inbound-Secret');
  if (!provided || provided !== secret) {
    return res.status(401).json({ error: 'Invalid webhook secret' });
  }

  try {
    const {
      source = 'generic',
      email_backend_account_id,
      external_message_id,
      from,
      from_name,
      to,
      cc,
      subject,
      body,
      message_id,
      in_reply_to,
      references,
      headers,
      attachments,
    } = req.body || {};

    if (!from || !body) {
      return res.status(400).json({ error: 'from and body required' });
    }

    // Classified now, acted on AFTER the row is persisted. Dropping before
    // the insert left zero trace anywhere — no row, no log — so a silently
    // eaten message was indistinguishable from one that never arrived.
    const autoLoop = classifyAutoLoop(headers || {});

    // Idempotency: identical external_message_id → skip insert.
    if (external_message_id) {
      const dup = await pool.query(
        `SELECT id FROM inbound_email_queue WHERE external_message_id = $1`,
        [external_message_id]
      );
      if (dup.rows[0]) return res.status(202).json({ ok: true, duplicate: true, id: dup.rows[0].id });
    }

    const candidateRef = extractCandidateRef(subject, body);
    const fromBlind = hashWhole(from);
    const ccList = Array.isArray(cc) ? cc : (cc ? String(cc).split(',').map(s => s.trim()).filter(Boolean) : []);

    // 1. Persist the raw inbound row first so we always have a record,
    //    regardless of what happens next.
    const patch = await buildWritePatch(pool, 'inbound_email_queue', {
      subject: subject || null,
      body,
    });
    const cols = ['source', 'external_message_id', 'from_addr', 'from_addr_blind_idx',
      'from_name', 'to_addr', 'message_id', 'in_reply_to', 'ref_headers',
      'candidate_ticket_ref', 'raw_headers', ...patch.cols];
    const values = [
      source, external_message_id || null, String(from).toLowerCase().trim(), fromBlind,
      from_name || null, to || null, message_id || null, in_reply_to || null,
      Array.isArray(references) ? references.join(' ') : (references || null),
      candidateRef, JSON.stringify(headers || {}), ...patch.values,
    ];
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
    const result = await pool.query(
      `INSERT INTO inbound_email_queue (${cols.join(', ')}) VALUES (${placeholders}) RETURNING id, candidate_ticket_ref`,
      values
    );
    const queueRowId = result.rows[0].id;

    // 1b. Hard loop — our own outbound came back to us. Record and stop.
    //     Discarded rows are excluded from the default admin queue view, so
    //     this is traceable without being noise.
    if (autoLoop?.kind === 'hard') {
      await pool.query(
        `UPDATE inbound_email_queue
            SET status = 'discarded', matched_at = NOW(), reject_reason = $1
          WHERE id = $2`,
        [`auto_loop:${autoLoop.tag}`, queueRowId]
      );
      return res.status(202).json({ ok: true, id: queueRowId, dropped: 'auto_loop', tag: autoLoop.tag });
    }

    // 2a. Reply-first routing: if subject/body carries a [PREFIX-N] ref
    //     AND the target ticket is fresh enough AND the sender belongs to
    //     that ticket (vendor contact OR internal participant), append
    //     the reply onto the existing thread. This must run BEFORE
    //     tryAutoCreate so a stray OOO bounceback or a CC'd watcher's
    //     reply doesn't spin up a duplicate ticket via the mailbox-scoped
    //     auto-create path. Stale references fall through to auto-create
    //     so a year-old closed ticket isn't resurrected by an unrelated
    //     reply that happens to quote its ref.
    let autoReply = null;
    if (result.rows[0].candidate_ticket_ref) {
      try {
        autoReply = await inboundProcessor.tryAutoReply({
          candidateRef: result.rows[0].candidate_ticket_ref,
          subject,
          body,
          fromAddress: String(from).toLowerCase().trim(),
          queueRowId,
          attachments,
        });
      } catch (e) {
        console.error('auto-reply attempt failed:', e);
        autoReply = { ok: false, reason: `error:${e.message}` };
      }
    }
    if (autoReply?.ok) {
      const tags = [];
      if (autoReply.oooSuppressed) tags.push('ooo_suppressed');
      else if (autoReply.reopen?.reopened) tags.push(`auto_reopened:${autoReply.reopen.toStatus}`);
      else if (autoReply.reopen?.gratitude) tags.push('gratitude_detected');
      if (autoReply.senderKind === 'user') tags.push('sender:user');
      // Landed despite an auto-mail header — worth showing so a released or
      // relay-stamped reply is distinguishable from a clean one.
      if (autoLoop) tags.push(`auto_loop_override:${autoLoop.tag}`);
      await pool.query(
        `UPDATE inbound_email_queue
            SET status = 'matched',
                matched_ticket_id = $1,
                matched_at = NOW(),
                reject_reason = $2
          WHERE id = $3`,
        [autoReply.ticket.id, tags.length ? tags.join(' ') : null, queueRowId]
      );

      // OOO bounce: comment lands muted, status untouched, NO fanout.
      // Anything else fires the normal follower notification path.
      if (!autoReply.oooSuppressed) {
        fanoutNewComment(pool, {
          ticket: autoReply.ticket,
          comment: autoReply.cleanedBody || '',
          commentId: autoReply.commentId,
          actorId: autoReply.actorUserId || null,
          actorName: autoReply.actorLabel || (autoReply.senderKind === 'user' ? 'Staff' : 'Vendor'),
        }).catch(err => console.error('reply notification failed:', err.message));
      }

      return res.status(201).json({
        ok: true, id: queueRowId,
        kind: autoReply.oooSuppressed ? 'ooo_suppressed' : 'replied',
        ticket_id: autoReply.ticket.id,
        ticket_ref: autoReply.ticket.internal_ref,
        reopen: autoReply.reopen,
        ooo_suppressed: !!autoReply.oooSuppressed,
      });
    }

    // 2b. Soft loop that the reply path declined. An autoresponder or bulk
    //     blast has no business spawning a new ticket, so it stops here
    //     rather than falling through to auto-create. The reason carries
    //     both the header and why the reply path passed on it.
    if (autoLoop?.kind === 'soft') {
      const why = autoReply?.reason ? `${autoLoop.tag}/${autoReply.reason}` : autoLoop.tag;
      await pool.query(
        `UPDATE inbound_email_queue
            SET status = 'discarded', matched_at = NOW(), reject_reason = $1
          WHERE id = $2`,
        [`auto_loop:${why}`, queueRowId]
      );
      return res.status(202).json({ ok: true, id: queueRowId, dropped: 'auto_loop', tag: autoLoop.tag });
    }

    // 2c. Reply path declined. Fall through to auto-create — either no
    //     ref was present, the ref pointed at a stale/missing ticket, or
    //     the sender has no claim on the ticket. Failures fall further
    //     through to leave the row as 'unmatched' for admin attention.
    let autoResult = null;
    try {
      autoResult = await inboundProcessor.tryAutoCreate({
        subject,
        body,
        fromAddress: String(from).toLowerCase().trim(),
        ccAddresses: ccList,
        attachments,
        queueRowId,
        emailBackendAccountId: email_backend_account_id || null,
      });
    } catch (e) {
      console.error('auto-create attempt failed:', e);
      autoResult = { ok: false, reason: `error:${e.message}` };
    }

    if (autoResult?.ok) {
      // Mark queue row matched to the new ticket; record any unknown CCs
      // on reject_reason so admins can curate later. Reused-ticket case
      // tags the row so an admin browsing the queue knows the email
      // attached to an existing thread instead of opening a new one.
      const noteParts = [];
      if (autoResult.kind === 'reused') noteParts.push(`reused:${autoResult.ticket.internal_ref}`);
      if (autoResult.unknownCcs?.length) noteParts.push(`unknown_cc:${autoResult.unknownCcs.join(',')}`);
      const note = noteParts.length ? noteParts.join(' ') : null;
      await pool.query(
        `UPDATE inbound_email_queue
            SET status = 'matched',
                matched_ticket_id = $1,
                matched_at = NOW(),
                reject_reason = $2
          WHERE id = $3`,
        [autoResult.ticket.id, note, queueRowId]
      );
      // Confirmation goes ONLY to the originator — not the CCs.
      inboundProcessor.sendCreationConfirmation({
        submitter: autoResult.submitter,
        ticket: autoResult.ticket,
        project: autoResult.project,
      }).catch(err => console.error('creation confirmation failed:', err.message));

      return res.status(201).json({
        ok: true, id: queueRowId,
        kind: autoResult.kind,
        ticket_id: autoResult.ticket.id,
        ticket_ref: autoResult.ticket.internal_ref,
        attached_contacts: autoResult.attachedContactIds,
        unknown_ccs: autoResult.unknownCcs,
      });
    }

    // Auto-create declined or unparseable. If a #PREFIX was present but
    // failed (project not found / sender unauthorised), surface that to
    // the admin via reject_reason so they know why it didn't auto-land.
    if (autoResult && autoResult.reason && autoResult.reason !== 'no_prefix') {
      await pool.query(
        `UPDATE inbound_email_queue SET reject_reason = $1 WHERE id = $2`,
        [autoResult.reason, queueRowId]
      );
    }

    // If neither auto-flow attached the row, persist whichever reason
    // we have so the admin queue isn't a blank-reason mystery. Prefer
    // the auto-reply reason when a candidate_ref was present — that's
    // the more relevant path for vendor-thread replies.
    const fallbackReason = (autoReply?.reason && autoReply.reason !== 'no_ref')
      ? autoReply.reason
      : (autoResult?.reason && autoResult.reason !== 'no_prefix' ? autoResult.reason : null);
    if (fallbackReason) {
      await pool.query(
        `UPDATE inbound_email_queue SET reject_reason = COALESCE(reject_reason, $1) WHERE id = $2`,
        [fallbackReason, queueRowId]
      );
    }

    res.status(201).json({
      ok: true, id: queueRowId,
      candidate_ref: result.rows[0].candidate_ticket_ref,
      auto_create: autoResult?.reason || 'no_prefix',
      auto_reply: autoReply?.reason || null,
    });
  } catch (err) {
    console.error('inbound webhook error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /api/inbound — admin list (default: unmatched only)
router.get('/', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const status = req.query.status || 'unmatched';
    const r = await pool.query(`
      SELECT q.id, q.received_at, q.source, q.from_addr, q.from_name, q.to_addr,
             q.subject, q.subject_enc, q.candidate_ticket_ref, q.status,
             q.matched_ticket_id, q.matched_at, q.reject_reason,
             c.id AS contact_id, c.name AS contact_name, c.name_enc AS contact_name_enc,
             c.company_id, co.name AS company_name, co.name_enc AS company_name_enc,
             t.internal_ref AS matched_ticket_ref, t.title AS matched_ticket_title,
             t.title_enc AS matched_ticket_title_enc
        FROM inbound_email_queue q
        LEFT JOIN contacts c ON q.from_addr_blind_idx = c.email_blind_idx AND c.is_active = TRUE
        LEFT JOIN companies co ON c.company_id = co.id
        LEFT JOIN tickets t ON q.matched_ticket_id = t.id
       WHERE q.status = $1
       ORDER BY q.received_at DESC
       LIMIT 200
    `, [status]);
    await decryptRows('inbound_email_queue', r.rows, {
      aliases: {
        contact_name: 'contacts.name',
        company_name: 'companies.name',
        matched_ticket_title: 'tickets.title',
      },
    });
    res.json(r.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/inbound/:id — admin preview (decrypted)
router.get('/:id', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const r = await pool.query(`SELECT * FROM inbound_email_queue WHERE id = $1`, [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Not found' });
    await decryptRow('inbound_email_queue', r.rows[0]);

    // Suggest a contact match if the sender HMAC corresponds to one.
    let suggestedContact = null;
    if (r.rows[0].from_addr_blind_idx) {
      const c = await pool.query(`
        SELECT c.*, co.id AS company_id, co.name AS company_name, co.name_enc AS company_name_enc
          FROM contacts c
          JOIN companies co ON co.id = c.company_id
         WHERE c.email_blind_idx = $1 AND c.is_active = TRUE
         LIMIT 1
      `, [r.rows[0].from_addr_blind_idx]);
      if (c.rows[0]) {
        await decryptRow('contacts', c.rows[0], { aliases: { company_name: 'companies.name' } });
        suggestedContact = c.rows[0];
      }
    }

    // Only unmatched rows need routing help. Best-effort: a failed lookup
    // never blocks the preview.
    let unblockCandidates = [];
    if (r.rows[0].status === 'unmatched') {
      try {
        const { findUnblockCandidates } = require('../services/inboundHints');
        unblockCandidates = await findUnblockCandidates({
          message: r.rows[0],
          contactId: suggestedContact?.id || null,
        });
      } catch (err) {
        console.warn('inbound unblock hint failed:', err.message);
      }
    }

    res.json({
      message: r.rows[0],
      suggested_contact: suggestedContact,
      unblock_candidates: unblockCandidates,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// POST /api/inbound/:id/match — turn an unmatched message into a comment
router.post('/:id/match', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const { ticket_id, ticket_ref, contact_id } = req.body || {};
    if (!ticket_id && !ticket_ref) {
      return res.status(400).json({ error: 'ticket_id or ticket_ref required' });
    }

    const queue = await pool.query(`SELECT * FROM inbound_email_queue WHERE id = $1`, [req.params.id]);
    if (!queue.rows[0]) return res.status(404).json({ error: 'Not found' });
    if (queue.rows[0].status !== 'unmatched') {
      return res.status(409).json({ error: `Already ${queue.rows[0].status}` });
    }

    const ticket = ticket_id
      ? await pool.query(
          `SELECT id, internal_ref, title, title_enc, auto_mute_vendor_replies FROM tickets WHERE id = $1`,
          [Number(ticket_id)]
        )
      : await pool.query(
          `SELECT id, internal_ref, title, title_enc, auto_mute_vendor_replies FROM tickets WHERE internal_ref ILIKE $1`,
          [String(ticket_ref).trim()]
        );
    if (!ticket.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    const resolvedTicketId = ticket.rows[0].id;
    await decryptRow('tickets', ticket.rows[0]);
    // Ticket-level mute does NOT block the match — the comment still
    // lands in the thread so nothing is lost in a separate bucket. It
    // arrives with is_muted=TRUE; the UI collapses muted comments and
    // Admin/Manager can un-mute the ones they consider relevant.
    const muteByDefault = !!ticket.rows[0].auto_mute_vendor_replies;

    await decryptRow('inbound_email_queue', queue.rows[0]);
    const queueRow = queue.rows[0];

    // Insert as a vendor-visible comment under the matched ticket.
    const attribution = queueRow.from_name
      ? `${queueRow.from_name} <${queueRow.from_addr}>`
      : queueRow.from_addr;
    const commentBody =
      `[from ${attribution}` +
      (queueRow.subject ? ` — “${queueRow.subject}”` : '') + ']\n\n' +
      (queueRow.body || '');

    const patch = await buildWritePatch(pool, 'comments', { body: commentBody });
    const cols = ['ticket_id', 'user_id', 'is_external_visible', 'is_internal',
      'is_muted', 'vendor_contact_id', 'source_inbound_email_id', ...patch.cols];
    const values = [
      resolvedTicketId, null, true, false,
      muteByDefault,
      contact_id ? Number(contact_id) : null,
      queueRow.id,
      ...patch.values,
    ];
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
    const ins = await pool.query(
      `INSERT INTO comments (${cols.join(', ')}) VALUES (${placeholders}) RETURNING id`,
      values
    );

    await pool.query(
      `UPDATE inbound_email_queue
          SET status = 'matched',
              matched_ticket_id = $1,
              matched_contact_id = $2,
              matched_at = NOW(),
              matched_by_user_id = $3
        WHERE id = $4`,
      [resolvedTicketId, contact_id ? Number(contact_id) : null, req.session.user.id, queueRow.id]
    );
    await pool.query(`UPDATE tickets SET updated_at = NOW() WHERE id = $1`, [resolvedTicketId]);

    // If the manual reviewer is matching a reply onto a ticket sitting
    // in awaiting_input, transition it back to in_progress automatically.
    let resumed = null;
    try {
      const { applyReplyToWaitingTicket } = require('../services/autoResolve');
      resumed = await applyReplyToWaitingTicket({ ticketId: resolvedTicketId, actorUserId: req.session.user.id });
    } catch (e) {
      console.error('awaiting_input auto-resume (manual match) failed:', e.message);
    }

    res.status(201).json({
      ok: true, comment_id: ins.rows[0].id, muted: muteByDefault,
      resumed_to: resumed?.resumed ? resumed.toStatus : null,
    });

    // Followers only get pinged for non-muted comments — the whole point
    // of muting at the ticket level is to silence the noise.
    if (!muteByDefault) {
      fanoutNewComment(pool, {
        ticket: ticket.rows[0],
        comment: commentBody,
        commentId: ins.rows[0].id,
        actorId: req.session.user.id,
        actorName: queueRow.from_name || queueRow.from_addr,
      }).catch(() => {});
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/inbound/:id/discard — admin marks a queue row as not-applicable
router.post('/:id/discard', requireAuth, requireRole('Admin', 'Manager'), async (req, res) => {
  try {
    const reason = (req.body?.reason === 'spam') ? 'spam' : 'discarded';
    const r = await pool.query(
      `UPDATE inbound_email_queue
          SET status = $1, matched_by_user_id = $2, matched_at = NOW()
        WHERE id = $3 AND status = 'unmatched'
        RETURNING *`,
      [reason, req.session.user.id, req.params.id]
    );
    if (!r.rows[0]) return res.status(409).json({ error: 'Already handled or not found' });
    res.json({ ok: true, status: r.rows[0].status });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

module.exports = router;
