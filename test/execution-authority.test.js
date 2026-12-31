// Execution Authorization Capsules: pure checks (ANR-006). Storage, single use
// and concurrency are tested in ant-resolver-public.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mvrs = require('../src/mvrs');
const ex = require('../src/mvrs/executionAuthority');
const { createAcme, newKey, usd } = require('../src/mvrs/syntheticAcme');

const NOW = Date.now();
const clone = (v) => JSON.parse(JSON.stringify(v));
const setup = () => {
  const acme = createAcme();
  const scope = acme.publication({ agentId: crypto.randomUUID(), nodeId: crypto.randomUUID() }).capsule.data;
  const tx = acme.instruction();
  const { keys: { agent } } = acme;
  const key = { keyId: agent.keyId, x: agent.jwk.x, notBefore: new Date(NOW - 1e6).toISOString(), notAfter: null };
  /** An agent that signs whatever it likes, bypassing issueExecutionCapsule. */
  const rogue = (edit) => {
    const { agentSignature, ...eac } = clone(ex.issueExecutionCapsule({ ledgerId: LEDGER, scope, transaction: tx, agentKey: agent, now: NOW }));
    edit(eac);
    return ex.signExecutionCapsule(eac, agent);
  };
  const check = (eac, { transaction = eac.transaction, s = scope, now = NOW, max = 60 } = {}) => ex.attachmentDenial(eac) || ex.signatureDenial(eac, key, now) || ex.authorityDenial({ eac, transaction, scope: s, now, maxTtlSeconds: max });
  return { acme, scope, tx, agent, key, rogue, check };
};
const LEDGER = '00000000-0000-1000-8000-00000000acce';
const retarget = (eac, change) => { Object.assign(eac.transaction, change); eac.transactionDigest = mvrs.transactionDigest(eac.transaction); };

test('issued capsules are valid MVRS records, 60 s by default, unique, and undecided by the FI', () => {
  const { scope, tx, agent, check } = setup();
  const a = ex.issueExecutionCapsule({ ledgerId: LEDGER, scope, transaction: tx, agentKey: agent, now: NOW });
  const b = ex.issueExecutionCapsule({ ledgerId: LEDGER, scope, transaction: tx, agentKey: agent, now: NOW });
  assert.deepEqual(mvrs.validateRecord(a).errors, []);
  assert.equal(Date.parse(a.expiresAt) - Date.parse(a.issuedAt), 60000);
  assert.ok(a.eacId !== b.eacId && a.replay.nonce !== b.replay.nonce);
  assert.deepEqual([a.status, a.fiAuthorization.decision], ['requested', 'pending']);
  assert.equal(check(a), null);
});

test('a capsule names the one ledger that may consume it, under the agent signature', () => {
  const { scope, tx, agent, check } = setup();
  const eac = ex.issueExecutionCapsule({ ledgerId: LEDGER, scope, transaction: tx, agentKey: agent, now: NOW });
  assert.equal(eac.replay.ledgerId, LEDGER);
  assert.equal(check({ ...eac, replay: { ...eac.replay, ledgerId: LEDGER.replace('acce', 'bad0') } }), 'EXECUTION_SIGNATURE_INVALID');
  assert.throws(() => ex.issueExecutionCapsule({ scope, transaction: tx, agentKey: agent, now: NOW }), { code: 'EXECUTION_LEDGER_REQUIRED' });
});

test('issuance refuses anything outside the scope', () => {
  const { acme, scope, agent } = setup();
  const issue = (over, extra = {}) => () => ex.issueExecutionCapsule({ ledgerId: LEDGER, scope, transaction: acme.instruction(over), agentKey: agent, now: NOW, ...extra });
  assert.throws(issue({ amount: usd(525) }), { code: 'AMOUNT_EXCEEDS_SCOPE' });
  assert.throws(issue({ counterparty: { counterpartyId: 'synthetic-vendor-x', name: 'X' } }), { code: 'COUNTERPARTY_NOT_IN_SCOPE' });
  assert.throws(issue({ paymentRail: 'wire' }), { code: 'PAYMENT_RAIL_NOT_IN_SCOPE' });
  assert.throws(issue({}, { now: Date.parse(scope.validUntil) }), { code: 'SCOPE_EXPIRED' });
  for (const ttlSeconds of [0, 1.5, 301]) assert.throws(issue({}, { ttlSeconds }), { code: 'EXECUTION_TTL_INVALID' });
});

test('every bound value of the transaction is in the digest', () => {
  const { acme, tx, rogue, check } = setup();
  const eac = rogue(() => {});
  for (const change of [
    { amount: usd(474) }, { amount: { currency: 'EUR', amountMinor: 47500 } }, { counterparty: { counterpartyId: 'synthetic-vendor-a', name: 'Synthetic Vendor A' } },
    { counterparty: { ...tx.counterparty, name: 'Lookalike' } }, { beneficiaryAccountRef: { issuer: 'synthetic-bank-b', ref: 'other-account' } }, { paymentRail: 'card' },
    { action: 'request_refund' }, { purposeCode: 'travel' }, { transactionRef: 'other-ref' }, { initiatedAt: '2026-01-01T00:00:00Z' }, { memo: 'extra' },
  ]) assert.equal(check(eac, { transaction: { ...tx, ...change } }), 'TRANSACTION_MISMATCH', JSON.stringify(change));
  assert.equal(check(eac, { transaction: Object.fromEntries(Object.entries(tx).reverse()) }), null, 'key order is irrelevant');
  assert.ok(acme);
});

test('an agent that signs outside its authority is refused', () => {
  const { rogue, check } = setup();
  assert.equal(check(rogue((e) => retarget(e, { amount: usd(525) }))), 'AMOUNT_EXCEEDS_SCOPE');
  assert.equal(check(rogue((e) => retarget(e, { paymentRail: 'wire' }))), 'PAYMENT_RAIL_NOT_IN_SCOPE');
  for (const missing of ['paymentRail', 'action']) assert.notEqual(check(rogue((e) => { delete e.transaction[missing]; retarget(e, {}); })), null, `${missing} is required`);
  assert.equal(check(rogue((e) => { e.transactionDigest = mvrs.sha256('x'); })), 'TRANSACTION_MISMATCH');
  assert.equal(check(rogue((e) => { delete e.evidence; })), 'EXECUTION_EVIDENCE_MISMATCH');
  for (const k of ['principalId', 'agentId', 'nodeId']) assert.equal(check(rogue((e) => { e[k] = crypto.randomUUID(); })), 'EXECUTION_BINDING_MISMATCH', k);
  assert.equal(check(rogue((e) => { e.scope.contentDigest = mvrs.sha256('x'); })), 'SCOPE_VERSION_UNKNOWN');
  assert.equal(check(rogue((e) => { e.scope.version = 2; })), 'SCOPE_VERSION_UNKNOWN');
  const { scope, rogue: r, check: c } = setup();
  assert.equal(c(r(() => {}), { s: { ...scope, version: 2 } }), 'SCOPE_SUPERSEDED');
});

test('signature: altered content, wrong credential, unknown key, key validity window', () => {
  const { rogue, key, check } = setup();
  const eac = rogue(() => {});
  for (const f of ['eacId', 'issuedAt', 'expiresAt']) assert.equal(check({ ...eac, [f]: f === 'eacId' ? crypto.randomUUID() : '2099-01-01T00:00:00Z' }), 'EXECUTION_SIGNATURE_INVALID', f);
  assert.equal(check({ ...eac, replay: { ...eac.replay, nonce: 'A'.repeat(32) } }), 'EXECUTION_SIGNATURE_INVALID');
  const { agentSignature, ...unsigned } = eac;
  assert.equal(check(ex.signExecutionCapsule(unsigned, { ...newKey('x'), keyId: key.keyId })), 'EXECUTION_SIGNATURE_INVALID');
  assert.equal(check(ex.signExecutionCapsule(unsigned, newKey('another-key-1'))), 'EXECUTION_KEY_UNKNOWN');
  assert.equal(ex.signatureDenial(eac, null, NOW), 'EXECUTION_KEY_UNKNOWN');
  assert.equal(ex.signatureDenial(eac, { ...key, notAfter: new Date(NOW).toISOString() }, NOW), 'EXECUTION_KEY_NOT_VALID');
  assert.equal(ex.signatureDenial(eac, { ...key, notBefore: new Date(NOW + 60000).toISOString() }, NOW), 'EXECUTION_KEY_NOT_VALID');
});

test('lifetime: 30, 60 and 120 s end exactly on time; the verifier sets the maximum', () => {
  const { scope, tx, agent, rogue, check } = setup();
  for (const ttl of [30, 60, 120]) {
    const eac = ex.issueExecutionCapsule({ ledgerId: LEDGER, scope, transaction: tx, agentKey: agent, ttlSeconds: ttl, now: NOW });
    assert.deepEqual([check(eac, { max: 120, now: NOW + ttl * 1000 - 1 }), check(eac, { max: 120, now: NOW + ttl * 1000 })], [null, 'EXECUTION_EXPIRED'], `${ttl} s`);
    assert.equal(check(eac), ttl > 60 ? 'EXECUTION_TTL_INVALID' : null);
  }
  assert.equal(check(rogue((e) => { e.expiresAt = new Date(NOW + 90000).toISOString(); })), 'EXECUTION_TTL_INVALID');
  assert.equal(check(rogue(() => {}), { now: NOW - 6000 }), 'EXECUTION_NOT_YET_VALID');
});

test('nothing unsigned may pose as evidence, least of all an FI approval', () => {
  const { rogue, check } = setup();
  const eac = rogue(() => {});
  const fi = eac.fiAuthorization;
  for (const forged of [
    { fiAuthorization: { ...fi, decision: 'approved', authorizationRef: { issuer: fi.fi.partyId, ref: 'x' } } }, { fiAuthorization: { ...fi, authorizationRef: { issuer: fi.fi.partyId, ref: 'x' } } },
    { fiAuthorization: { ...fi, constraints: { stepUpRequired: true } } }, { status: 'authorized' }, { riskIntelligence: [] }, { stepUp: {} }, { networkRegistration: {} },
  ]) assert.equal(check({ ...eac, ...forged }), 'EXECUTION_ATTACHMENT_NOT_ACCEPTED', JSON.stringify(forged));
});

test('a transaction for which the FI demands step-up is refused: no provider is integrated', () => {
  const { acme } = setup();
  const agent = { agentId: crypto.randomUUID(), nodeId: crypto.randomUUID() };
  const scope = acme.publication(agent, { edit: (s) => { s.fiRestrictions = { ...s.fiRestrictions, stepUpAboveAmount: usd(100) }; } }).capsule.data;
  const issue = (amount) => () => ex.issueExecutionCapsule({ ledgerId: LEDGER, scope, transaction: acme.instruction({ amount }), agentKey: acme.keys.agent, now: NOW });
  assert.throws(issue(usd(475)), { code: 'STEP_UP_EVIDENCE_UNAVAILABLE' });
  assert.ok(issue(usd(100))());
});
