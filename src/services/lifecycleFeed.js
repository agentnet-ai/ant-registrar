// src/services/lifecycleFeed.js
//
// Authoritative lifecycle feed (ANR-003, docs/LIFECYCLE_CONTRACT.md).
//
// Every lifecycle fact (issuance, transition, revocation) is appended to
// lifecycle_events in the SAME transaction as the node change, so the feed can
// never disagree with the nodes table.
//
// feed_seq is gapless and commit-ordered: it is allocated by locking the single
// lifecycle_feed_head row (SELECT ... FOR UPDATE) inside the mutating
// transaction. A second writer blocks on that row until the first commits or
// rolls back, so a reader that sees seq N has already been able to see every
// seq < N, and a rolled-back transaction consumes no number. Lock order is
// always owner row -> node row -> head row, so writers cannot deadlock on it.

'use strict';

const db = require('../db');

// PRINCIPAL_STATE (ANR-006): the subject (nodeId) is an owner principal id, not a
// node. AGENT_LEDGER (ANR-007): the subject is an agent id and ledgerId its only
// valid execution ledger, null when none is. A consumer that does not know a type
// keeps a harmless row for it.
const EVENT_TYPES = Object.freeze(['ISSUED', 'STATE_CHANGE', 'REVOKED', 'SNAPSHOT', 'PRINCIPAL_STATE', 'AGENT_LEDGER']);
const MAX_PAGE = 500;

const fail = (code, message) => Object.assign(new Error(message), { code });

/**
 * Append one lifecycle fact using `conn` (inside the caller's transaction).
 * Returns the allocated feed_seq.
 */
async function appendLifecycleEvent(conn, { nodeId, ownerId, eventType, priorState = null, state, version, reasonCode = null, ledgerId = null }) {
  if (!EVENT_TYPES.includes(eventType)) throw fail('LIFECYCLE_EVENT_INVALID', `unknown lifecycle event type ${eventType}`);
  if (!Number.isInteger(version) || version < 1) throw fail('LIFECYCLE_EVENT_INVALID', 'lifecycle version must be a positive integer');

  const [head] = await conn.execute('SELECT last_seq FROM lifecycle_feed_head WHERE id = 1 FOR UPDATE');
  if (!head || head.length === 0) {
    throw fail('LIFECYCLE_FEED_UNINITIALIZED', 'lifecycle feed is not initialized (run migration 006)');
  }
  const seq = Number(head[0].last_seq) + 1;
  await conn.execute(
    `INSERT INTO lifecycle_events
       (feed_seq, node_id, owner_id, event_type, prior_state, lifecycle_state, lifecycle_version, reason_code, ledger_id, changed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
    [seq, nodeId, ownerId, eventType, priorState, state, version, reasonCode, ledgerId],
  );
  await conn.execute('UPDATE lifecycle_feed_head SET last_seq = ? WHERE id = 1', [seq]);
  return seq;
}

const toIso = (v) => (v == null ? null : new Date(v).toISOString());

/** Public wire shape of one event (no actor or free-text reason). */
function toWireEvent(row) {
  return {
    seq: Number(row.feed_seq),
    nodeId: row.node_id,
    ownerId: row.owner_id == null ? null : Number(row.owner_id),
    // Canonical owner identity (ANR-004). Joined at read time: a principal is
    // immutable (migration 007), so the join is exact for historical events.
    ownerPrincipalId: row.owner_principal_id || null,
    eventType: row.event_type,
    priorState: row.prior_state || null,
    state: row.lifecycle_state,
    version: Number(row.lifecycle_version),
    reasonCode: row.reason_code || null,
    ...(row.event_type === 'AGENT_LEDGER' ? { ledgerId: row.ledger_id || null } : {}),
    changedAt: toIso(row.changed_at),
  };
}

async function getHeadSeq(executor = db) {
  const [rows] = await executor.execute('SELECT last_seq FROM lifecycle_feed_head WHERE id = 1');
  return rows && rows.length ? Number(rows[0].last_seq) : 0;
}

/**
 * Events with feed_seq > after, ascending. Returns { events, headSeq }.
 * headSeq is read FIRST, so every returned event has seq <= headSeq and a
 * consumer that has applied through headSeq is provably caught up as of the
 * moment of the read.
 */
async function readFeed({ after = 0, limit = MAX_PAGE } = {}) {
  const from = Math.max(0, Math.floor(Number(after) || 0));
  const size = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number(limit) || MAX_PAGE)));
  const headSeq = await getHeadSeq();
  const [rows] = await db.getPool().query(
    `SELECT e.feed_seq, e.node_id, e.owner_id, o.owner_principal_id, e.event_type, e.prior_state,
            e.lifecycle_state, e.lifecycle_version, e.reason_code, e.ledger_id, e.changed_at
       FROM lifecycle_events e
       LEFT JOIN owners o ON o.owner_id = e.owner_id
      WHERE e.feed_seq > ? AND e.feed_seq <= ?
      ORDER BY e.feed_seq ASC
      LIMIT ?`,
    [from, headSeq, size],
  );
  return { events: rows.map(toWireEvent), headSeq };
}

module.exports = { EVENT_TYPES, MAX_PAGE, appendLifecycleEvent, readFeed, getHeadSeq, toWireEvent };
