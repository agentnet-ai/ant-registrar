// src/mvrs/index.js
//
// MVRS v0.1 (docs/MVRS_v0.1.md): schema loading, record validation, the
// canonical digest and signed-content rules, and a COHERENCE check across a
// set of records (references resolve, digests and the agent signature
// verify, amounts sit inside the scope and FI ceilings, replay fields are
// sane, synthetic data is marked as such).
//
// This is validation of registration records and fixtures. Scope authority
// (signed delegation + signed FI permission -> scope) is in
// scopeAuthority.js; Execution Capsule authority in executionAuthority.js.
// The records exchanged with the FI are in fiAuthorization.js.
// Nowhere here is there an authorization decision, a daily-aggregate ledger or
// an FI call: those belong to the FI.
//
// SHARED: ant-resolver-public carries byte-identical copies of src/mvrs/*.js
// and mvrs/v0.1/schemas/*.json. mvrs/v0.1/CONTRACT.sha256 lists their
// digests; both test suites check it (npm run mvrs:contract rewrites it).

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createValidator, canonical } = require('./jsonSchema');

const MVRS_DIR = path.join(__dirname, '..', '..', 'mvrs', 'v0.1');
const SCHEMA_DIR = path.join(MVRS_DIR, 'schemas');
const ID_PREFIX = 'urn:agentnet:mvrs:0.1:';

// recordType → schema id
const RECORD_SCHEMAS = Object.freeze({
  principal: `${ID_PREFIX}principal`,
  agent: `${ID_PREFIX}agent`,
  node: `${ID_PREFIX}node`,
  'fi-permission': `${ID_PREFIX}fi-permission`,
  'consent-disclosure': `${ID_PREFIX}consent-disclosure`,
  'principal-delegation': `${ID_PREFIX}principal-delegation`,
  'scope-capsule': `${ID_PREFIX}scope-capsule`,
  'execution-authorization-capsule': `${ID_PREFIX}execution-authorization-capsule`,
  'fi-authorization-request': `${ID_PREFIX}fi-authorization-request`,
  'fi-authorization-decision': `${ID_PREFIX}fi-authorization-decision`,
  'fi-payment-status': `${ID_PREFIX}fi-payment-status`,
});

// Issuers outside AgentNet ("externally issued" fields).
const EXTERNAL_ISSUERS = Object.freeze(['financial-institution', 'identity-verifier', 'step-up-provider', 'card-network', 'risk-intelligence', 'government-registry']);
const INTERNAL_ISSUERS = Object.freeze(['registrar', 'agentnet', 'principal', 'agent-operator', 'agent']);

// The agent signs exactly these EAC fields; everything else is attached later.
const EAC_SIGNED_FIELDS = Object.freeze([
  'mvrsVersion', 'recordType', 'environment', 'eacId', 'scope', 'evidence', 'principalId', 'agentId', 'nodeId',
  'executionKeyId', 'transaction', 'transactionDigest', 'issuedAt', 'expiresAt', 'replay',
]);
const MAX_EAC_TTL_SECONDS = 300;

function loadSchemas(dir = SCHEMA_DIR) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.schema.json')).sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

let shared = null;
function validator() {
  if (!shared) shared = createValidator(loadSchemas());
  return shared;
}

/** Canonical JSON: keys sorted recursively, no whitespace. Records contain no floats. */
const canonicalJson = (v) => JSON.stringify(canonical(v));
const sha256 = (v) => ({ alg: 'sha-256', value: crypto.createHash('sha256').update(canonicalJson(v)).digest('hex') });
const pick = (o, keys) => keys.reduce((r, k) => { if (o[k] !== undefined) r[k] = o[k]; return r; }, {});
const omit = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

/** Digest a Scope Capsule binds to: everything except contentDigest and status. */
const scopeContentDigest = (scope) => sha256(omit(scope, ['contentDigest', 'status']));
const transactionDigest = (tx) => sha256(tx);
const eacSignedContent = (eac) => canonicalJson(pick(eac, EAC_SIGNED_FIELDS));

function validateRecord(record) {
  const type = record && record.recordType;
  const id = RECORD_SCHEMAS[type];
  if (!id) return { valid: false, errors: [{ path: '/recordType', message: `unknown recordType ${JSON.stringify(type)}` }] };
  return validator().validate(id, record);
}

function verifyEacSignature(eac, agent) {
  const key = (agent.executionKeys || []).find((k) => k.keyId === eac.agentSignature.keyId);
  if (!key) return false;
  try {
    const pub = crypto.createPublicKey({ key: key.publicKeyJwk, format: 'jwk' });
    return crypto.verify(null, Buffer.from(eacSignedContent(eac)), pub, Buffer.from(eac.agentSignature.value, 'base64url'));
  } catch {
    return false;
  }
}

/**
 * External references and parties in `records`, and those not marked
 * synthetic. Synthetic data must be unmistakable wherever it travels.
 */
function syntheticMarking(records) {
  let refs = 0;
  const unmarked = [];
  const see = (...ids) => { refs += 1; if (!ids.every((x) => x.startsWith('synthetic'))) unmarked.push(ids.join('/')); };
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== 'object') return;
    if (typeof v.issuer === 'string' && typeof v.ref === 'string') see(v.issuer, v.ref);
    if (typeof v.partyId === 'string') see(v.partyId);
    Object.values(v).forEach(walk);
  };
  walk(records);
  return { refs, unmarked };
}

/**
 * Cross-record coherence of one registration set:
 *   { principal, agent, node, fiPermission, consents: [], scope, eac }
 * Returns a list of { check, ok, detail }.
 */
function checkCoherence(set) {
  const out = [];
  const check = (name, ok, detail = '') => out.push({ check: name, ok: Boolean(ok), detail });
  const { principal: p, agent: a, node: n, fiPermission: f, scope: s, eac: e } = set;
  const consents = set.consents || [];
  const le = (x, y) => x.currency === y.currency && x.amountMinor <= y.amountMinor;
  const t = (v) => Date.parse(v);
  const activeRep = (id) => p.authorizedRepresentatives.some((r) => r.representativeId === id && r.status === 'active');

  // Identity: one principal, one Registrar-issued node, one agent.
  check('node is owned by the principal (Registrar owner principal)', n.ownerPrincipalId === p.principalId);
  check('node was issued by the Registrar and is Active', n.issuer === 'ant-registrar' && n.state === 'Active');
  check('agent belongs to the principal and is addressed by the node', a.principalId === p.principalId && a.nodeId === n.nodeId);
  check('agent was registered by an active authorized representative', activeRep(a.registeredBy));
  for (const c of consents) {
    check(`consent ${c.consentRecordId} is the principal's, by an active representative`, c.principalId === p.principalId && activeRep(c.representativeId) && !c.withdrawnAt);
  }

  // FI permission: issued by an FI the principal banks with, for this agent.
  check('FI permission names this principal and agent', f.principalId === p.principalId && f.agentId === a.agentId);
  check('FI permission comes from an FI the principal has a relationship with', p.fiRelationships.some((r) => r.fi.partyId === f.fi.partyId));
  check('FI permission is active and FI-liable', f.status === 'active' && f.liabilityHolder === 'financial-institution');

  // Scope: inside the FI ceiling, approved with provenance.
  check('scope names this principal, agent, node and FI permission',
    s.principalId === p.principalId && s.agentId === a.agentId && s.nodeId === n.nodeId
      && s.fiPermission.permissionId === f.permissionId && canonicalJson(s.fiPermission.permissionRef) === canonicalJson(f.permissionRef));
  check('scope limits do not exceed the FI permission',
    le(s.limits.perTransaction, f.restrictions.perTransactionMax) && le(s.limits.dailyAggregate, f.restrictions.dailyAggregateMax)
      && f.restrictions.currencies.includes(s.limits.perTransaction.currency));
  check('scope per-transaction limit does not exceed its daily aggregate', le(s.limits.perTransaction, s.limits.dailyAggregate));
  check('scope purposes are within the agent\'s declared purposes', s.purposeCodes.every((c) => a.declaredPurpose.purposeCodes.includes(c)));
  check('scope validity lies within the FI permission', t(s.validFrom) >= t(f.issuedAt) && t(s.validUntil) <= t(f.expiresAt) && t(s.validFrom) < t(s.validUntil));
  check('scope was approved by an active authorized representative', activeRep(s.approval.approvedBy));
  check('scope approval consent, if referenced, exists', !s.approval.consentRecordId || consents.some((c) => c.consentRecordId === s.approval.consentRecordId));
  const sd = scopeContentDigest(s);
  check('scope contentDigest matches its content', s.contentDigest.value === sd.value, sd.value);

  // EAC: bound to the exact scope, signed, single-use, inside every limit.
  const tx = e.transaction;
  check('EAC binds to this scope version and digest', e.scope.scopeCapsuleId === s.scopeCapsuleId && e.scope.version === s.version && e.scope.contentDigest.value === sd.value);
  check('EAC names the same principal, agent and node', e.principalId === p.principalId && e.agentId === a.agentId && e.nodeId === n.nodeId);
  check('EAC transactionDigest matches the transaction', e.transactionDigest.value === transactionDigest(tx).value);
  const key = a.executionKeys.find((k) => k.keyId === e.executionKeyId);
  check('EAC execution key is an active registered key of the agent',
    Boolean(key) && key.status === 'active' && e.agentSignature.keyId === e.executionKeyId
      && t(key.notBefore) <= t(e.issuedAt) && (!key.notAfter || t(e.expiresAt) <= t(key.notAfter)));
  check('EAC agent signature verifies over the signed content', verifyEacSignature(e, a));
  const ttl = (t(e.expiresAt) - t(e.issuedAt)) / 1000;
  check('EAC lifetime equals replay.ttlSeconds and is at most 5 minutes', ttl === e.replay.ttlSeconds && ttl > 0 && ttl <= MAX_EAC_TTL_SECONDS, `${ttl}s`);
  check('EAC is single-use with a nonce', e.replay.singleUse === true && typeof e.replay.nonce === 'string');
  check('EAC lies within the scope validity', t(e.issuedAt) >= t(s.validFrom) && t(e.expiresAt) <= t(s.validUntil));
  check('transaction amount is within the scope per-transaction limit', le(tx.amount, s.limits.perTransaction), `${tx.amount.amountMinor} <= ${s.limits.perTransaction.amountMinor}`);
  check('transaction amount is within the scope daily aggregate (single transaction; no ledger in v0.1)', le(tx.amount, s.limits.dailyAggregate));
  check('transaction amount is within the FI per-transaction maximum', le(tx.amount, f.restrictions.perTransactionMax));
  check('transaction purpose is in scope', s.purposeCodes.includes(tx.purposeCode));
  check('transaction counterparty is allowed by the scope',
    !s.allowedCounterparties || s.allowedCounterparties.some((c) => c.counterpartyId === tx.counterparty.counterpartyId));
  check('FI authorization comes from the permission\'s FI', e.fiAuthorization.fi.partyId === f.fi.partyId);
  const stepUpDue = Boolean(f.restrictions.stepUpAboveAmount) && tx.amount.amountMinor > f.restrictions.stepUpAboveAmount.amountMinor;
  check('step-up is required when the FI permission demands it', !stepUpDue || e.fiAuthorization.constraints.stepUpRequired === true);
  if (e.stepUp) {
    check('step-up result is bound to this transaction', e.stepUp.boundTransactionDigest.value === e.transactionDigest.value);
    check('step-up was performed by an active representative and passed', activeRep(e.stepUp.subject.subjectId) && e.stepUp.result === 'passed');
  }
  if (e.fiAuthorization.decision === 'approved' && e.fiAuthorization.constraints.approvedAmount) {
    check('FI-approved amount covers the transaction', le(tx.amount, e.fiAuthorization.constraints.approvedAmount));
  }
  for (const r of e.riskIntelligence || []) check(`risk signal from ${r.provider.partyId} is advisory only`, r.advisory === true);

  // Synthetic data must say so everywhere it could be mistaken for real.
  const records = [p, a, n, f, s, e, ...consents];
  const env = p.environment;
  check('every record has the same environment', records.every((r) => r.environment === env), env);
  if (env === 'synthetic') {
    const { refs, unmarked } = syntheticMarking(records);
    check('every external reference and party in synthetic data is marked synthetic', refs > 0 && unmarked.length === 0, `${refs} refs`);
    const nr = e.networkRegistration;
    check('synthetic data claims no network enrollment', !nr || nr.status === 'not_enrolled');
  }
  return out;
}

/** Field classification of every record and profile, generated from the schemas (mvrs/v0.1/FIELDS.md). */
function fieldsMarkdown() {
  const lines = [
    '# MVRS v0.1 field classification',
    '',
    'Generated from the schemas by `npm run mvrs:fields`; `test/mvrs.test.js` fails if this file drifts.',
    '"External" marks fields issued by a party outside AgentNet. Every record also carries `mvrsVersion`,',
    '`recordType` (or `profile`) and `environment`, omitted below.',
  ];
  const header = new Set(['mvrsVersion', 'recordType', 'environment', 'profile']);
  for (const s of loadSchemas().filter((x) => x.properties)) {
    lines.push('', `## ${s.title}`, '', '| Field | Presence | Issued by | External |', '|---|---|---|---|');
    for (const [name, p] of Object.entries(s.properties)) {
      if (header.has(name)) continue;
      const c = p['x-mvrs'];
      const presence = c.presence === 'conditional' ? `conditional: ${c.condition}` : c.presence;
      lines.push(`| \`${name}\` | ${presence} | ${c.issuer} | ${EXTERNAL_ISSUERS.includes(c.issuer) ? 'yes' : ''} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

// Files kept byte-identical in ant-registrar and ant-resolver-public.
const CONTRACT_FILE = path.join(MVRS_DIR, 'CONTRACT.sha256');
function contractManifest() {
  const root = path.join(MVRS_DIR, '..', '..');
  const files = [
    ...fs.readdirSync(__dirname).filter((f) => f.endsWith('.js')).map((f) => `src/mvrs/${f}`),
    ...fs.readdirSync(SCHEMA_DIR).filter((f) => f.endsWith('.schema.json')).map((f) => `mvrs/v0.1/schemas/${f}`),
  ].sort();
  return files.map((f) => `${crypto.createHash('sha256').update(fs.readFileSync(path.join(root, f))).digest('hex')}  ${f}\n`).join('');
}

module.exports = {
  CONTRACT_FILE,
  contractManifest,
  fieldsMarkdown,
  MVRS_DIR,
  SCHEMA_DIR,
  RECORD_SCHEMAS,
  EXTERNAL_ISSUERS,
  INTERNAL_ISSUERS,
  EAC_SIGNED_FIELDS,
  MAX_EAC_TTL_SECONDS,
  loadSchemas,
  validator,
  validateRecord,
  canonicalJson,
  sha256,
  scopeContentDigest,
  transactionDigest,
  eacSignedContent,
  verifyEacSignature,
  syntheticMarking,
  checkCoherence,
};
