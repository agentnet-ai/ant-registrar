// src/mvrs/scopeAuthority.js
//
// Scope authority (ANR-005, docs/REGISTRATION_CONTRACT.md). Pure functions, no
// I/O and no clock of their own.
//
// A Scope Capsule is the INTERSECTION of two signed sources of authority:
//   * a principal-delegation record, signed by an authorized representative;
//   * an fi-permission record, signed by the financial institution.
// It can narrow either and widen neither. Anything one source leaves
// unrestricted is restricted by the other, and an FI restriction the scope
// has no narrower form for is carried verbatim (scope.fiRestrictions).
//
// Nothing here decides a payment. checkTransaction() answers "is this inside
// the published scope?"; the FI answers "is it approved?".
//
// SHARED with ant-resolver-public (see index.js).

'use strict';

const crypto = require('crypto');
const { canonicalJson, sha256, scopeContentDigest } = require('./index');

// Domain separation: a signature over a record can never be read as a
// signature over anything else an MVRS key signs (for example an EAC).
const SIGNING_CONTEXT = 'agentnet:mvrs:0.1:signed-record\n';
const message = (record) => Buffer.from(SIGNING_CONTEXT + canonicalJson(record), 'utf8');

const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const t = (v) => Date.parse(v);
const fail = (code, msg) => Object.assign(new Error(msg), { code });

/** { alg, keyId, value }: detached Ed25519 signature over the canonical record. */
function signRecord(record, { keyId, privateKey }) {
  return { alg: 'Ed25519', keyId, value: crypto.sign(null, message(record), privateKey).toString('base64url') };
}

function verifyRecordSignature(record, signature, publicKeyJwk) {
  if (!signature || signature.alg !== 'Ed25519' || typeof signature.value !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature.value)) return false;
  try {
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKeyJwk.x }, format: 'jwk' });
    return crypto.verify(null, message(record), key, Buffer.from(signature.value, 'base64url'));
  } catch {
    return false;
  }
}

const recordDigest = (record) => sha256(record);
const delegationRef = (d) => ({ delegationId: d.delegationId, recordDigest: recordDigest(d) });

// ── intersection ───────────────────────────────────────────────────────────

const CARRIED = ['merchantCategoryCodes', 'countries', 'stepUpAboveAmount'];

const effectiveFrom = (p) => p.effectiveAt || p.issuedAt;

function minMoney(...values) {
  if (new Set(values.map((v) => v.currency)).size !== 1) throw fail('SCOPE_CURRENCY_MISMATCH', 'the delegation and the FI permission use different currencies');
  return { currency: values[0].currency, amountMinor: Math.min(...values.map((v) => v.amountMinor)) };
}

function common(a, b, what) {
  const out = a.filter((x) => (b || []).includes(x));
  if (out.length === 0) throw fail('SCOPE_NO_COMMON_AUTHORITY', `the delegation and the FI permission share no ${what}`);
  return out;
}

/** The widest authority both sources grant. Throws when they share none. */
function intersectAuthority(delegation, permission) {
  const r = permission.restrictions;
  const dailyAggregate = minMoney(delegation.limits.dailyAggregate, r.dailyAggregateMax);
  const perTransaction = minMoney(delegation.limits.perTransaction, r.perTransactionMax, dailyAggregate);
  if (!r.currencies.includes(perTransaction.currency)) throw fail('SCOPE_CURRENCY_MISMATCH', 'the FI permission does not allow the delegated currency');

  let allowedCounterparties = delegation.allowedCounterparties || r.allowedCounterparties;
  if (delegation.allowedCounterparties && r.allowedCounterparties) {
    allowedCounterparties = delegation.allowedCounterparties.filter((c) => r.allowedCounterparties.some((f) => f.counterpartyId === c.counterpartyId));
    if (allowedCounterparties.length === 0) throw fail('SCOPE_NO_COMMON_AUTHORITY', 'the delegation and the FI permission share no beneficiary');
  }
  const from = Math.max(t(delegation.validFrom), t(effectiveFrom(permission)));
  const until = Math.min(t(delegation.validUntil), t(permission.expiresAt));
  if (!(from < until)) throw fail('SCOPE_NO_COMMON_AUTHORITY', 'the delegation and the FI permission are never valid at the same time');

  const carried = {};
  for (const k of CARRIED) if (r[k] !== undefined) carried[k] = r[k];
  const zone = delegation.limits.dailyWindowTimeZone;
  return {
    limits: { perTransaction, dailyAggregate, ...(zone ? { dailyWindowTimeZone: zone } : {}) },
    actions: common(delegation.actions, r.actions, 'action'),
    paymentRails: common(delegation.paymentRails, r.paymentRails, 'payment rail'),
    purposeCodes: [...delegation.purposeCodes],
    ...(allowedCounterparties ? { allowedCounterparties } : {}),
    ...(Object.keys(carried).length ? { fiRestrictions: carried } : {}),
    validFrom: new Date(from).toISOString(),
    validUntil: new Date(until).toISOString(),
  };
}

/** Build the Scope Capsule for one delegation and the FI permission acknowledging it. */
function buildScopeCapsule({ scopeCapsuleId = crypto.randomUUID(), previous = null, delegation, permission }) {
  const scope = {
    mvrsVersion: '0.1',
    recordType: 'scope-capsule',
    environment: delegation.environment,
    scopeCapsuleId: previous ? previous.scopeCapsuleId : scopeCapsuleId,
    version: previous ? previous.version + 1 : 1,
    ...(previous ? { supersedes: { version: previous.version, contentDigest: previous.contentDigest } } : {}),
    principalId: delegation.principalId,
    agentId: delegation.agentId,
    nodeId: delegation.nodeId,
    fiPermission: { permissionId: permission.permissionId, permissionRef: permission.permissionRef },
    ...intersectAuthority(delegation, permission),
    authority: { delegation: delegationRef(delegation), fiPermissionDigest: recordDigest(permission) },
    approval: {
      approvedBy: delegation.approvedBy,
      approvalMethod: 'signed_attestation',
      approvedAt: delegation.approvedAt,
      approvalEvidence: {
        evidenceId: delegation.delegationId, kind: 'signed_attestation', digest: recordDigest(delegation), capturedAt: delegation.approvedAt, storedBy: 'agentnet',
      },
      // The FI signed a permission naming this exact delegation.
      fiAcknowledgementRef: permission.permissionRef,
    },
    status: 'active',
  };
  scope.contentDigest = scopeContentDigest(scope);
  return scope;
}

// ── verification ───────────────────────────────────────────────────────────

const moneyWithin = (a, b) => a.currency === b.currency && a.amountMinor <= b.amountMinor;
const subset = (a, b) => a.every((x) => (b || []).includes(x));

/**
 * Is `scope` within BOTH sources, and does it name them exactly? Assumes all
 * three records are schema-valid and both signatures verified. Returns
 * [{ code, message }]; empty means the scope expands neither authority.
 */
function checkScopeAuthority({ scope: s, delegation: d, permission: p }) {
  const out = [];
  const need = (ok, code, msg) => { if (!ok) out.push({ code, message: msg }); };
  const r = p.restrictions;

  for (const k of ['environment', 'principalId', 'agentId']) need(s[k] === d[k] && s[k] === p[k], 'SCOPE_BINDING_MISMATCH', `${k} differs between the scope, the delegation and the FI permission`);
  need(s.nodeId === d.nodeId, 'SCOPE_BINDING_MISMATCH', 'nodeId differs between the scope and the delegation');
  need(d.fi.partyId === p.fi.partyId && p.permissionRef.issuer === p.fi.partyId, 'SCOPE_BINDING_MISMATCH', 'the delegation is addressed to a different FI than the one that issued the permission');
  need(Boolean(p.delegation) && same(p.delegation, delegationRef(d)), 'FI_PERMISSION_DELEGATION_MISMATCH', 'the FI permission does not acknowledge this delegation');
  need(Boolean(s.authority) && same(s.authority, { delegation: delegationRef(d), fiPermissionDigest: recordDigest(p) }), 'SCOPE_PROVENANCE_MISMATCH', 'scope.authority does not name the supplied records');
  need(same(s.fiPermission, { permissionId: p.permissionId, permissionRef: p.permissionRef }), 'SCOPE_PROVENANCE_MISMATCH', 'scope.fiPermission does not name the supplied FI permission');
  need(s.approval.approvedBy === d.approvedBy && t(s.approval.approvedAt) === t(d.approvedAt) && s.approval.approvalMethod === 'signed_attestation'
    && s.approval.approvalEvidence.evidenceId === d.delegationId && s.approval.approvalEvidence.digest.value === recordDigest(d).value
    && same(s.approval.fiAcknowledgementRef, p.permissionRef), 'SCOPE_PROVENANCE_MISMATCH', 'scope.approval does not match the signed delegation');
  need(s.contentDigest.value === scopeContentDigest(s).value, 'SCOPE_DIGEST_MISMATCH', 'contentDigest does not match the scope');

  const D = 'SCOPE_EXCEEDS_DELEGATION';
  const F = 'SCOPE_EXCEEDS_FI_PERMISSION';
  for (const k of ['perTransaction', 'dailyAggregate']) {
    need(moneyWithin(s.limits[k], d.limits[k]), D, `limits.${k} is above the delegated limit`);
    need(moneyWithin(s.limits[k], r[`${k}Max`]), F, `limits.${k} is above the FI maximum`);
    need(r.currencies.includes(s.limits[k].currency), F, `limits.${k} uses a currency the FI does not permit`);
  }
  need(moneyWithin(s.limits.perTransaction, s.limits.dailyAggregate), 'SCOPE_LIMITS_INCONSISTENT', 'the per-transaction limit is above the daily aggregate');
  need((s.limits.dailyWindowTimeZone || 'UTC') === (d.limits.dailyWindowTimeZone || 'UTC'), D, 'the daily window differs from the delegated one');
  for (const k of ['actions', 'paymentRails']) {
    need(Array.isArray(s[k]), 'SCOPE_INCOMPLETE', `${k} is required`);
    need(subset(s[k] || [], d[k]), D, `${k} includes a value that was not delegated`);
    need(subset(s[k] || [], r[k]), F, `${k} includes a value the FI does not permit`);
  }
  need(subset(s.purposeCodes, d.purposeCodes), D, 'purposeCodes includes a purpose that was not delegated');
  if (d.allowedCounterparties) {
    need(Boolean(s.allowedCounterparties) && s.allowedCounterparties.every((c) => d.allowedCounterparties.some((x) => same(x, c))), D, 'allowedCounterparties is wider than the delegation');
  }
  if (r.allowedCounterparties) {
    need(Boolean(s.allowedCounterparties) && s.allowedCounterparties.every((c) => r.allowedCounterparties.some((x) => x.counterpartyId === c.counterpartyId)), F, 'allowedCounterparties is wider than the FI permission');
  }
  for (const k of CARRIED) need(same({ v: (s.fiRestrictions || {})[k] }, { v: r[k] }), F, `fiRestrictions.${k} is not the FI's restriction`);
  need(t(s.validFrom) < t(s.validUntil), 'SCOPE_VALIDITY_INVALID', 'validFrom is not before validUntil');
  need(t(s.validFrom) >= t(d.validFrom) && t(s.validUntil) <= t(d.validUntil), D, 'the validity window is wider than the delegation');
  need(t(s.validFrom) >= t(effectiveFrom(p)) && t(s.validUntil) <= t(p.expiresAt), F, 'the validity window is wider than the FI permission');
  return out;
}

/** null when the scope is in its validity window at `now` (epoch ms), else a denial code. */
function scopeWindowDenial(scope, now) {
  if (!(now >= t(scope.validFrom))) return 'SCOPE_NOT_YET_VALID';
  if (!(now < t(scope.validUntil))) return 'SCOPE_EXPIRED';
  return null;
}

/**
 * Is one proposed transaction inside the scope? null, or the first denial code.
 *   tx = { amount: { currency, amountMinor }, counterpartyId, paymentRail,
 *          action, purposeCode, merchantCategoryCode?, country? }
 * The daily aggregate is checked against this one transaction only: the FI's
 * ledger is authoritative for the running total.
 */
function checkTransaction(scope, tx) {
  const a = tx && tx.amount;
  if (!a || typeof a.currency !== 'string' || !Number.isSafeInteger(a.amountMinor) || a.amountMinor <= 0) return 'TRANSACTION_INVALID';
  for (const k of ['counterpartyId', 'paymentRail', 'action', 'purposeCode']) if (typeof tx[k] !== 'string' || tx[k] === '') return 'TRANSACTION_INVALID';
  if (a.currency !== scope.limits.perTransaction.currency) return 'CURRENCY_NOT_IN_SCOPE';
  if (a.amountMinor > scope.limits.perTransaction.amountMinor || a.amountMinor > scope.limits.dailyAggregate.amountMinor) return 'AMOUNT_EXCEEDS_SCOPE';
  if (!(scope.actions || []).includes(tx.action)) return 'ACTION_NOT_IN_SCOPE';
  if (!(scope.paymentRails || []).includes(tx.paymentRail)) return 'PAYMENT_RAIL_NOT_IN_SCOPE';
  if (!scope.purposeCodes.includes(tx.purposeCode)) return 'PURPOSE_NOT_IN_SCOPE';
  if (scope.allowedCounterparties && !scope.allowedCounterparties.some((c) => c.counterpartyId === tx.counterpartyId)) return 'COUNTERPARTY_NOT_IN_SCOPE';
  const fi = scope.fiRestrictions || {};
  const mcc = fi.merchantCategoryCodes;
  // A restriction that cannot be evaluated is not satisfied.
  if (mcc && (!tx.merchantCategoryCode || (mcc.allow && !mcc.allow.includes(tx.merchantCategoryCode)) || (mcc.deny || []).includes(tx.merchantCategoryCode))) return 'MERCHANT_CATEGORY_NOT_IN_SCOPE';
  if (fi.countries && !fi.countries.includes(tx.country)) return 'COUNTRY_NOT_IN_SCOPE';
  return null;
}

/** The FI permission requires step-up authentication for this amount. */
function stepUpRequired(scope, tx) {
  const above = scope.fiRestrictions && scope.fiRestrictions.stepUpAboveAmount;
  return Boolean(above) && !(tx.amount.currency === above.currency && tx.amount.amountMinor <= above.amountMinor);
}

module.exports = {
  signRecord,
  verifyRecordSignature,
  recordDigest,
  delegationRef,
  intersectAuthority,
  buildScopeCapsule,
  checkScopeAuthority,
  scopeWindowDenial,
  checkTransaction,
  stepUpRequired,
};
