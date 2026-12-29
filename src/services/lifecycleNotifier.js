// src/services/lifecycleNotifier.js
//
// Registrar -> Resolver lifecycle push with persisted delivery state (ANR-003,
// docs/LIFECYCLE_CONTRACT.md).
//
// * kick() is called after a lifecycle change COMMITS. It schedules an
//   immediate delivery pass; it never blocks or fails the registrar request.
// * Each active subscription has a delivered_seq cursor in
//   lifecycle_subscriptions. A pass sends every event after that cursor in
//   signed batches; the resolver answers with the seq it has applied through,
//   contiguously, and THAT becomes the cursor (so a resolver that lost its
//   state rewinds delivery to where it actually is).
// * A failed delivery increments attempts and schedules next_attempt_at with
//   capped exponential backoff. A background interval retries due
//   subscriptions, so delivery survives registrar or resolver restarts.
// * Resolvers also pull the feed (GET /v1/lifecycle/events) to reconcile, so
//   correctness never depends on any single push arriving.
//
// Only machine error codes are persisted (never URLs, bodies or secrets).

'use strict';

const db = require('../db');
const { readFeed, getHeadSeq } = require('./lifecycleFeed');
const sig = require('./lifecycleSignature');

const defaults = Object.freeze({
  intervalMs: 5000,
  timeoutMs: 5000,
  baseBackoffMs: 1000,
  maxBackoffMs: 30000,
  batchSize: 500,
  maxBatchesPerPass: 20,
});

let opts = { ...defaults };
let fetchImpl = (...a) => fetch(...a);
let started = false;
let timer = null;
let running = null;
let again = false;

function backoffMs(attempts) {
  const raw = Math.min(opts.maxBackoffMs, opts.baseBackoffMs * 2 ** Math.min(attempts, 16));
  return Math.round(raw * (0.5 + Math.random() / 2));
}

async function recordFailure(sub, code) {
  await db.execute(
    `UPDATE lifecycle_subscriptions
        SET attempts = attempts + 1, last_attempt_at = NOW(3), last_error = ?,
            next_attempt_at = DATE_ADD(NOW(3), INTERVAL ? MICROSECOND)
      WHERE id = ?`,
    [code, backoffMs(Number(sub.attempts) || 0) * 1000, sub.id],
  );
  return { subscription: sub.name, ok: false, error: code };
}

async function recordSuccess(sub, ack) {
  await db.execute(
    `UPDATE lifecycle_subscriptions
        SET delivered_seq = ?, attempts = 0, next_attempt_at = NULL, last_error = NULL,
            last_attempt_at = NOW(3), last_success_at = NOW(3)
      WHERE id = ?`,
    [ack, sub.id],
  );
}

/** Deliver everything after sub.delivered_seq. Returns a result summary. */
async function deliverTo(sub) {
  const secret = process.env[sub.secret_ref];
  if (typeof secret !== 'string' || secret.length < sig.MIN_SECRET_LENGTH) {
    return recordFailure(sub, 'SECRET_UNAVAILABLE');
  }
  let cursor = Number(sub.delivered_seq) || 0;
  let sent = 0;
  for (let i = 0; i < opts.maxBatchesPerPass; i += 1) {
    const { events, headSeq } = await readFeed({ after: cursor, limit: opts.batchSize });
    if (events.length === 0) break;
    const body = JSON.stringify({ source: 'ant-registrar', subscription: sub.name, after: cursor, headSeq, events });
    let res;
    try {
      res = await fetchImpl(sub.endpoint_url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [sig.SUBSCRIPTION_HEADER]: sub.name,
          [sig.SIGNATURE_HEADER]: sig.sign(secret, sig.PURPOSE_PUSH, body),
        },
        body,
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
    } catch (e) {
      return recordFailure(sub, e && e.name === 'TimeoutError' ? 'TIMEOUT' : 'UNREACHABLE');
    }
    if (!res.ok) return recordFailure(sub, `HTTP_${res.status}`);
    let ack;
    try { ack = Number((await res.json()).appliedThroughSeq); } catch { ack = NaN; }
    const last = events[events.length - 1].seq;
    // An ack may exceed this batch (the resolver also pulls) but never the head.
    if (!Number.isSafeInteger(ack) || ack < 0 || ack > headSeq) return recordFailure(sub, 'ACK_INVALID');
    await recordSuccess(sub, ack);
    sent += events.length;
    // The resolver could not apply contiguously past `ack` (it has a gap
    // below this batch, e.g. after losing state): resume from its cursor on
    // the next pass rather than looping now.
    if (ack < last) { cursor = ack; break; }
    cursor = ack;
    if (cursor >= headSeq) break;
  }
  return { subscription: sub.name, ok: true, deliveredSeq: cursor, sent };
}

/** One pass over every active, due subscription that is behind the head. */
async function deliverDue() {
  const head = await getHeadSeq();
  const [subs] = await db.getPool().query(
    `SELECT id, name, endpoint_url, secret_ref, delivered_seq, attempts
       FROM lifecycle_subscriptions
      WHERE status = 'active' AND (next_attempt_at IS NULL OR next_attempt_at <= NOW(3))
      ORDER BY id`,
  );
  const results = [];
  for (const sub of subs) {
    if (Number(sub.delivered_seq) >= head) continue;
    try {
      results.push(await deliverTo(sub));
    } catch (e) {
      results.push({ subscription: sub.name, ok: false, error: e.code || 'DELIVERY_ERROR' });
    }
  }
  return results;
}

/** Coalesced pass: concurrent kicks while a pass runs trigger one more pass. */
function runPass() {
  if (running) { again = true; return running; }
  running = (async () => {
    try {
      do {
        again = false;
        try { await deliverDue(); } catch (e) {
          console.error(`[lifecycle-notifier] pass failed: ${e.code || e.message}`);
        }
      } while (again);
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Called after a lifecycle change commits. No-op unless start() ran. */
function kick() {
  if (!started) return;
  setImmediate(runPass);
}

function start(overrides = {}) {
  configure(overrides);
  if (started) return;
  started = true;
  timer = setInterval(runPass, opts.intervalMs);
  timer.unref();
  setImmediate(runPass);
}

async function stop() {
  started = false;
  if (timer) clearInterval(timer);
  timer = null;
  if (running) await running;
}

function configure(overrides = {}) {
  const { fetch: f, ...rest } = overrides;
  opts = { ...opts, ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v != null)) };
  if (f) fetchImpl = f;
}

function idle() { return running || Promise.resolve(); }

module.exports = { kick, start, stop, configure, deliverDue, runPass, idle, backoffMs, defaults };
