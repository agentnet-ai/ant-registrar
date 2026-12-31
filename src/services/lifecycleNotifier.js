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
// * Subscriptions are served independently: one that hangs or fails does not
//   delay a suspension on its way to the others.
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
  hedgeMs: 500,
  baseBackoffMs: 1000,
  maxBackoffMs: 30000,
  batchSize: 500,
  maxBatchesPerPass: 20,
});

let opts = { ...defaults };
let fetchImpl = (...a) => fetch(...a);
let started = false;
let timer = null;
const passes = new Set();
const busy = new Map(); // subscription id -> did something arrive during its delivery

function backoffMs(attempts) {
  const raw = Math.min(opts.maxBackoffMs, opts.baseBackoffMs * 2 ** Math.min(attempts, 16));
  return Math.round(raw * (0.5 + Math.random() / 2));
}

async function recordFailure(sub, code) {
  const delay = backoffMs(Number(sub.attempts) || 0);
  // When it is due, not at the next interval: a suspension may be waiting.
  if (started) setTimeout(() => { if (started) runPass(); }, delay + 5).unref();
  await db.execute(
    `UPDATE lifecycle_subscriptions
        SET attempts = attempts + 1, last_attempt_at = NOW(3), last_error = ?,
            next_attempt_at = DATE_ADD(NOW(3), INTERVAL ? MICROSECOND)
      WHERE id = ?`,
    [code, delay * 1000, sub.id],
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

/**
 * POST one batch. A request sent into a dead connection hangs until its timeout,
 * and with it every later event for that resolver, so it is sent again (on another
 * connection) after hedgeMs, then after twice that, and so on. The first outcome
 * counts; receiving a batch twice is harmless.
 */
async function post(url, headers, body) {
  const controller = new AbortController();
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      const deadline = AbortSignal.timeout(opts.timeoutMs);
      deadline.addEventListener('abort', () => reject(deadline.reason), { once: true });
      const send = (wait) => {
        fetchImpl(url, { method: 'POST', headers, body, signal: controller.signal })
          .then(async (res) => resolve({ ok: res.ok, status: res.status, text: await res.text() })).catch(reject);
        timer = setTimeout(send, wait, wait * 2);
      };
      send(opts.hedgeMs);
    });
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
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
      res = await post(sub.endpoint_url, {
        'content-type': 'application/json',
        [sig.SUBSCRIPTION_HEADER]: sub.name,
        [sig.SIGNATURE_HEADER]: sig.sign(secret, sig.PURPOSE_PUSH, body),
      }, body);
    } catch (e) {
      return recordFailure(sub, e && e.name === 'TimeoutError' ? 'TIMEOUT' : 'UNREACHABLE');
    }
    if (!res.ok) return recordFailure(sub, `HTTP_${res.status}`);
    let ack;
    try { ack = Number(JSON.parse(res.text).appliedThroughSeq); } catch { ack = NaN; }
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
  const due = subs.filter((sub) => Number(sub.delivered_seq) < head);
  return (await Promise.all(due.map(deliverAlone))).filter(Boolean);
}

/** One delivery at a time per subscription; an event arriving meanwhile is sent right after. */
async function deliverAlone(sub) {
  if (busy.has(sub.id)) { busy.set(sub.id, true); return null; }
  busy.set(sub.id, false);
  let result;
  try {
    result = await deliverTo(sub);
  } catch (e) {
    result = { subscription: sub.name, ok: false, error: e.code || 'DELIVERY_ERROR' };
  }
  const again = busy.get(sub.id);
  busy.delete(sub.id);
  if (again && result.ok) runPass();
  return result;
}

/** Passes may overlap: a resolver that hangs must not delay the others. */
function runPass() {
  const pass = deliverDue().catch((e) => { console.error(`[lifecycle-notifier] pass failed: ${e.code || e.message}`); }).finally(() => { passes.delete(pass); });
  passes.add(pass);
  return pass;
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
  await idle();
}

function configure(overrides = {}) {
  const { fetch: f, ...rest } = overrides;
  opts = { ...opts, ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v != null)) };
  if (f) fetchImpl = f;
}

async function idle() { while (passes.size) await Promise.all(passes); }

module.exports = { kick, start, stop, configure, deliverDue, runPass, idle, backoffMs, defaults };
