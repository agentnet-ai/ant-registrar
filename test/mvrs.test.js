// MVRS v0.1 (docs/MVRS_v0.1.md): schemas, field classification, the
// synthetic Acme POC fixtures, and the coherence checks. Validation only; no
// Scope or Execution processing is exercised (none exists in ANR-004).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mvrs = require('../src/mvrs');
const { createValidator } = require('../src/mvrs/jsonSchema');

const FIXTURES = path.join(mvrs.MVRS_DIR, 'fixtures', 'acme-poc');
const load = (f) => JSON.parse(fs.readFileSync(path.join(FIXTURES, f), 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));
const acme = () => ({
  principal: load('principal.json'),
  agent: load('agent.json'),
  node: load('node.json'),
  fiPermission: load('fi-permission.json'),
  consents: [load('consent-disclosure.json')],
  scope: load('scope-capsule.json'),
  eac: load('execution-authorization-capsule.json'),
});
const records = (set) => [set.principal, set.agent, set.node, set.fiPermission, ...set.consents, set.scope, set.eac];
const failed = (set) => mvrs.checkCoherence(set).filter((c) => !c.ok).map((c) => c.check);

// ── schemas ────────────────────────────────────────────────────────────────

test('schemas load and compile under the strict validator', () => {
  const schemas = mvrs.loadSchemas();
  assert.equal(schemas.length, 10);
  for (const id of Object.values(mvrs.RECORD_SCHEMAS)) assert.ok(mvrs.validator().has(id), id);
});

test('every record field is classified: required, optional or conditional, with its issuer', () => {
  const external = new Set(mvrs.EXTERNAL_ISSUERS);
  const internal = new Set(mvrs.INTERNAL_ISSUERS);
  const thenRequired = (schema) => {
    const out = new Set();
    const walk = (s) => {
      if (!s || typeof s !== 'object') return;
      if (s.then && Array.isArray(s.then.required)) s.then.required.forEach((r) => out.add(r));
      (s.allOf || []).forEach(walk);
    };
    walk(schema);
    return out;
  };
  let fields = 0;
  for (const schema of mvrs.loadSchemas().filter((s) => s.properties)) {
    const required = new Set(schema.required || []);
    const conditional = thenRequired(schema);
    for (const [name, prop] of Object.entries(schema.properties)) {
      fields += 1;
      const c = prop['x-mvrs'];
      const where = `${schema.$id}.${name}`;
      assert.ok(c, `${where} has no x-mvrs classification`);
      assert.ok(['required', 'optional', 'conditional'].includes(c.presence), where);
      assert.ok(external.has(c.issuer) || internal.has(c.issuer), `${where}: unknown issuer ${c.issuer}`);
      assert.equal(required.has(name), c.presence === 'required', `${where}: presence must agree with "required"`);
      if (c.presence === 'conditional') {
        assert.ok(c.condition, `${where}: a conditional field states its condition`);
        assert.ok(conditional.has(name), `${where}: the condition is enforced by an if/then`);
      }
    }
  }
  assert.ok(fields > 100, `${fields} classified fields`);
});

test('mvrs/v0.1/FIELDS.md matches the schemas (regenerate: npm run -s mvrs:fields > mvrs/v0.1/FIELDS.md)', () => {
  assert.equal(fs.readFileSync(path.join(mvrs.MVRS_DIR, 'FIELDS.md'), 'utf8'), mvrs.fieldsMarkdown());
});

test('the validator refuses schema keywords it does not implement, and unknown refs', () => {
  assert.throws(() => createValidator([{ $id: 'x', type: 'string', multipleOf: 2 }]), /unsupported schema keyword "multipleOf"/);
  assert.throws(() => createValidator([{ $id: 'x', type: 'string', format: 'email' }]), /unsupported format/);
  assert.throws(() => createValidator([{ $id: 'x', $ref: 'y#/$defs/z' }]), /unknown schema y/);
});

// ── Acme Purchasing POC fixtures ──────────────────────────────────────────

test('Acme POC: every fixture validates against its schema', () => {
  for (const r of records(acme())) {
    const res = mvrs.validateRecord(r);
    assert.equal(res.valid, true, `${r.recordType}: ${JSON.stringify(res.errors)}`);
  }
});

test('Acme POC: the registration set is coherent (identity, limits, binding, signature, replay)', () => {
  const results = mvrs.checkCoherence(acme());
  assert.deepEqual(results.filter((c) => !c.ok), []);
  assert.ok(results.length >= 35);
});

test('Acme POC: the scenario is exactly the one specified', () => {
  const s = acme();
  assert.equal(s.principal.legalName, 'Acme Purchasing LLC');
  assert.equal(s.agent.displayName, 'Acme Purchasing Agent 01');
  assert.deepEqual(s.scope.limits.perTransaction, { currency: 'USD', amountMinor: 50000 });
  assert.deepEqual(s.scope.limits.dailyAggregate, { currency: 'USD', amountMinor: 200000 });
  assert.deepEqual(s.eac.transaction.amount, { currency: 'USD', amountMinor: 47500 });
  assert.equal(s.eac.transaction.counterparty.name, 'Synthetic Vendor B');
  assert.equal(s.eac.fiAuthorization.decision, 'approved');
  assert.ok(s.eac.fiAuthorization.authorizationRef, 'FI-issued authorization reference');
  assert.equal(s.fiPermission.liabilityHolder, 'financial-institution');
});

test('Acme POC: fixtures are unmistakably synthetic and claim no real enrollment or authentication', () => {
  const s = acme();
  for (const r of records(s)) assert.equal(r.environment, 'synthetic', r.recordType);
  assert.equal(s.eac.networkRegistration.status, 'not_enrolled');
  assert.equal(s.eac.networkRegistration.agentEnrollmentRef, undefined);
  assert.match(s.eac.stepUp.provider.partyId, /^synthetic-/);
  const text = JSON.stringify(records(s)).toLowerCase();
  assert.doesNotMatch(text, /koard/, 'no Koard authentication is claimed');
  for (const r of s.eac.riskIntelligence) assert.equal(r.advisory, true);
});

// ── schema rejections ──────────────────────────────────────────────────────

const SCHEMA_REJECTIONS = [
  ['organization without registrationNumber', 'principal', (r) => delete r.registrationNumber, '/registrationNumber'],
  ['individual without consent evidence', 'principal', (r) => { r.principalType = 'individual'; delete r.registrationNumber; delete r.consentRecordIds; }, '/consentRecordIds'],
  ['principal without a representative', 'principal', (r) => { r.authorizedRepresentatives = []; }, '/authorizedRepresentatives'],
  ['third-party operator without agreement', 'agent', (r) => { r.operator.relationship = 'third_party'; }, '/operator/operatorAgreement'],
  ['agent key with a private component', 'agent', (r) => { r.executionKeys[0].publicKeyJwk.d = 'x'.repeat(43); }, '/executionKeys/0/publicKeyJwk/d'],
  ['node issued by someone other than the Registrar', 'node', (r) => { r.issuer = 'ant-resolver-public'; }, '/issuer'],
  ['FI permission with liability moved off the FI', 'fi-permission', (r) => { r.liabilityHolder = 'agentnet'; }, '/liabilityHolder'],
  ['scope version 2 without supersedes', 'scope-capsule', (r) => { r.version = 2; }, '/supersedes'],
  ['attested scope without FI acknowledgement', 'scope-capsule', (r) => delete r.approval.fiAcknowledgementRef, '/approval/fiAcknowledgementRef'],
  ['EAC without transaction binding', 'execution-authorization-capsule', (r) => delete r.transactionDigest, '/transactionDigest'],
  ['EAC that is not single-use', 'execution-authorization-capsule', (r) => { r.replay.singleUse = false; }, '/replay/singleUse'],
  ['EAC living longer than 5 minutes', 'execution-authorization-capsule', (r) => { r.replay.ttlSeconds = 900; }, '/replay/ttlSeconds'],
  ['EAC with a short nonce', 'execution-authorization-capsule', (r) => { r.replay.nonce = 'abc'; }, '/replay/nonce'],
  ['EAC requiring step-up without a result', 'execution-authorization-capsule', (r) => delete r.stepUp, '/stepUp'],
  ['approved EAC without the FI authorization reference', 'execution-authorization-capsule', (r) => delete r.fiAuthorization.authorizationRef, '/fiAuthorization/authorizationRef'],
  ['fractional amount', 'execution-authorization-capsule', (r) => { r.transaction.amount.amountMinor = 475.5; }, '/transaction/amount/amountMinor'],
  ['network "enrolled" without the network\'s reference', 'execution-authorization-capsule', (r) => { r.networkRegistration.status = 'enrolled'; }, '/networkRegistration/agentEnrollmentRef'],
  ['risk intelligence presented as authorizing', 'execution-authorization-capsule', (r) => { r.riskIntelligence[0].advisory = false; }, '/riskIntelligence/0/advisory'],
  ['unknown property (e.g. a card number)', 'execution-authorization-capsule', (r) => { r.pan = '4111111111111111'; }, '/pan'],
];

for (const [name, type, mutate, errPath] of SCHEMA_REJECTIONS) {
  test(`schema rejects: ${name}`, () => {
    const r = clone(records(acme()).find((x) => x.recordType === type));
    mutate(r);
    const res = mvrs.validateRecord(r);
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.path === errPath), `${errPath} not in ${JSON.stringify(res.errors)}`);
  });
}

// ── coherence rejections ──────────────────────────────────────────────────

test('coherence rejects: $525 exceeds the $500 per-transaction scope (even when re-digested)', () => {
  const s = acme();
  s.eac.transaction.amount.amountMinor = 52500;
  s.eac.transactionDigest = mvrs.transactionDigest(s.eac.transaction);
  const f = failed(s);
  assert.ok(f.includes('transaction amount is within the scope per-transaction limit'));
  assert.ok(f.includes('EAC agent signature verifies over the signed content'), 'the agent never signed $525');
});

test('coherence rejects: a substituted transaction no longer matches its digest or signature', () => {
  const s = acme();
  s.eac.transaction.counterparty = { counterpartyId: 'synthetic-vendor-b', name: 'Synthetic Vendor B (lookalike)' };
  const f = failed(s);
  assert.ok(f.includes('EAC transactionDigest matches the transaction'));
  assert.ok(f.includes('EAC agent signature verifies over the signed content'));
});

test('coherence rejects: a counterparty the scope does not allow', () => {
  const s = acme();
  s.scope.allowedCounterparties = s.scope.allowedCounterparties.filter((c) => c.counterpartyId !== 'synthetic-vendor-b');
  assert.ok(failed(s).includes('transaction counterparty is allowed by the scope'));
});

test('coherence rejects: an edited scope breaks its digest and every EAC bound to it', () => {
  const s = acme();
  s.scope.limits.perTransaction.amountMinor = 60000;
  const f = failed(s);
  assert.ok(f.includes('scope contentDigest matches its content'));
  assert.ok(f.includes('EAC binds to this scope version and digest'));
});

test('coherence rejects: scope limits above the FI ceiling', () => {
  const s = acme();
  s.fiPermission.restrictions.dailyAggregateMax.amountMinor = 100000;
  assert.ok(failed(s).includes('scope limits do not exceed the FI permission'));
});

test('coherence rejects: a node owned by a different principal (canonical identity)', () => {
  const s = acme();
  s.node.ownerPrincipalId = crypto.randomUUID();
  assert.ok(failed(s).includes('node is owned by the principal (Registrar owner principal)'));
});

test('coherence rejects: a revoked execution key or a revoked node', () => {
  const s = acme();
  s.agent.executionKeys[0].status = 'revoked';
  assert.ok(failed(s).includes('EAC execution key is an active registered key of the agent'));
  const t = acme();
  t.node.state = 'Revoked';
  assert.ok(failed(t).includes('node was issued by the Registrar and is Active'));
});

test('coherence rejects: a lifetime that disagrees with replay.ttlSeconds', () => {
  const s = acme();
  s.eac.expiresAt = '2027-01-15T15:10:05Z';
  assert.ok(failed(s).includes('EAC lifetime equals replay.ttlSeconds and is at most 5 minutes'));
});

test('coherence rejects: a step-up result bound to another transaction, or a missing FI-required step-up', () => {
  const s = acme();
  s.eac.stepUp.boundTransactionDigest = { alg: 'sha-256', value: '0'.repeat(64) };
  assert.ok(failed(s).includes('step-up result is bound to this transaction'));
  const t = acme();
  t.eac.fiAuthorization.constraints.stepUpRequired = false;
  assert.ok(failed(t).includes('step-up is required when the FI permission demands it'));
});

test('coherence rejects: real-looking references or an enrollment claim inside synthetic data', () => {
  const s = acme();
  s.fiPermission.instrumentRef = { issuer: 'real-bank', ref: 'tok_live_123' };
  assert.ok(failed(s).includes('every external reference and party in synthetic data is marked synthetic'));
  const t = acme();
  t.eac.networkRegistration = { ...t.eac.networkRegistration, status: 'enrolled', agentEnrollmentRef: { issuer: 'synthetic-network', ref: 'synthetic-enrollment' } };
  assert.ok(failed(t).includes('synthetic data claims no network enrollment'));
});
