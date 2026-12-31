// src/mvrs/fiAuthorization.js
//
// The FI authorization contract (ANR-007, docs/FI_AUTHORIZATION_CONTRACT.md).
// Pure functions, no I/O and no clock of their own.
//
//   fi-authorization-request   AgentNet -> FI   verified evidence, signed by the resolver
//   fi-authorization-decision  FI -> AgentNet   approve | pend | decline, signed by the FI
//   fi-payment-status          FI -> AgentNet   what became of a submission, signed by the FI
//
// There is deliberately no function here that creates a decision: AgentNet holds
// no FI key and never produces or infers one. Each function that reads one returns
// null or a denial code; callers verify signatures (scopeAuthority) first.
//
// SHARED with ant-resolver-public (see index.js).

'use strict';

const crypto = require('crypto');
const mvrs = require('./index');
const { capsuleDigest } = require('./executionAuthority');

const PAYMENT_CONTEXT = 'agentnet:payment:1\n';
const CLOCK_SKEW_MS = 5000;
const t = (v) => Date.parse(v);
const same = (a, b) => mvrs.canonicalJson(a) === mvrs.canonicalJson(b);

/**
 * The identity of one payment, and its idempotency key at the FI and on the rail.
 * It outlives the capsule: when an FI pends a payment past the capsule's lifetime,
 * the next capsule for the same transactionRef has the same paymentId.
 */
const paymentId = (agentId, transactionRef) => `anpay1_${crypto.createHash('sha256').update(PAYMENT_CONTEXT + mvrs.canonicalJson({ agentId, transactionRef })).digest('base64url')}`;

/** Evidence for the FI about a capsule that was just verified. */
function buildFiRequest({ eac, scope, verification, riskIntelligence, now }) {
  return {
    mvrsVersion: '0.1', recordType: 'fi-authorization-request', environment: eac.environment,
    paymentId: paymentId(eac.agentId, eac.transaction.transactionRef),
    fi: { partyId: scope.fiPermission.permissionRef.issuer, partyType: 'financial-institution' },
    principalId: eac.principalId, agentId: eac.agentId, nodeId: eac.nodeId, scope: eac.scope,
    executionCapsule: { eacId: eac.eacId, capsuleDigest: capsuleDigest(eac), ledgerId: eac.replay.ledgerId, expiresAt: eac.expiresAt },
    transactionDigest: eac.transactionDigest,
    verification: { result: 'eligible', ...verification },
    evidence: scope.authority, permissionRef: scope.fiPermission.permissionRef,
    ...(riskIntelligence && riskIntelligence.length ? { riskIntelligence } : {}),
    decisionRequired: true, issuedAt: new Date(now).toISOString(),
  };
}

const sameFi = (record, request) => record.fi.partyId === request.fi.partyId && record.environment === request.environment
  && [record.decisionRef, record.policyRef, record.statusRef].every((r) => !r || r.issuer === record.fi.partyId);

/** FI side: is `transaction` the instruction this request is about? */
const requestCovers = (request, transaction) => request.transactionDigest.value === mvrs.transactionDigest(transaction).value
  && request.paymentId === paymentId(request.agentId, transaction.transactionRef);

/** Does this decision answer exactly this request? */
function decisionDenial(decision, request, now) {
  if (!sameFi(decision, request)) return 'FI_DECISION_WRONG_FI';
  if (decision.paymentId !== request.paymentId || !same(decision.requestDigest, mvrs.sha256(request)) || !same(decision.transactionDigest, request.transactionDigest)) return 'FI_DECISION_MISMATCH';
  if (t(decision.decidedAt) > now + CLOCK_SKEW_MS || t(decision.decidedAt) < t(request.issuedAt) - CLOCK_SKEW_MS) return 'FI_DECISION_TIME_INVALID';
  if (decision.validUntil && !(t(decision.validUntil) > t(decision.decidedAt))) return 'FI_DECISION_TIME_INVALID';
  return null;
}

/**
 * May this payment be submitted on the FI's CURRENT decision? Only an unexpired
 * approve for this exact instruction. Absent, pend, decline and anything
 * unrecognized all mean no.
 */
function submissionDenial(decision, { paymentId: id, transactionDigest, now }) {
  if (!decision) return 'FI_DECISION_REQUIRED';
  if (decision.paymentId !== id || !same(decision.transactionDigest, transactionDigest)) return 'FI_DECISION_MISMATCH';
  if (decision.decision === 'pend') return 'FI_DECISION_PENDING';
  if (decision.decision === 'decline') return 'FI_DECLINED';
  if (decision.decision !== 'approve') return 'FI_DECISION_REQUIRED';
  return now < t(decision.validUntil) ? null : 'FI_APPROVAL_EXPIRED';
}

/** Does this status answer for this payment, and after the attempt it is about began? */
function statusDenial(status, request, { attemptStartedAt, now }) {
  if (!sameFi(status, request)) return 'FI_STATUS_WRONG_FI';
  if (status.paymentId !== request.paymentId || !same(status.transactionDigest, request.transactionDigest)) return 'FI_STATUS_MISMATCH';
  if (t(status.asOf) > now + CLOCK_SKEW_MS) return 'FI_STATUS_TIME_INVALID';
  // An answer from before the latest attempt says nothing about it.
  return t(status.asOf) >= attemptStartedAt ? null : 'FI_STATUS_OUTDATED';
}

module.exports = { paymentId, buildFiRequest, requestCovers, decisionDenial, submissionDenial, statusDenial };
