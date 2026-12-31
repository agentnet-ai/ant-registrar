// src/routes/lifecycle.js
//
// GET /v1/lifecycle/events?after=<seq>&limit=<n>
//
// Authoritative lifecycle feed for subscribed resolvers (ANR-003,
// docs/LIFECYCLE_CONTRACT.md). Resolvers pull it to reconcile missed pushes,
// to recover after a restart or disconnection, and to rebuild from 0.
//
// Authenticated: the caller names its subscription and signs the canonical
// request (lifecycleSignature, purpose lifecycle-feed). The feed enumerates
// every node of every owner, so it is not public even though each event
// carries only public lifecycle facts (no actor, no free-text reason).

'use strict';

const { Router } = require('express');
const db = require('../db');
const sig = require('../services/lifecycleSignature');
const { readFeed, MAX_PAGE } = require('../services/lifecycleFeed');
const { sendMappedError } = require('../utils/httpErrorMap');

const router = Router();

const PURPOSE_FEED_RESPONSE = 'lifecycle-feed-response';
const INT_RE = /^\d{1,15}$/;
const denied = (res) => res.status(401).json({ error: 'lifecycle feed authentication failed', code: 'LIFECYCLE_AUTH_FAILED' });

router.get('/events', async (req, res) => {
  try {
    const afterRaw = req.query.after === undefined ? '0' : String(req.query.after);
    const limitRaw = req.query.limit === undefined ? String(MAX_PAGE) : String(req.query.limit);
    if (!INT_RE.test(afterRaw) || !INT_RE.test(limitRaw)) {
      return res.status(400).json({ error: 'after and limit must be non-negative integers', code: 'INVALID_REQUEST' });
    }
    const after = Number(afterRaw);
    const limit = Math.min(MAX_PAGE, Math.max(1, Number(limitRaw)));

    const name = String(req.get(sig.SUBSCRIPTION_HEADER) || '');
    if (!name || name.length > 64) return denied(res);
    const [subs] = await db.execute(
      "SELECT id, secret_ref FROM lifecycle_subscriptions WHERE name = ? AND status = 'active' LIMIT 1",
      [name],
    );
    if (!subs || subs.length === 0) return denied(res);
    const verdict = sig.verify(
      process.env[subs[0].secret_ref],
      sig.PURPOSE_FEED,
      sig.feedMessage(name, afterRaw, limitRaw),
      req.get(sig.SIGNATURE_HEADER),
    );
    if (!verdict.ok) return denied(res);

    const { events, headSeq } = await readFeed({ after, limit });
    db.execute('UPDATE lifecycle_subscriptions SET last_pull_at = NOW(3) WHERE id = ?', [subs[0].id]).catch(() => {});
    const nextAfter = events.length ? events[events.length - 1].seq : after;
    // Signed over the request's own signature, so an answer can neither be forged
    // nor be an earlier one replayed to hide a later suspension.
    const body = JSON.stringify({ after, headSeq, nextAfter, caughtUp: nextAfter >= headSeq, events });
    res.set(sig.SIGNATURE_HEADER, sig.sign(process.env[subs[0].secret_ref], PURPOSE_FEED_RESPONSE, `${req.get(sig.SIGNATURE_HEADER)}:${body}`));
    return res.type('application/json').send(body);
  } catch (err) {
    return sendMappedError(res, err);
  }
});

module.exports = router;
