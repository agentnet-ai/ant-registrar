// FI authorization contract, pure part (ANR-007, docs/FI_AUTHORIZATION_CONTRACT.md).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mvrs = require('../src/mvrs');
const fi = require('../src/mvrs/fiAuthorization');
const { createAcme } = require('../src/mvrs/syntheticAcme');

const now = Date.now();
const iso = (d = 0) => new Date(now + d).toISOString();
const acme = createAcme({ now });
const agent = { agentId: crypto.randomUUID(), nodeId: crypto.randomUUID() };
const scope = acme.publication(agent).capsule.data;
const eac = acme.executionCapsule(scope);
const build = (e = eac, extra = {}) => fi.buildFiRequest({
  eac: e, scope, now, verification: { verifiedAt: iso(), authorityAsOf: iso(-1000), resolverId: 'r', nodeVersion: 1, principalVersion: 1, ledgerAssignmentVersion: 1, notChecked: [] }, ...extra,
});
const request = build();
const decision = (over = {}) => ({
  mvrsVersion: '0.1', recordType: 'fi-authorization-decision', environment: 'synthetic', decisionId: crypto.randomUUID(), paymentId: request.paymentId, fi: request.fi,
  requestDigest: mvrs.sha256(request), transactionDigest: request.transactionDigest, sequence: 1, decision: 'approve', decidedAt: iso(), validUntil: iso(30000),
  decisionRef: { issuer: request.fi.partyId, ref: 'synthetic-decision' }, policyRef: { issuer: request.fi.partyId, ref: 'synthetic-policy' }, ...over,
});

test('the request is a valid record, and risk intelligence can only be a reference', () => {
  assert.deepEqual(mvrs.validateRecord(request).errors, []);
  const risk = { provider: { partyId: 'synthetic-firstsi', partyType: 'risk-intelligence' }, assessmentRef: { issuer: 'synthetic-firstsi', ref: 'a' }, advisory: true, verifiedByAgentNet: false };
  assert.ok(mvrs.validateRecord(build(eac, { riskIntelligence: [risk] })).valid);
  for (const bad of [{ ...risk, score: 1 }, { ...risk, verifiedByAgentNet: true }, { ...risk, advisory: false }]) assert.ok(!mvrs.validateRecord(build(eac, { riskIntelligence: [bad] })).valid);
  assert.ok(!mvrs.validateRecord({ ...request, decision: 'approve' }).valid, 'a request cannot carry a decision');
});

test('the payment identity survives a new capsule and nothing else', () => {
  const renewed = build(acme.executionCapsule(scope, eac.transaction));
  assert.notEqual(renewed.executionCapsule.eacId, request.executionCapsule.eacId);
  assert.equal(renewed.paymentId, request.paymentId);
  assert.notEqual(fi.paymentId(crypto.randomUUID(), eac.transaction.transactionRef), request.paymentId);
  assert.notEqual(fi.paymentId(eac.agentId, 'other'), request.paymentId);
  assert.ok(fi.requestCovers(request, eac.transaction));
  assert.ok(!fi.requestCovers(request, { ...eac.transaction, paymentRail: 'card' }));
});

test('a decision counts only for the request it answers; only an unexpired approve allows a submission', () => {
  assert.deepEqual(mvrs.validateRecord(decision()).errors, []);
  assert.equal(fi.decisionDenial(decision(), request, now), null);
  for (const [over, code] of [
    [{ fi: { partyId: 'another-fi', partyType: 'financial-institution' } }, 'FI_DECISION_WRONG_FI'], [{ policyRef: { issuer: 'agentnet', ref: 'x' } }, 'FI_DECISION_WRONG_FI'],
    [{ requestDigest: mvrs.sha256('x') }, 'FI_DECISION_MISMATCH'], [{ transactionDigest: mvrs.sha256('x') }, 'FI_DECISION_MISMATCH'],
    [{ decidedAt: iso(60000), validUntil: iso(90000) }, 'FI_DECISION_TIME_INVALID'], [{ decidedAt: iso(-60000) }, 'FI_DECISION_TIME_INVALID'], [{ validUntil: iso(-1) }, 'FI_DECISION_TIME_INVALID'],
  ]) assert.equal(fi.decisionDenial(decision(over), request, now), code, JSON.stringify(over));
  const may = (d, at = now) => fi.submissionDenial(d, { paymentId: request.paymentId, transactionDigest: request.transactionDigest, now: at });
  assert.equal(may(decision()), null);
  assert.deepEqual([may(null), may(decision({ decision: 'pend' })), may(decision({ decision: 'decline' })), may(decision({ decision: 'approved' })), may(decision({ validUntil: undefined })), may(decision(), now + 30000), may(decision({ paymentId: 'x' }))],
    ['FI_DECISION_REQUIRED', 'FI_DECISION_PENDING', 'FI_DECLINED', 'FI_DECISION_REQUIRED', 'FI_APPROVAL_EXPIRED', 'FI_APPROVAL_EXPIRED', 'FI_DECISION_MISMATCH']);
});

test('a status must be about this payment and later than the attempt', () => {
  const status = (over = {}) => ({ mvrsVersion: '0.1', recordType: 'fi-payment-status', environment: 'synthetic', statusId: crypto.randomUUID(), paymentId: request.paymentId, fi: request.fi, transactionDigest: request.transactionDigest, status: 'not_received', asOf: iso(), ...over });
  const denial = (s) => fi.statusDenial(s, request, { attemptStartedAt: now - 10, now });
  assert.deepEqual(mvrs.validateRecord(status()).errors, []);
  assert.ok(!mvrs.validateRecord(status({ status: 'received' })).valid, 'received needs the FI\'s reference');
  assert.deepEqual([denial(status()), denial(status({ asOf: iso(-1000) })), denial(status({ asOf: iso(60000) })), denial(status({ paymentId: 'x' })), denial(status({ fi: { partyId: 'another-fi', partyType: 'financial-institution' } }))],
    [null, 'FI_STATUS_OUTDATED', 'FI_STATUS_TIME_INVALID', 'FI_STATUS_MISMATCH', 'FI_STATUS_WRONG_FI']);
});
