// src/services/auditService.js
//
// Append-only registrar audit log (ANS Core v2.0 §8.7: immutable logs of node
// issuance, lifecycle transitions and revocations, retained for the life of
// the node and accessible for compliance review).
//
// This module can only INSERT and SELECT. There is intentionally no update or
// delete function, and migration 004 makes the database reject UPDATE/DELETE
// on audit_log regardless of caller.
//
// Events are written on the SAME connection/transaction as the change they
// record, so a change can never commit without its audit row (and a failed
// audit write rolls the change back).

'use strict';

const crypto = require('crypto');
const db = require('../db');

const EVENT_ISSUED = 'ISSUED';
const EVENT_STATE_CHANGE = 'STATE_CHANGE';
const EVENT_REVOKED = 'REVOKED';

/**
 * Append one audit event using `conn` (a connection inside the caller's
 * transaction). `actor` is the authenticated authority reference.
 */
async function appendEvent(conn, { nodeId, eventType, ownerId, actor, priorState = null, newState = null, reasonCode = null, reason = null, payload = {} }) {
  if (!actor || !actor.method || !actor.keyId) {
    // Every registrar mutation must name its authority; refuse to write an
    // unattributed event (and so refuse the change it would record).
    const e = new Error('audit event requires an authenticated actor');
    e.code = 'AUDIT_ACTOR_REQUIRED';
    throw e;
  }
  const eventPayload = {
    ...payload,
    nodeId,
    ownerId,
    actor: { type: actor.method, ref: actor.keyId },
    priorState,
    newState,
    reasonCode,
    reason,
  };
  await conn.execute(
    `INSERT INTO audit_log
       (id, node_id, event_type, event_payload, timestamp,
        owner_id, actor_type, actor_ref, prior_state, new_state, reason_code, reason)
     VALUES (?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?, ?, ?)`,
    [
      crypto.randomUUID(), nodeId, eventType, JSON.stringify(eventPayload),
      ownerId, actor.method, actor.keyId, priorState, newState, reasonCode, reason,
    ],
  );
}

/** Newest first. Legacy (pre-004) rows have null structured fields. */
async function getNodeAuditLog(nodeId, limit = 50) {
  const safeLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50;
  const [rows] = await db.execute(
    `SELECT seq, event_type, event_payload, timestamp, owner_id, actor_type, actor_ref,
            prior_state, new_state, reason_code, reason
       FROM audit_log
      WHERE node_id = ?
      ORDER BY seq DESC
      LIMIT ${safeLimit}`,
    [nodeId],
  );

  return rows.map((row) => {
    let payload = {};
    if (row.event_payload != null) {
      payload = typeof row.event_payload === 'string' ? JSON.parse(row.event_payload) : row.event_payload;
    }
    return {
      seq: row.seq != null ? Number(row.seq) : null,
      eventType: row.event_type,
      timestamp: new Date(row.timestamp).toISOString(),
      ownerId: row.owner_id != null ? Number(row.owner_id) : null,
      actor: row.actor_type ? { type: row.actor_type, ref: row.actor_ref } : null,
      priorState: row.prior_state || null,
      newState: row.new_state || null,
      reasonCode: row.reason_code || null,
      reason: row.reason || null,
      payload,
    };
  });
}

/**
 * Public view of an audit event: lifecycle facts only. Omits the acting key id
 * (credential metadata), the free-text reason and the raw payload, which may
 * carry owner-supplied text. For pre-004 events the lifecycle state is taken
 * from the legacy payload when present.
 */
function publicAuditView(event) {
  const legacy = event.payload || {};
  return {
    seq: event.seq,
    eventType: event.eventType,
    timestamp: event.timestamp,
    priorState: event.priorState,
    newState: event.newState || legacy.newState || legacy.state || null,
    reasonCode: event.reasonCode,
  };
}

module.exports = { appendEvent, getNodeAuditLog, publicAuditView, EVENT_ISSUED, EVENT_STATE_CHANGE, EVENT_REVOKED };
