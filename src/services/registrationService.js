// src/services/registrationService.js
//
// Principal and agent registration (ANR-005, docs/REGISTRATION_CONTRACT.md).
//
// Who proves what:
//   * the owner-bound registrar key says WHICH principal is registering;
//   * every representative approval key signs the principal request, proving
//     possession;
//   * a representative's signature approves each agent, and every execution key
//     signs the same request, binding the agent's credential to it.
//
// The Registrar generates every identifier, builds the MVRS record itself and
// validates it before storing. The agent's Node is issued in the same
// transaction, so neither exists without the other. A repeated identical
// request returns the first result and issues nothing.
//
// Records carry legal names, representatives and FI references. They are
// returned only to the owner's key. Resolvers get agentBinding(): identifiers,
// states and public keys.

'use strict';

const crypto = require('crypto');
const db = require('../db');
const mvrs = require('../mvrs');
const { verifyRecordSignature } = require('../mvrs/scopeAuthority');
const { appendEvent } = require('./auditService');
const { withTransaction, assertOwnerActive, issueNodeOn } = require('./nodeService');
const principals = require('./principalService');
const ledgers = require('./ledgerService');
const notifier = require('./lifecycleNotifier');

const EVENT_AGENT_REGISTERED = 'AGENT_REGISTERED';
const EVENT_PRINCIPAL_REGISTERED = 'PRINCIPAL_REGISTERED';
const REQUEST_MAX_AGE_MS = 15 * 60 * 1000;
const KEY_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;
const KEY_X_RE = /^[A-Za-z0-9_-]{43}$/;

const fail = (code, message, errors) => Object.assign(new Error(message), { code, ...(errors ? { errors } : {}) });
const parseJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Synthetic data only, unless an operator enables more. Nothing by default in production. */
function allowedEnvironments(env = process.env) {
  const set = env.MVRS_ALLOWED_ENVIRONMENTS;
  if (set !== undefined) return set.split(',').map((s) => s.trim()).filter(Boolean);
  return [env.NODE_ENV, env.APP_ENV].some((v) => String(v || '').trim().toLowerCase() === 'production') ? [] : ['synthetic'];
}

function assertRequest(auth, request, type, fields, now) {
  if (!isObject(request) || request.requestType !== type) throw fail('REGISTRATION_INVALID', `registration.requestType must be ${type}`);
  const known = new Set(['requestType', 'requestId', 'environment', 'principalId', 'requestedAt', ...fields]);
  const unknown = Object.keys(request).filter((k) => !known.has(k));
  if (unknown.length) throw fail('REGISTRATION_INVALID', `unknown registration field: ${unknown[0]}`);
  if (typeof request.requestId !== 'string' || !/^[0-9a-f-]{36}$/.test(request.requestId)) throw fail('REGISTRATION_INVALID', 'registration.requestId must be a UUID');
  if (request.principalId !== auth.ownerPrincipalId) throw fail('OWNER_SCOPE_MISMATCH', 'registration.principalId is not the authenticated key owner\'s principal');
  if (!allowedEnvironments().includes(request.environment)) throw fail('ENVIRONMENT_NOT_ALLOWED', `environment ${JSON.stringify(request.environment)} is not accepted by this Registrar`);
  const at = Date.parse(request.requestedAt);
  if (Number.isNaN(at) || Math.abs(now - at) > REQUEST_MAX_AGE_MS) throw fail('REGISTRATION_EXPIRED', 'registration.requestedAt is missing or outside the 15 minute window');
}

function assertRecord(record) {
  const res = mvrs.validateRecord(record);
  if (!res.valid) throw fail('REGISTRATION_INVALID', `the ${record.recordType} registration does not satisfy MVRS v0.1`, res.errors.slice(0, 20));
  if (record.environment === 'synthetic' && mvrs.syntheticMarking([record]).unmarked.length) {
    throw fail('SYNTHETIC_MARKING_REQUIRED', 'every external reference and party in synthetic data must be marked synthetic');
  }
}

/** Exactly one valid signature per key; no extras. */
function assertSignedByAll(request, signatures, keys, what) {
  const sigs = Array.isArray(signatures) ? signatures : [];
  const ok = sigs.length === keys.length && keys.every((k) => sigs.some((s) => s && s.keyId === k.keyId && verifyRecordSignature(request, s, k.publicKeyJwk)));
  if (!ok) throw fail('KEY_PROOF_INVALID', `every ${what} key must sign the registration request`);
}

async function insertKeys(conn, principalId, holderType, keys) {
  for (const k of keys) {
    await conn.execute(
      'INSERT INTO registration_keys (principal_id, holder_type, holder_id, key_id, public_key_x) VALUES (?, ?, ?, ?, ?)',
      [principalId, holderType, k.holderId, k.keyId, k.publicKeyJwk.x],
    );
  }
}

const mapDuplicate = (err) => {
  if (err && err.code === 'ER_DUP_ENTRY') {
    return /registration_keys/.test(err.message)
      ? fail('KEY_ALREADY_REGISTERED', 'a key in this request is already registered')
      : fail('REGISTRATION_CONFLICT', 'a concurrent registration was recorded first; retry');
  }
  return err;
};

/** Serialize registrations of one owner with each other, suspension and key revocation. */
async function lockActiveOwner(conn, ownerId) {
  const owner = await principals.lockOwner(conn, ownerId);
  assertOwnerActive({ ownerStatus: owner.status });
  return owner;
}

// ── principal ──────────────────────────────────────────────────────────────

const PRINCIPAL_FIELDS = ['principalType', 'legalName', 'jurisdiction', 'registrationNumber', 'identityVerification', 'authorizedRepresentatives', 'fiRelationships', 'consentRecordIds'];

/**
 * Register the authenticated owner as an MVRS principal.
 * body: { registration: {..., approvalKeys: [{ keyId, representativeId, publicKeyJwk }] }, signatures: [] }
 */
async function registerPrincipal(auth, body = {}, { now = Date.now() } = {}) {
  assertOwnerActive(auth);
  const request = body.registration;
  const digest = isObject(request) ? mvrs.sha256(request).value : null;
  const existing = await findPrincipal(auth.ownerPrincipalId);
  if (existing) {
    if (existing.requestDigest === digest) return { alreadyRegistered: true, record: existing.record };
    throw fail('PRINCIPAL_ALREADY_REGISTERED', 'this principal is already registered');
  }
  assertRequest(auth, request, 'principal-registration', [...PRINCIPAL_FIELDS, 'approvalKeys'], now);

  const registeredAt = new Date(now).toISOString();
  const record = {
    mvrsVersion: '0.1', recordType: 'principal', environment: request.environment, principalId: auth.ownerPrincipalId, status: 'active', registeredAt,
  };
  for (const k of PRINCIPAL_FIELDS) if (request[k] !== undefined) record[k] = request[k];
  assertRecord(record);

  const reps = record.authorizedRepresentatives.filter((r) => r.status === 'active').map((r) => r.representativeId);
  const keys = Array.isArray(request.approvalKeys) ? request.approvalKeys : [];
  const wellFormed = keys.length > 0 && keys.every((k) => isObject(k) && Object.keys(k).length === 3 && KEY_ID_RE.test(k.keyId)
    && isObject(k.publicKeyJwk) && Object.keys(k.publicKeyJwk).length === 3 && k.publicKeyJwk.kty === 'OKP' && k.publicKeyJwk.crv === 'Ed25519' && KEY_X_RE.test(k.publicKeyJwk.x));
  if (!wellFormed) throw fail('REGISTRATION_INVALID', 'approvalKeys must list { keyId, representativeId, publicKeyJwk } with Ed25519 public keys');
  if (!keys.every((k) => reps.includes(k.representativeId))) throw fail('REPRESENTATIVE_NOT_AUTHORIZED', 'an approval key names a representative who is not active for this principal');
  assertSignedByAll(request, body.signatures, keys, 'approval');

  try {
    await withTransaction(async (conn) => {
      const owner = await lockActiveOwner(conn, auth.ownerId);
      await conn.execute(
        `INSERT INTO principal_registrations
           (principal_id, owner_id, environment, request_digest, record_json, record_digest, evidence_json, registered_by_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [record.principalId, auth.ownerId, record.environment, digest, JSON.stringify(record), mvrs.sha256(record).value,
          JSON.stringify({ request, signatures: body.signatures }), auth.keyId],
      );
      await insertKeys(conn, record.principalId, 'representative', keys.map((k) => ({ ...k, holderId: k.representativeId })));
      await principals.ensurePublished(conn, owner, auth);
      await appendEvent(conn, {
        nodeId: record.principalId, eventType: EVENT_PRINCIPAL_REGISTERED, ownerId: auth.ownerId, actor: auth, payload: { approvalKeyIds: keys.map((k) => k.keyId) },
      });
    });
  } catch (err) { throw mapDuplicate(err); }
  notifier.kick();
  return { alreadyRegistered: false, record };
}

async function findPrincipal(principalId) {
  const [rows] = await db.execute('SELECT request_digest, record_json, record_digest FROM principal_registrations WHERE principal_id = ?', [principalId]);
  return rows.length ? { requestDigest: rows[0].request_digest, record: parseJson(rows[0].record_json), recordDigest: rows[0].record_digest } : null;
}

// ── agent ──────────────────────────────────────────────────────────────────

/**
 * Register one agent of the authenticated principal and issue its Node.
 * body: { registration, approval: <representative signature>, keyProofs: [<execution key signatures>] }
 */
async function registerAgent(auth, body = {}, { now = Date.now() } = {}) {
  assertOwnerActive(auth);
  const request = body.registration;
  const digest = isObject(request) ? mvrs.sha256(request).value : null;
  const repeated = await findAgentByRequest(digest, auth.ownerPrincipalId);
  if (repeated) return { alreadyRegistered: true, ...repeated, executionLedger: ledgerView(await ledgers.currentAssignment(repeated.record.agentId)) };
  assertRequest(auth, request, 'agent-registration', ['displayName', 'operator', 'declaredPurpose', 'executionKeys', 'registeredBy'], now);

  const principal = await findPrincipal(auth.ownerPrincipalId);
  if (!principal) throw fail('PRINCIPAL_NOT_REGISTERED', 'register the principal first');
  if (principal.record.environment !== request.environment) throw fail('ENVIRONMENT_NOT_ALLOWED', 'the agent and its principal must share one environment');

  const base = {
    mvrsVersion: '0.1', recordType: 'agent', environment: request.environment, principalId: auth.ownerPrincipalId,
    displayName: request.displayName, operator: request.operator, declaredPurpose: request.declaredPurpose,
    executionKeys: Array.isArray(request.executionKeys) ? request.executionKeys.map((k) => ({ ...k, status: 'active' })) : request.executionKeys,
    registeredBy: request.registeredBy, status: 'active', registeredAt: new Date(now).toISOString(), agentId: crypto.randomUUID(),
  };
  // Validate everything the caller controls before a Node is issued.
  assertRecord({ ...base, nodeId: crypto.randomUUID() });

  let record;
  let node;
  let ledger;
  try {
    ({ record, node, ledger } = await withTransaction(async (conn) => {
      await lockActiveOwner(conn, auth.ownerId);
      // Read under the owner lock, so a key revoked a moment ago approves nothing.
      const [approvers] = await conn.execute(
        `SELECT key_id, holder_id, public_key_x FROM registration_keys
          WHERE principal_id = ? AND holder_type = 'representative' AND status = 'active'`,
        [auth.ownerPrincipalId],
      );
      const approver = approvers.find((k) => body.approval && k.key_id === body.approval.keyId && k.holder_id === request.registeredBy);
      if (!approver || !verifyRecordSignature(request, body.approval, { x: approver.public_key_x })) {
        throw fail('REPRESENTATIVE_APPROVAL_INVALID', 'the registration is not signed by an active approval key of the representative in registeredBy');
      }
      assertSignedByAll(request, body.keyProofs, base.executionKeys, 'execution');
      const issued = await issueNodeOn(conn, auth);
      const rec = { ...base, nodeId: issued.nodeId };
      await conn.execute(
        `INSERT INTO agent_registrations
           (agent_id, principal_id, node_id, environment, request_digest, record_json, record_digest, evidence_json, registered_by_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [rec.agentId, rec.principalId, rec.nodeId, rec.environment, digest, JSON.stringify(rec), mvrs.sha256(rec).value,
          JSON.stringify({ request, approval: body.approval, keyProofs: body.keyProofs }), auth.keyId],
      );
      await insertKeys(conn, rec.principalId, 'agent', rec.executionKeys.map((k) => ({ ...k, holderId: rec.agentId })));
      await appendEvent(conn, {
        nodeId: rec.nodeId, eventType: EVENT_AGENT_REGISTERED, ownerId: auth.ownerId, actor: auth, payload: { agentId: rec.agentId, approvedByKey: approver.key_id },
      });
      const assigned = await ledgers.assignDefault(conn, { agentId: rec.agentId, nodeId: rec.nodeId, ownerId: auth.ownerId, actor: auth });
      return { record: rec, node: issued, ledger: assigned };
    }));
  } catch (err) { throw mapDuplicate(err); }
  notifier.kick();
  return { alreadyRegistered: false, record, nodeState: node.state, executionLedger: ledgerView(ledger) };
}

const AGENT_SELECT = `SELECT a.record_json, a.record_digest, a.principal_id, a.node_id, a.environment,
        n.state, n.lifecycle_version, o.status AS owner_status, o.owner_principal_id
   FROM agent_registrations a
   JOIN nodes n ON n.id = a.node_id
   JOIN owners o ON o.owner_id = n.owner_id`;

// An agent's status IS its Node's lifecycle state.
const AGENT_STATUS = Object.freeze({ Active: 'active', Inactive: 'suspended', Retired: 'revoked', Revoked: 'revoked' });
const agentView = (row) => ({ record: { ...parseJson(row.record_json), status: AGENT_STATUS[row.state] || 'revoked' }, nodeState: row.state });

/** The ledger the agent must name in its capsules. Decided by an operator, never by a request. */
const ledgerView = (a) => (a ? { ledgerId: a.ledgerId, version: a.version } : null);

async function findAgentByRequest(digest, principalId) {
  if (!digest) return null;
  const [rows] = await db.execute(`${AGENT_SELECT} WHERE a.request_digest = ? AND a.principal_id = ?`, [digest, principalId]);
  return rows.length ? agentView(rows[0]) : null;
}

/** Owner view of one agent. Another owner's agent is reported as not found. */
async function getAgent(auth, agentId) {
  const [rows] = await db.execute(`${AGENT_SELECT} WHERE a.agent_id = ? AND a.principal_id = ?`, [agentId, auth.ownerPrincipalId]);
  if (!rows.length) throw fail('AGENT_NOT_FOUND', 'Agent not found');
  return { ...agentView(rows[0]), executionLedger: ledgerView(await ledgers.currentAssignment(agentId)) };
}

async function getPrincipal(auth) {
  const p = await findPrincipal(auth.ownerPrincipalId);
  if (!p) throw fail('PRINCIPAL_NOT_REGISTERED', 'this principal is not registered');
  return { record: p.record };
}

/**
 * What a resolver needs to verify a Scope publication, and nothing else: no
 * legal name, representative name, verification or relationship reference.
 */
async function agentBinding(agentId) {
  const [rows] = await db.execute(`${AGENT_SELECT} WHERE a.agent_id = ?`, [agentId]);
  if (!rows.length) throw fail('AGENT_NOT_FOUND', 'Agent not found');
  const row = rows[0];
  const agent = parseJson(row.record_json);
  const principal = await findPrincipal(row.principal_id);
  const activeReps = new Set(principal.record.authorizedRepresentatives.filter((r) => r.status === 'active').map((r) => r.representativeId));
  const [keys] = await db.execute(
    "SELECT holder_id, key_id, public_key_x FROM registration_keys WHERE principal_id = ? AND holder_type = 'representative' AND status = 'active'",
    [row.principal_id],
  );
  return {
    agentId: agent.agentId,
    principalId: row.principal_id,
    nodeId: row.node_id,
    nodeOwnerPrincipalId: row.owner_principal_id,
    nodeState: row.state,
    lifecycleVersion: Number(row.lifecycle_version),
    ownerStatus: row.owner_status,
    environment: row.environment,
    purposeCodes: agent.declaredPurpose.purposeCodes,
    fiPartyIds: principal.record.fiRelationships.map((r) => r.fi.partyId),
    // The resolver verifies Execution Capsules against these without asking again.
    executionKeys: agent.executionKeys.map((k) => ({ keyId: k.keyId, x: k.publicKeyJwk.x, notBefore: k.notBefore, notAfter: k.notAfter || null })),
    approvalKeys: keys.filter((k) => activeReps.has(k.holder_id)).map((k) => ({ keyId: k.key_id, representativeId: k.holder_id, x: k.public_key_x })),
    principalRecordDigest: principal.recordDigest,
    agentRecordDigest: row.record_digest,
  };
}

/** Revoke an approval key. body: { revocation, signature } (see principalService). */
async function revokeApprovalKey(auth, keyId, body = {}, { now = Date.now() } = {}) {
  const request = body.revocation;
  assertRequest(auth, request, 'approval-key-revocation', ['keyId', 'reasonCode'], now);
  if (request.keyId !== keyId) throw fail('REGISTRATION_INVALID', 'revocation.keyId is not the key in the URL');
  return principals.revokeApprovalKey({
    ownerId: auth.ownerId, keyId, actor: auth, reasonCode: request.reasonCode, evidence: { revocation: request, signature: body.signature },
    authorize: principals.signedByActiveKey(request, body.signature),
  });
}

module.exports = { revokeApprovalKey, registerPrincipal, registerAgent, getAgent, getPrincipal, agentBinding, allowedEnvironments, REQUEST_MAX_AGE_MS };
