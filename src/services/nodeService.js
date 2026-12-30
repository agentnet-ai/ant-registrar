const { generateNodeId } = require('../utils/idGenerator');
const { appendEvent, EVENT_ISSUED, EVENT_STATE_CHANGE, EVENT_REVOKED } = require('./auditService');
const { normalizeOwnerRef } = require('./ownerService');
const { assertTransition, isState, normalizeReason, STATES } = require('./lifecycle');
const { appendLifecycleEvent } = require('./lifecycleFeed');
const notifier = require('./lifecycleNotifier');
const db = require('../db');

const fail = (code, message) => {
  const e = new Error(message);
  e.code = code;
  return e;
};

const isMissing = (v) => v == null || String(v).trim() === '';

// Run `fn(conn)` in one transaction: every mutation and its audit row commit
// together or not at all.
const withTransaction = async (fn) => {
  const conn = await db.getPool().getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try { await conn.rollback(); } catch { /* original error wins */ }
    throw err;
  } finally {
    conn.release();
  }
};

// Body owner fields are a compatibility ASSERTION, never authorization: if
// present they must name the authenticated owner. An unknown owner is reported
// as a scope mismatch so the response does not reveal which owners exist.
//
// Cross-system callers assert the canonical owner principal
// (`owner_principal_id`, ANR-004). It is compared as an exact identifier and
// never translated through a numeric id. `owner_id` here is this Registrar's
// own numeric key; other components must not send theirs.
const assertOwnerScope = async (auth, ownerRef = {}) => {
  if (!isMissing(ownerRef.ownerPrincipalId)) {
    const asserted = String(ownerRef.ownerPrincipalId).trim().toLowerCase();
    const own = auth.ownerPrincipalId ? String(auth.ownerPrincipalId).toLowerCase() : null;
    if (!own || asserted !== own) {
      throw fail('OWNER_SCOPE_MISMATCH', 'request owner does not match the authenticated registrar key');
    }
  }
  if (isMissing(ownerRef.ownerId) && isMissing(ownerRef.ownerSlug)) return;
  let asserted;
  try {
    asserted = await normalizeOwnerRef(ownerRef);
  } catch (err) {
    if (err.code === 'OWNER_NOT_FOUND' || err.code === 'OWNER_REF_MISMATCH') {
      throw fail('OWNER_SCOPE_MISMATCH', 'request owner does not match the authenticated registrar key');
    }
    throw err;
  }
  if (Number(asserted.ownerId) !== Number(auth.ownerId)) {
    throw fail('OWNER_SCOPE_MISMATCH', 'request owner does not match the authenticated registrar key');
  }
};

const assertOwnerActive = (auth) => {
  if (auth.ownerStatus !== 'active') {
    throw fail('OWNER_NOT_ACTIVE', 'the authenticated owner is not active');
  }
};

/**
 * Issue a new opaque Node for the AUTHENTICATED owner (ANS §8.4-8.5).
 * Node IDs are system-generated UUIDv4; callers cannot supply or influence them.
 */
const issueNode = async (auth, { ownerRef, requestedNodeId } = {}) => {
  if (!isMissing(requestedNodeId)) {
    throw fail('NODE_ID_NOT_ALLOWED', 'node identifiers are system-generated; a caller-supplied node id is not accepted');
  }
  await assertOwnerScope(auth, ownerRef);
  assertOwnerActive(auth);

  const issued = await withTransaction((conn) => issueNodeOn(conn, auth));
  notifier.kick();
  return issued;
};

/**
 * Issue one Node inside the caller's transaction (issueNode, and agent
 * registration, which must create the agent and its Node atomically). The
 * caller has authorized `auth` and calls notifier.kick() after COMMIT.
 */
const issueNodeOn = async (conn, auth) => {
  const nodeId = generateNodeId();
  await conn.execute(
    `INSERT INTO nodes (id, owner_id, state, created_at) VALUES (?, ?, 'Active', NOW())`,
    [nodeId, auth.ownerId],
  );
  await appendEvent(conn, {
    nodeId,
    eventType: EVENT_ISSUED,
    ownerId: auth.ownerId,
    actor: auth,
    priorState: null,
    newState: 'Active',
    payload: { ownerSlug: auth.ownerSlug, state: 'Active' },
  });
  await appendLifecycleEvent(conn, {
    nodeId, ownerId: auth.ownerId, eventType: EVENT_ISSUED, state: 'Active', version: 1,
  });
  return {
    nodeId,
    ownerId: auth.ownerId,
    ownerSlug: auth.ownerSlug,
    ownerPrincipalId: auth.ownerPrincipalId || null,
    state: 'Active',
    lifecycleVersion: 1,
  };
};

/**
 * Governed lifecycle transition (ANS §5.8, §8.6-8.7). Owner-scoped: a node of
 * another owner is reported as not found. Revoked is terminal.
 */
const transitionNode = async (auth, nodeId, { state, reasonCode, reason, ownerRef } = {}) => {
  if (!isState(state)) throw fail('INVALID_STATE', `state must be one of ${STATES.join(', ')}`);
  const why = normalizeReason(reasonCode, reason);
  await assertOwnerScope(auth, ownerRef);

  const result = await withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT id, owner_id, state, lifecycle_version FROM nodes WHERE id = ? AND owner_id = ? FOR UPDATE`,
      [nodeId, auth.ownerId],
    );
    if (rows.length === 0) throw fail('NODE_NOT_FOUND', 'Node not found');
    const priorState = rows[0].state;
    const version = Number(rows[0].lifecycle_version || 1) + 1;

    assertTransition(priorState, state);
    if (state === 'Active') assertOwnerActive(auth);

    // state_reason is publicly readable (GET /nodes/:id), so it holds the
    // machine reason code only; free text stays in the owner-visible audit.
    const [result] = await conn.execute(
      `UPDATE nodes SET state = ?, state_reason = ?, state_changed_at = NOW(), lifecycle_version = ?
        WHERE id = ? AND owner_id = ? AND state = ?`,
      [state, why.reasonCode, version, nodeId, auth.ownerId, priorState],
    );
    if (!result || result.affectedRows !== 1) {
      throw fail('TRANSITION_CONFLICT', 'node state changed concurrently; retry');
    }
    await appendEvent(conn, {
      nodeId,
      eventType: state === 'Revoked' ? EVENT_REVOKED : EVENT_STATE_CHANGE,
      ownerId: auth.ownerId,
      actor: auth,
      priorState,
      newState: state,
      reasonCode: why.reasonCode,
      reason: why.reason,
    });
    await appendLifecycleEvent(conn, {
      nodeId,
      ownerId: auth.ownerId,
      eventType: state === 'Revoked' ? EVENT_REVOKED : EVENT_STATE_CHANGE,
      priorState,
      state,
      version,
      reasonCode: why.reasonCode,
    });
    return { nodeId, priorState, state, reasonCode: why.reasonCode, lifecycleVersion: version };
  });
  // After COMMIT only: a resolver must never learn of a change that could
  // still roll back. Delivery failures are retried by the notifier.
  notifier.kick();
  return result;
};

const getNode = async (nodeId) => {
  const [rows] = await db.execute(
    `SELECT n.id, n.state, n.state_reason, n.created_at, n.state_changed_at, n.lifecycle_version,
            o.owner_slug, o.owner_principal_id
     FROM nodes n
     JOIN owners o ON o.owner_id = n.owner_id
     WHERE n.id = ?`,
    [nodeId],
  );

  if (rows.length === 0) {
    const err = new Error('Node not found');
    err.code = 'NOT_FOUND';
    throw err;
  }

  const row = rows[0];
  return {
    nodeId: row.id,
    ownerSlug: row.owner_slug,
    ownerPrincipalId: row.owner_principal_id || null,
    state: row.state,
    lifecycleVersion: row.lifecycle_version == null ? null : Number(row.lifecycle_version),
    stateReason: row.state_reason || null,
    createdAt: new Date(row.created_at).toISOString(),
    stateChangedAt: row.state_changed_at
      ? new Date(row.state_changed_at).toISOString()
      : null,
  };
};

const getNodeIdentity = async (nodeId) => {
  const [rows] = await db.execute(
    `SELECT n.id, n.owner_id, n.state, n.created_at, n.state_changed_at, n.lifecycle_version,
            o.owner_slug, o.owner_principal_id
     FROM nodes n
     JOIN owners o ON o.owner_id = n.owner_id
     WHERE n.id = ?`,
    [nodeId],
  );

  if (rows.length === 0) {
    const err = new Error('Node not found');
    err.code = 'NODE_NOT_FOUND';
    throw err;
  }

  const row = rows[0];
  return {
    nodeId: row.id,
    ownerId: row.owner_id,
    ownerSlug: row.owner_slug,
    ownerPrincipalId: row.owner_principal_id || null,
    lifecycleState: row.state || null,
    lifecycleVersion: row.lifecycle_version == null ? null : Number(row.lifecycle_version),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: row.state_changed_at
      ? new Date(row.state_changed_at).toISOString()
      : null,
  };
};

const getNodeIdentities = async (nodeIds) => {
  const unique = [...new Set(nodeIds)];
  const placeholders = unique.map(() => '?').join(',');

  const [rows] = await db.getPool().query(
    `SELECT n.id, n.owner_id, n.state, n.created_at, n.state_changed_at, n.lifecycle_version,
            o.owner_slug, o.owner_principal_id
     FROM nodes n
     JOIN owners o ON o.owner_id = n.owner_id
     WHERE n.id IN (${placeholders})`,
    unique,
  );

  const rowMap = new Map();
  for (const row of rows) {
    rowMap.set(row.id, {
      nodeId: row.id,
      ownerId: row.owner_id,
      ownerSlug: row.owner_slug,
      ownerPrincipalId: row.owner_principal_id || null,
      lifecycleState: row.state || null,
      lifecycleVersion: row.lifecycle_version == null ? null : Number(row.lifecycle_version),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: row.state_changed_at
        ? new Date(row.state_changed_at).toISOString()
        : null,
    });
  }

  const seen = new Set();
  const found = [];
  const missing = [];

  for (const id of nodeIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const node = rowMap.get(id);
    if (node) {
      found.push(node);
    } else {
      missing.push(id);
    }
  }

  return { found, missing };
};

module.exports = {
  issueNode, transitionNode, getNode, getNodeIdentity, getNodeIdentities, issueNodeOn, withTransaction, assertOwnerActive,
};
