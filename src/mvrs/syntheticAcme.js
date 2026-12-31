// src/mvrs/syntheticAcme.js
//
// SYNTHETIC. The Acme Purchasing POC as signed ANR-005 requests and records,
// for tests and e2e/registration. Keys are generated per call, held in memory
// and never written anywhere. Names match mvrs/v0.1/fixtures/acme-poc; every
// external reference is marked synthetic and every approval says it is one.
//
// SHARED with ant-resolver-public (see index.js). Never loaded by a server.

'use strict';

const crypto = require('crypto');
const mvrs = require('./index');
const authority = require('./scopeAuthority');
const execution = require('./executionAuthority');

const usd = (dollars) => ({ currency: 'USD', amountMinor: Math.round(dollars * 100) });
const FI = Object.freeze({ partyId: 'synthetic-fi-first-example-bank', partyType: 'financial-institution', name: 'Synthetic First Example Bank (nonproduction)' });
const VENDOR_A = Object.freeze({ counterpartyId: 'synthetic-vendor-a', name: 'Synthetic Vendor A' });
const VENDOR_B = Object.freeze({ counterpartyId: 'synthetic-vendor-b', name: 'Synthetic Vendor B' });
const HOUR = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();

function newKey(keyId) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { keyId, privateKey, jwk: publicKey.export({ format: 'jwk' }) };
}
const signed = (record, key) => ({ record, signature: authority.signRecord(record, key) });

const SYNTHETIC_LEDGER = '00000000-0000-1000-8000-00000000acce'; // no such ledger: pass the real one to use its capsules

function createAcme({ principalId = crypto.randomUUID(), now = Date.now(), ledgerId = SYNTHETIC_LEDGER } = {}) {
  const repId = crypto.randomUUID();
  const tag = crypto.randomBytes(4).toString('hex');
  const keys = { rep: newKey(`rep-key-${tag}`), agent: newKey(`agent-key-${tag}`), fi: newKey(`synthetic-fi-${tag}`) };
  const evidence = (kind) => ({ evidenceId: crypto.randomUUID(), kind, digest: mvrs.sha256({ synthetic: kind }), capturedAt: iso(now), storedBy: 'agentnet' });

  function principalRequest(overrides = {}) {
    const registration = {
      requestType: 'principal-registration', requestId: crypto.randomUUID(), environment: 'synthetic', principalId, requestedAt: iso(now),
      principalType: 'organization', legalName: 'Acme Purchasing LLC', jurisdiction: { country: 'US', region: 'DE' },
      registrationNumber: { issuer: 'synthetic-state-registry', ref: 'synthetic-de-llc-0000001' },
      identityVerification: {
        verifier: { partyId: 'synthetic-kyb-verifier', partyType: 'identity-verifier', name: 'Synthetic KYB Verifier (nonproduction)' },
        verificationRef: { issuer: 'synthetic-kyb-verifier', ref: 'synthetic-kyb-report-acme-0001' }, method: 'kyb', assuranceLevel: 'substantial', verifiedAt: iso(now),
      },
      authorizedRepresentatives: [{
        representativeId: repId, name: 'Pat Synthetic', role: 'Purchasing Director', authorityEvidence: evidence('authority_document'),
        identityVerificationRef: { issuer: 'synthetic-kyb-verifier', ref: 'synthetic-kyc-report-rep-0001' }, status: 'active',
      }],
      fiRelationships: [{ fi: { ...FI }, relationshipRef: { issuer: FI.partyId, ref: 'synthetic-customer-ref-acme-0001' } }],
      approvalKeys: [{ keyId: keys.rep.keyId, representativeId: repId, publicKeyJwk: keys.rep.jwk }],
      ...overrides,
    };
    return { registration, signatures: [authority.signRecord(registration, keys.rep)] };
  }

  function agentRequest(overrides = {}, { approver = keys.rep, agentKey = keys.agent } = {}) {
    const registration = {
      requestType: 'agent-registration', requestId: crypto.randomUUID(), environment: 'synthetic', principalId, requestedAt: iso(now),
      displayName: 'Acme Purchasing Agent 01',
      operator: { operator: { partyId: 'synthetic-acme-it-operations', partyType: 'agent-operator', name: 'Acme Purchasing LLC IT Operations (synthetic)' }, relationship: 'principal_operated' },
      declaredPurpose: { purposeCodes: ['procurement'], description: 'Vendor purchasing: office and operating supplies from approved vendors for Acme Purchasing LLC (synthetic).' },
      executionKeys: [{ keyId: agentKey.keyId, algorithm: 'Ed25519', publicKeyJwk: agentKey.jwk, use: 'execution-authorization', notBefore: iso(now) }],
      registeredBy: repId,
      ...overrides,
    };
    return { registration, approval: authority.signRecord(registration, approver), keyProofs: [authority.signRecord(registration, agentKey)] };
  }

  /** Deliberately wider than the FI permission ($750, wire), so the intersection is visible. */
  function delegation(agent, overrides = {}, key = keys.rep) {
    return signed({
      mvrsVersion: '0.1', recordType: 'principal-delegation', environment: 'synthetic', delegationId: crypto.randomUUID(),
      principalId, agentId: agent.agentId, nodeId: agent.nodeId, fi: { ...FI }, approvedBy: repId,
      statement: 'SYNTHETIC APPROVAL, NOT A REAL ONE: Pat Synthetic approves Acme Purchasing Agent 01 to initiate vendor payments within these limits.',
      actions: ['initiate_vendor_payment'], paymentRails: ['card', 'ach', 'stablecoin', 'wire'], purposeCodes: ['procurement'],
      limits: { perTransaction: usd(750), dailyAggregate: usd(2000) }, allowedCounterparties: [{ ...VENDOR_A }, { ...VENDOR_B }],
      validFrom: iso(now - HOUR), validUntil: iso(now + 60 * 24 * HOUR), approvedAt: iso(now - HOUR),
      ...overrides,
    }, key);
  }

  /** The FI's record: $500 per transaction, $2,000 per day, card / ACH / stablecoin. */
  function fiPermission(agent, delegationRecord, overrides = {}, key = keys.fi) {
    const { restrictions, ...rest } = overrides;
    return signed({
      mvrsVersion: '0.1', recordType: 'fi-permission', environment: 'synthetic', permissionId: crypto.randomUUID(), fi: { ...FI },
      permissionRef: { issuer: FI.partyId, ref: `synthetic-permission-acme-agent01-${crypto.randomBytes(4).toString('hex')}` },
      principalId, agentId: agent.agentId, instrumentRef: { issuer: FI.partyId, ref: 'synthetic-instrument-token-0001' },
      restrictions: { currencies: ['USD'], perTransactionMax: usd(500), dailyAggregateMax: usd(2000), paymentRails: ['card', 'ach', 'stablecoin'], actions: ['initiate_vendor_payment'], ...restrictions },
      delegation: authority.delegationRef(delegationRecord),
      riskPolicyRef: { issuer: FI.partyId, ref: 'synthetic-risk-policy-agentic-commerce-v1' },
      liabilityHolder: 'financial-institution', status: 'active', issuedAt: iso(now - HOUR), effectiveAt: iso(now - HOUR), expiresAt: iso(now + 30 * 24 * HOUR),
      ...rest,
    }, key);
  }

  /** The publication request body for one scope version. `edit(scope)` tampers before the digest is recomputed. */
  function publication(agent, { previous = null, d = {}, p = {}, edit = null } = {}) {
    const del = delegation(agent, d);
    const perm = fiPermission(agent, del.record, p);
    let scope = authority.buildScopeCapsule({ previous, delegation: del.record, permission: perm.record });
    if (edit) { scope = JSON.parse(JSON.stringify(scope)); edit(scope); scope.contentDigest = mvrs.scopeContentDigest(scope); }
    return envelope(scope, { delegation: del, fiPermission: perm }, previous);
  }

  const envelope = (scope, evidenceSet, previous = null) => ({
    capsule: {
      '@context': 'https://schema.agentnet.ai/v2', '@type': 'agentnet:ScopeCapsule', capsule_uri: `agentnet://scope/${scope.scopeCapsuleId}/v${scope.version}`,
      metadata: {
        publisher: 'synthetic-acme-publisher', node_id: scope.nodeId, version: String(scope.version),
        provenance: { source: 'synthetic ANR-005 POC' }, resolvability: { status: 'restricted', scope: 'owner', historical_resolution: 'denied' },
      },
      data: scope,
    },
    evidence: evidenceSet,
    ...(previous ? { supersedes: `agentnet://scope/${previous.scopeCapsuleId}/v${previous.version}` } : {}),
  });

  /** $475 to Vendor B. A verification fixture only: nothing is ever paid. */
  const transaction = (overrides = {}) => ({ amount: usd(475), counterpartyId: VENDOR_B.counterpartyId, paymentRail: 'ach', action: 'initiate_vendor_payment', purposeCode: 'procurement', ...overrides });

  /** The same payment as a complete MVRS transaction instruction, and a capsule for it. */
  const instruction = (overrides = {}) => ({
    transactionRef: `synthetic-invoice-${crypto.randomBytes(6).toString('hex')}`, amount: usd(475), counterparty: { ...VENDOR_B },
    beneficiaryAccountRef: { issuer: 'synthetic-bank-b', ref: 'synthetic-account-token-b-0001' },
    paymentRail: 'ach', action: 'initiate_vendor_payment', purposeCode: 'procurement', initiatedAt: iso(Date.now()), ...overrides,
  });
  const executionCapsule = (scope, tx = instruction(), options = {}) => execution.issueExecutionCapsule({ scope, transaction: tx, agentKey: keys.agent, ledgerId, ...options });
  /** A signed request to revoke an approval key. */
  function keyRevocation(keyId, { signer = keys.rep, ...overrides } = {}) {
    const revocation = { requestType: 'approval-key-revocation', requestId: crypto.randomUUID(), environment: 'synthetic', principalId, requestedAt: iso(Date.now()), keyId, reasonCode: 'key_compromise', ...overrides };
    return { revocation, signature: authority.signRecord(revocation, signer) };
  }

  return { instruction, executionCapsule, keyRevocation, principalId, repId, keys, principalRequest, agentRequest, delegation, fiPermission, publication, envelope, transaction, signed };
}

module.exports = { createAcme, newKey, usd, FI, VENDOR_A, VENDOR_B };
