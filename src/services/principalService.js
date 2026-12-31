// src/services/principalService.js
//
// Governance of a principal's authority (ANR-006, docs/REGISTRATION_CONTRACT.md):
//   * status: active <-> suspended -> retired. Published on the lifecycle feed
//     in the same transaction, so resolvers stop honoring every scope of the
//     principal without any Node being revoked.
//   * approval keys: revocation is terminal. A revoked key approves nothing
//     new; scopes it approved earlier are not affected.
//
// Who may do it: a principal may suspend ITSELF with its own registrar key
// (which can already revoke all of its Nodes). Only an operator can suspend
// another principal, reinstate or retire one (scripts/principal.js; there is
// no HTTP route). Revoking an approval key needs the owner's registrar key AND
// the signature of an active approval key of the same principal.
//
// Every change is an append-only audit_log row whose node_id is the principal id.

'use strict';

const db = require('../db');
const { appendEvent, getNodeAuditLog } = require('./auditService');
const { appendLifecycleEvent } = require('./lifecycleFeed');
const { normalizeReason } = require('./lifecycle');
const { withTransaction } = require('./nodeService');
const { verifyRecordSignature } = require('../mvrs/scopeAuthority');
const notifier = require('./lifecycleNotifier');

const EVENT_PRINCIPAL_STATE = 'PRINCIPAL_STATE';
const EVENT_KEY_REVOKED = 'APPROVAL_KEY_REVOKED';
const LIFECYCLE_STATE = Object.freeze({ active: 'Active', suspended: 'Inactive', retired: 'Retired' });
const ALLOWED = Object.freeze({ active: ['suspended', 'retired'], suspended: ['active', 'retired'], retired: [] });

const fail = (code, message) => Object.assign(new Error(message), { code });

/** Lock one owner row for the rest of the transaction. */
async function lockOwner(conn, ownerId) {
  const [rows] = await conn.execute('SELECT owner_id, owner_principal_id, status, principal_version FROM owners WHERE owner_id = ? FOR UPDATE', [ownerId]);
  if (!rows.length) throw fail('OWNER_NOT_FOUND', 'Owner not found');
  return rows[0];
}

/** Write the status `status` of a locked owner and publish it on the feed. */
async function publishStatus(conn, owner, status, { actor, reasonCode, reason = null }) {
  const version = Number(owner.principal_version) + 1;
  const priorState = Number(owner.principal_version) === 0 ? null : LIFECYCLE_STATE[owner.status];
  const state = LIFECYCLE_STATE[status];
  await conn.execute('UPDATE owners SET status = ?, principal_version = ? WHERE owner_id = ?', [status, version, owner.owner_id]);
  await appendEvent(conn, { nodeId: owner.owner_principal_id, eventType: EVENT_PRINCIPAL_STATE, ownerId: owner.owner_id, actor, priorState, newState: state, reasonCode, reason });
  await appendLifecycleEvent(conn, { nodeId: owner.owner_principal_id, ownerId: owner.owner_id, eventType: EVENT_PRINCIPAL_STATE, priorState, state, version, reasonCode });
  return version;
}

/** Put a principal the feed has never described on it (at registration). */
async function ensurePublished(conn, owner, actor) {
  if (Number(owner.principal_version) === 0) await publishStatus(conn, owner, owner.status, { actor, reasonCode: 'principal_registered' });
}

async function setPrincipalStatus({ ownerId, status, actor, reasonCode, reason }) {
  if (!LIFECYCLE_STATE[status]) throw fail('INVALID_STATE', 'status must be active, suspended or retired');
  const why = normalizeReason(reasonCode, reason);
  const result = await withTransaction(async (conn) => {
    const owner = await lockOwner(conn, ownerId);
    if (!ALLOWED[owner.status].includes(status)) throw fail('INVALID_TRANSITION', `cannot change a principal from ${owner.status} to ${status}`);
    const version = await publishStatus(conn, owner, status, { actor, ...why });
    return { principalId: owner.owner_principal_id, priorStatus: owner.status, status, version, reasonCode: why.reasonCode };
  });
  notifier.kick(); // after COMMIT
  return result;
}

/**
 * Revoke one representative approval key.
 *   authorize(keys)  throws unless the caller may revoke it; `keys` are the
 *                    principal's active approval keys, read under the lock
 */
async function revokeApprovalKey({ ownerId, keyId, actor, reasonCode, reason, evidence, authorize = () => {} }) {
  const why = normalizeReason(reasonCode, reason);
  return withTransaction(async (conn) => {
    const owner = await lockOwner(conn, ownerId); // serializes with agent registration
    const [keys] = await conn.execute(
      "SELECT id, key_id, holder_id, public_key_x, status FROM registration_keys WHERE principal_id = ? AND holder_type = 'representative' ORDER BY id",
      [owner.owner_principal_id],
    );
    const active = keys.filter((k) => k.status === 'active');
    const key = keys.find((k) => k.key_id === keyId);
    if (!key) throw fail('APPROVAL_KEY_NOT_FOUND', 'no such approval key of this principal');
    if (key.status === 'revoked') return { keyId, status: 'revoked', alreadyRevoked: true, activeKeysRemaining: active.length };
    authorize(active);
    await conn.execute("UPDATE registration_keys SET status = 'revoked', revoked_at = NOW(3) WHERE id = ? AND status = 'active'", [key.id]);
    await appendEvent(conn, {
      nodeId: owner.owner_principal_id, eventType: EVENT_KEY_REVOKED, ownerId: owner.owner_id, actor, priorState: 'active', newState: 'revoked', ...why,
      payload: { keyId, representativeId: key.holder_id, ...(evidence ? { evidence } : {}) },
    });
    return { keyId, status: 'revoked', alreadyRevoked: false, activeKeysRemaining: active.length - 1 };
  });
}

/** An `authorize` for revokeApprovalKey: `request` is signed by an active approval key. */
const signedByActiveKey = (request, signature) => (active) => {
  const signer = active.find((k) => signature && k.key_id === signature.keyId);
  if (!signer || !verifyRecordSignature(request, signature, { x: signer.public_key_x })) {
    throw fail('REPRESENTATIVE_APPROVAL_INVALID', 'the revocation is not signed by an active approval key of this principal');
  }
};

/** Owner view: approval keys and the governance history of the principal. */
async function principalGovernance(auth) {
  const [keys] = await db.execute(
    "SELECT key_id, holder_id, status, created_at, revoked_at FROM registration_keys WHERE principal_id = ? AND holder_type = 'representative' ORDER BY id",
    [auth.ownerPrincipalId],
  );
  const iso = (v) => (v == null ? null : new Date(v).toISOString());
  return {
    principalId: auth.ownerPrincipalId,
    status: auth.ownerStatus,
    approvalKeys: keys.map((k) => ({ keyId: k.key_id, representativeId: k.holder_id, status: k.status, registeredAt: iso(k.created_at), revokedAt: iso(k.revoked_at) })),
    events: await getNodeAuditLog(auth.ownerPrincipalId, 200),
  };
}

module.exports = { lockOwner, ensurePublished, setPrincipalStatus, revokeApprovalKey, signedByActiveKey, principalGovernance };
