// Scope authority (src/mvrs/scopeAuthority.js): a scope is the intersection of
// a signed delegation and a signed FI permission, and can widen neither.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const mvrs = require('../src/mvrs');
const A = require('../src/mvrs/scopeAuthority');
const { createAcme, usd, VENDOR_A, VENDOR_B } = require('../src/mvrs/syntheticAcme');

const agent = { agentId: crypto.randomUUID(), nodeId: crypto.randomUUID() };
function setup({ d = {}, p = {}, edit } = {}) {
  const acme = createAcme();
  const body = acme.publication(agent, { d, p, edit });
  return { acme, scope: body.capsule.data, delegation: body.evidence.delegation, permission: body.evidence.fiPermission };
}
const problems = (s) => A.checkScopeAuthority({ scope: s.scope, delegation: s.delegation.record, permission: s.permission.record }).map((x) => x.code);

test('shared MVRS files match CONTRACT.sha256 (npm run mvrs:contract; copy to ant-resolver-public)', () => {
  assert.equal(fs.readFileSync(mvrs.CONTRACT_FILE, 'utf8'), mvrs.contractManifest());
});

test('the built scope is schema-valid, coherent with both sources, and their intersection', () => {
  const s = setup();
  for (const r of [s.scope, s.delegation.record, s.permission.record]) assert.deepEqual(mvrs.validateRecord(r).errors, []);
  assert.deepEqual(problems(s), []);
  assert.deepEqual(s.scope.limits, { perTransaction: usd(500), dailyAggregate: usd(2000) }, '$750 delegated, $500 permitted');
  assert.deepEqual(s.scope.paymentRails, ['card', 'ach', 'stablecoin'], 'wire was delegated but not permitted');
  assert.equal(s.scope.validUntil, s.permission.record.expiresAt, 'the earlier end wins');
  assert.deepEqual(mvrs.syntheticMarking([s.scope, s.delegation.record, s.permission.record]).unmarked, []);
});

test('each source narrows the other; authority they do not share cannot be built', () => {
  assert.deepEqual(setup({ d: { limits: { perTransaction: usd(100), dailyAggregate: usd(300) } } }).scope.limits, { perTransaction: usd(100), dailyAggregate: usd(300) });
  assert.deepEqual(setup({ p: { restrictions: { allowedCounterparties: [VENDOR_B] } } }).scope.allowedCounterparties, [VENDOR_B]);
  assert.deepEqual(setup({ d: { allowedCounterparties: undefined }, p: { restrictions: { allowedCounterparties: [VENDOR_A] } } }).scope.allowedCounterparties, [VENDOR_A]);
  assert.throws(() => setup({ d: { paymentRails: ['wire'] } }), { code: 'SCOPE_NO_COMMON_AUTHORITY' });
  assert.throws(() => setup({ p: { restrictions: { paymentRails: undefined } } }), { code: 'SCOPE_NO_COMMON_AUTHORITY' }, 'an FI that states no rail permits none');
  assert.throws(() => setup({ p: { restrictions: { allowedCounterparties: [{ counterpartyId: 'synthetic-vendor-z', name: 'Z' }] } } }), { code: 'SCOPE_NO_COMMON_AUTHORITY' });
  assert.throws(() => setup({ d: { limits: { perTransaction: { currency: 'EUR', amountMinor: 1 }, dailyAggregate: { currency: 'EUR', amountMinor: 1 } } } }), { code: 'SCOPE_CURRENCY_MISMATCH' });
});

const EXPANSIONS = [
  ['per-transaction limit above the FI maximum', (s) => { s.limits.perTransaction = usd(600); }, 'SCOPE_EXCEEDS_FI_PERMISSION'],
  ['daily limit above both sources', (s) => { s.limits.dailyAggregate = usd(2001); }, 'SCOPE_EXCEEDS_DELEGATION'],
  ['a rail the FI does not permit', (s) => { s.paymentRails.push('wire'); }, 'SCOPE_EXCEEDS_FI_PERMISSION'],
  ['a rail that was never delegated', (s) => { s.paymentRails.push('rtp'); }, 'SCOPE_EXCEEDS_DELEGATION'],
  ['an action nobody granted', (s) => { s.actions.push('request_refund'); }, 'SCOPE_EXCEEDS_DELEGATION'],
  ['a purpose that was not delegated', (s) => { s.purposeCodes.push('travel'); }, 'SCOPE_EXCEEDS_DELEGATION'],
  ['an added beneficiary', (s) => { s.allowedCounterparties.push({ counterpartyId: 'synthetic-vendor-x', name: 'X' }); }, 'SCOPE_EXCEEDS_DELEGATION'],
  ['the beneficiary restriction removed', (s) => { delete s.allowedCounterparties; }, 'SCOPE_EXCEEDS_DELEGATION'],
  ['validity past the FI expiry', (s) => { s.validUntil = new Date(Date.parse(s.validUntil) + 1000).toISOString(); }, 'SCOPE_EXCEEDS_FI_PERMISSION'],
  ['validity before the delegation', (s) => { s.validFrom = '2020-01-01T00:00:00Z'; }, 'SCOPE_EXCEEDS_DELEGATION'],
  ['a different currency', (s) => { s.limits.perTransaction.currency = 'KWD'; s.limits.dailyAggregate.currency = 'KWD'; }, 'SCOPE_EXCEEDS_FI_PERMISSION'],
  ['another daily window', (s) => { s.limits.dailyWindowTimeZone = 'Asia/Tokyo'; }, 'SCOPE_EXCEEDS_DELEGATION'],
  ['no payment rails stated', (s) => { delete s.paymentRails; }, 'SCOPE_INCOMPLETE'],
  ['another agent', (s) => { s.agentId = crypto.randomUUID(); }, 'SCOPE_BINDING_MISMATCH'],
  ['another Node', (s) => { s.nodeId = crypto.randomUUID(); }, 'SCOPE_BINDING_MISMATCH'],
  ['provenance naming another permission', (s) => { s.authority.fiPermissionDigest = mvrs.sha256('x'); }, 'SCOPE_PROVENANCE_MISMATCH'],
];
for (const [name, edit, code] of EXPANSIONS) {
  test(`privilege expansion refused (digest recomputed): ${name}`, () => assert.ok(problems(setup({ edit })).includes(code), code));
}

test('a narrower scope than the intersection is accepted', () => {
  assert.deepEqual(problems(setup({ edit: (s) => { s.limits.perTransaction = usd(50); s.paymentRails = ['ach']; s.allowedCounterparties = [VENDOR_B]; } })), []);
});

test('FI restrictions without a scope form are carried verbatim and cannot be dropped', () => {
  const p = { restrictions: { merchantCategoryCodes: { allow: ['5111'] }, countries: ['US'], stepUpAboveAmount: usd(250) } };
  const s = setup({ p });
  assert.deepEqual(problems(s), []);
  assert.ok(problems(setup({ p, edit: (x) => { delete x.fiRestrictions; } })).includes('SCOPE_EXCEEDS_FI_PERMISSION'));
  assert.ok(problems(setup({ p, edit: (x) => { x.fiRestrictions.stepUpAboveAmount = usd(500); } })).includes('SCOPE_EXCEEDS_FI_PERMISSION'));
  const tx = s.acme.transaction();
  assert.equal(A.checkTransaction(s.scope, tx), 'MERCHANT_CATEGORY_NOT_IN_SCOPE', 'an unevaluable restriction is not satisfied');
  assert.equal(A.checkTransaction(s.scope, { ...tx, merchantCategoryCode: '5111' }), 'COUNTRY_NOT_IN_SCOPE');
  assert.equal(A.checkTransaction(s.scope, { ...tx, merchantCategoryCode: '5111', country: 'US' }), null);
  assert.equal(A.stepUpRequired(s.scope, tx), true);
});

test('an FI permission acknowledges one exact delegation', () => {
  const s = setup();
  s.delegation = s.acme.delegation(agent, { limits: { perTransaction: usd(500), dailyAggregate: usd(2000) } });
  assert.ok(problems(s).includes('FI_PERMISSION_DELEGATION_MISMATCH'));
});

test('transactions: $475 is inside the scope; everything outside it is named', () => {
  const { acme, scope } = setup();
  const tx = (o) => A.checkTransaction(scope, acme.transaction(o));
  assert.equal(tx(), null);
  assert.equal(tx({ amount: usd(500) }), null);
  assert.equal(tx({ amount: usd(500.01) }), 'AMOUNT_EXCEEDS_SCOPE');
  assert.equal(tx({ amount: { currency: 'EUR', amountMinor: 100 } }), 'CURRENCY_NOT_IN_SCOPE');
  assert.equal(tx({ counterpartyId: 'synthetic-vendor-x' }), 'COUNTERPARTY_NOT_IN_SCOPE');
  assert.equal(tx({ paymentRail: 'wire' }), 'PAYMENT_RAIL_NOT_IN_SCOPE');
  assert.equal(tx({ action: 'request_refund' }), 'ACTION_NOT_IN_SCOPE');
  assert.equal(tx({ purposeCode: 'travel' }), 'PURPOSE_NOT_IN_SCOPE');
  for (const amountMinor of [0, -1, 1.5, '475', null]) assert.equal(tx({ amount: { currency: 'USD', amountMinor } }), 'TRANSACTION_INVALID');
  assert.equal(A.checkTransaction(scope, null), 'TRANSACTION_INVALID');
});

test('validity window: inclusive start, exclusive end, unreadable clock denied', () => {
  const { scope } = setup();
  const [from, until] = [Date.parse(scope.validFrom), Date.parse(scope.validUntil)];
  assert.deepEqual([from - 1, from, until - 1, until, NaN].map((n) => A.scopeWindowDenial(scope, n)), ['SCOPE_NOT_YET_VALID', null, null, 'SCOPE_EXPIRED', 'SCOPE_NOT_YET_VALID']);
});

test('record signatures: bound to content, key and purpose', () => {
  const { acme, delegation: d } = setup();
  const jwk = acme.keys.rep.jwk;
  assert.equal(A.verifyRecordSignature(d.record, d.signature, jwk), true);
  assert.equal(A.verifyRecordSignature({ ...d.record, statement: 'x' }, d.signature, jwk), false);
  assert.equal(A.verifyRecordSignature(d.record, d.signature, acme.keys.agent.jwk), false);
  const bare = crypto.sign(null, Buffer.from(mvrs.canonicalJson(d.record)), acme.keys.rep.privateKey).toString('base64url');
  assert.equal(A.verifyRecordSignature(d.record, { ...d.signature, value: bare }, jwk), false, 'no domain separation, no acceptance');
  for (const s of [null, {}, { ...d.signature, alg: 'none' }, { ...d.signature, value: '' }]) assert.equal(A.verifyRecordSignature(d.record, s, jwk), false);
});

test('canonical JSON and schemas do not overlook prototype-named properties', () => {
  const { scope } = setup();
  const extra = JSON.parse(JSON.stringify(scope).replace('{', '{"__proto__":{"a":1},'));
  assert.notEqual(mvrs.canonicalJson(extra), mvrs.canonicalJson(scope));
  assert.equal(mvrs.validateRecord(extra).valid, false);
  assert.equal(mvrs.validateRecord({ ...scope, constructor: 1 }).valid, false);
});
