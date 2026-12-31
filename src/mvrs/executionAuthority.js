// src/mvrs/executionAuthority.js
//
// Execution Authorization Capsules (ANR-006, docs/MVRS_v0.1.md). Pure
// functions, no I/O and no clock of their own.
//
// An Execution Capsule says: this agent, using its registered key, asks to
// execute THIS transaction under THIS scope version, once, before this time.
// "Once" means in the one execution ledger it names (replay.ledgerId, ANR-006R):
// a resolver using another ledger refuses it, so no two can both consume it.
// It is delegated authority, not approval. A capsule that carries anything
// that looks like an FI decision is refused: the FI answers in its own channel.
//
// SHARED with ant-resolver-public (see index.js).

'use strict';

const crypto = require('crypto');
const mvrs = require('./index');
const { checkTransaction, scopeWindowDenial, stepUpRequired } = require('./scopeAuthority');

const DEFAULT_TTL_SECONDS = 60;
const CLOCK_SKEW_MS = 5000;

const t = (v) => Date.parse(v);
const same = (a, b) => mvrs.canonicalJson(a) === mvrs.canonicalJson(b);
const fail = (code, msg) => Object.assign(new Error(msg), { code });
const ACCEPTED_FIELDS = new Set([...mvrs.EAC_SIGNED_FIELDS, 'agentSignature', 'fiAuthorization', 'status']);

/** The scope check's view of an MVRS transaction. */
const scopeView = (tx) => ({
  amount: tx.amount, counterpartyId: tx.counterparty.counterpartyId, paymentRail: tx.paymentRail, action: tx.action,
  purposeCode: tx.purposeCode, merchantCategoryCode: tx.merchantCategoryCode, country: tx.country,
});

/** null when the transaction is inside the scope, else the denial code. */
function transactionDenial(scope, tx) {
  const denial = checkTransaction(scope, scopeView(tx));
  if (denial) return denial;
  // No step-up provider is integrated, so the evidence the FI demands cannot exist.
  return stepUpRequired(scope, scopeView(tx)) ? 'STEP_UP_EVIDENCE_UNAVAILABLE' : null;
}

/**
 * Agent side: issue a capsule for one transaction. Refuses anything outside the
 * scope. This is a convenience, not the control: a verifier repeats every check.
 * ledgerId: from GET /v1/execution/ledger of the resolver that will be used.
 */
function issueExecutionCapsule({ scope, transaction, agentKey, ledgerId, ttlSeconds = DEFAULT_TTL_SECONDS, now = Date.now() }) {
  const denial = scopeWindowDenial(scope, now) || transactionDenial(scope, transaction);
  if (denial) throw fail(denial, 'the transaction is outside the current scope');
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > mvrs.MAX_EAC_TTL_SECONDS) throw fail('EXECUTION_TTL_INVALID', `ttlSeconds must be 1-${mvrs.MAX_EAC_TTL_SECONDS}`);
  if (!ledgerId) throw fail('EXECUTION_LEDGER_REQUIRED', 'a capsule must name the execution ledger that may consume it');
  const eac = {
    mvrsVersion: '0.1', recordType: 'execution-authorization-capsule', environment: scope.environment, eacId: crypto.randomUUID(),
    scope: { scopeCapsuleId: scope.scopeCapsuleId, version: scope.version, contentDigest: scope.contentDigest },
    evidence: scope.authority,
    principalId: scope.principalId, agentId: scope.agentId, nodeId: scope.nodeId, executionKeyId: agentKey.keyId,
    transaction, transactionDigest: mvrs.transactionDigest(transaction),
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
    replay: { nonce: crypto.randomBytes(24).toString('base64url'), singleUse: true, ttlSeconds, ledgerId },
    fiAuthorization: { fi: { partyId: scope.fiPermission.permissionRef.issuer, partyType: 'financial-institution' }, decision: 'pending', constraints: { stepUpRequired: false } },
    status: 'requested',
  };
  return signExecutionCapsule(eac, agentKey);
}

function signExecutionCapsule(eac, { keyId, privateKey }) {
  return { ...eac, agentSignature: { alg: 'Ed25519', keyId, value: crypto.sign(null, Buffer.from(mvrs.eacSignedContent(eac)), privateKey).toString('base64url') } };
}

/** Identifies exactly what was signed, and the signature. */
const capsuleDigest = (eac) => mvrs.sha256({ content: JSON.parse(mvrs.eacSignedContent(eac)), signature: eac.agentSignature.value }).value;

/** Nothing unsigned may pose as evidence: only a pending, undecided request is accepted. */
function attachmentDenial(eac) {
  const fi = eac.fiAuthorization;
  const pending = eac.status === 'requested' && fi.decision === 'pending' && !fi.authorizationRef && !fi.decidedAt && same(fi.constraints, { stepUpRequired: false });
  return pending && Object.keys(eac).every((k) => ACCEPTED_FIELDS.has(k)) ? null : 'EXECUTION_ATTACHMENT_NOT_ACCEPTED';
}

/** Signature by the agent's registered key. key = { keyId, x, notBefore, notAfter } or null. */
function signatureDenial(eac, key, now) {
  if (!key || key.keyId !== eac.executionKeyId || eac.agentSignature.keyId !== eac.executionKeyId) return 'EXECUTION_KEY_UNKNOWN';
  const agent = { executionKeys: [{ keyId: key.keyId, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: key.x } }] };
  if (!mvrs.verifyEacSignature(eac, agent)) return 'EXECUTION_SIGNATURE_INVALID';
  if (!(now >= t(key.notBefore) - CLOCK_SKEW_MS) || (key.notAfter && !(now < t(key.notAfter)))) return 'EXECUTION_KEY_NOT_VALID';
  return null;
}

function lifetimeDenial(eac, now, maxTtlSeconds) {
  const [from, until] = [t(eac.issuedAt), t(eac.expiresAt)];
  if (until - from !== eac.replay.ttlSeconds * 1000 || eac.replay.ttlSeconds > maxTtlSeconds) return 'EXECUTION_TTL_INVALID';
  if (from > now + CLOCK_SKEW_MS) return 'EXECUTION_NOT_YET_VALID';
  return now < until ? null : 'EXECUTION_EXPIRED';
}

/**
 * Is a schema-valid, correctly signed capsule authority for `transaction` (the
 * instruction actually about to be executed) under the CURRENT `scope`?
 * null, or the first denial code. Whether the scope itself is usable is the
 * caller's question.
 */
function authorityDenial({ eac, transaction, scope, now, maxTtlSeconds }) {
  if (eac.environment !== scope.environment || ['principalId', 'agentId', 'nodeId'].some((k) => eac[k] !== scope[k])
    || eac.fiAuthorization.fi.partyId !== scope.fiPermission.permissionRef.issuer) return 'EXECUTION_BINDING_MISMATCH';
  if (eac.scope.scopeCapsuleId !== scope.scopeCapsuleId || eac.scope.version > scope.version) return 'SCOPE_VERSION_UNKNOWN';
  if (eac.scope.version < scope.version) return 'SCOPE_SUPERSEDED';
  if (!same(eac.scope.contentDigest, scope.contentDigest)) return 'SCOPE_VERSION_UNKNOWN';
  if (!eac.evidence || !same(eac.evidence, scope.authority)) return 'EXECUTION_EVIDENCE_MISMATCH';
  const lifetime = lifetimeDenial(eac, now, maxTtlSeconds);
  if (lifetime) return lifetime;
  if (eac.transactionDigest.value !== mvrs.transactionDigest(eac.transaction).value
    || eac.transactionDigest.value !== mvrs.transactionDigest(transaction).value) return 'TRANSACTION_MISMATCH';
  return transactionDenial(scope, eac.transaction);
}

module.exports = {
  DEFAULT_TTL_SECONDS, issueExecutionCapsule, signExecutionCapsule, capsuleDigest, attachmentDenial, signatureDenial, lifetimeDenial, authorityDenial,
};
