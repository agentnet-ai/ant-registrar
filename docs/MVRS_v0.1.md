# MVRS v0.1 — Minimum Viable Registration Schema

Status: **draft for the synthetic principal/agent POC** (ANR-004). This is not a
published ANS standard; it lives with the Registrar until the FI-facing
semantics are confirmed (see [Open questions](#open-questions)).

| Artifact | Location |
|---|---|
| JSON Schemas (2020-12) | `mvrs/v0.1/schemas/*.schema.json` |
| Field classification (generated) | `mvrs/v0.1/FIELDS.md` |
| Synthetic POC fixtures | `mvrs/v0.1/fixtures/acme-poc/` |
| Validator and coherence checks | `src/mvrs/` |
| CLI | `npm run mvrs:validate`, `npm run mvrs:fields` |
| Tests | `test/mvrs.test.js` |

## Roles

These rules govern every field below.

| Party | Owns | In MVRS |
|---|---|---|
| **Financial institution (FI)** | Permissions, risk policy, authorization responses, liability | Every permission, restriction, authorization decision and FI reference is FI-issued. `liabilityHolder` is fixed to `financial-institution`. |
| **AgentNet** (Registrar and services) | Identity registration, representation of FI-approved authority, compliance verification, evidence retention | Issues principal, agent and Node identifiers. Records approvals, consent and digests. Stores evidence (`storedBy: agentnet`). |
| **Risk intelligence** (for example FirstSi) | Risk signals | Optional `riskIntelligence[]` on an EAC, `advisory: true` enforced by the schema. A risk signal never authorizes a payment. |
| **Step-up provider** (for example Koard) | Authentication of a human representative | An optional provider-neutral profile. AgentNet records the result; it does not authenticate. |
| **Card networks** (Visa, Mastercard, others) | Agent enrollment programs and tokens | An optional profile. `enrolled` cannot be asserted without the network's own reference. |

The Registrar is the **only** Node issuer. A Node record's `issuer` is the
constant `ant-registrar`, and `ownerPrincipalId` is the Registrar's immutable
owner principal UUID: the canonical identity that ANR-004 enforces across the
Registrar, the Resolver and the Capsulizer.

## Field classes

Every property in every schema carries an `x-mvrs` annotation. The tests check
each one, and `mvrs/v0.1/FIELDS.md` is generated from them.

| Class | Meaning | Enforced by |
|---|---|---|
| **required** | Always present. | The schema's `required` list. Tests check that the annotation and the list agree. |
| **optional** | May be absent. Validated when present. | — |
| **conditional** | Required when a stated condition holds, for example `registrationNumber` when `principalType` is `organization`. | An `if`/`then` in the schema. Tests check that every conditional field has one. |
| **externally issued** | Any presence. `issuer` is a party outside AgentNet: `financial-institution`, `identity-verifier`, `step-up-provider`, `card-network`, `risk-intelligence`, `government-registry`. AgentNet stores the reference and never mints it. | The `issuer` annotation and the "External" column in FIELDS.md. |

Internal issuers: `registrar`, `agentnet`, `principal` (through an authorized
representative), `agent-operator`, `agent`.

## Records

The field-by-field classification is in **`mvrs/v0.1/FIELDS.md`**.

| Record | Purpose | Key rules |
|---|---|---|
| `principal` | The legal person (organization or individual) on whose behalf agents act. | Identity verification by an external verifier, with its reference. At least one authorized representative, each with authority evidence. At least one FI relationship. `registrationNumber` is conditional on organization; consent records are conditional on individual. |
| `agent` | One software agent acting for one principal. | Operator: `principal_operated` or `third_party`; `operatorAgreement` is conditional on third party. Declared purpose codes. Ed25519 execution keys as public JWKs only (`d` is rejected). Bound to one Registrar Node. |
| `node` | The Registrar-issued Node addressing the agent. | `issuer` is the constant `ant-registrar`. `ownerPrincipalId` is the canonical owner. Lifecycle state and version follow the ANR-003 feed. |
| `principal-delegation` | What the principal's representative delegates to the agent, signed with their approval key (ANR-005). | Actions, rails, purposes, limits, optional vendor list, validity. Names the FI, the agent and the Node. |
| `fi-permission` | AgentNet's copy of what the FI permitted. | FI-issued permission and instrument references (tokenized, never a PAN). Restrictions are the ceiling a scope may narrow and never widen. Optional FI risk-policy reference. `liabilityHolder: financial-institution`. |
| `consent-disclosure` | Evidence that a representative accepted a specific disclosure. | Disclosure document, version and digest. Consent scope. Method. Evidence reference. |
| `scope-capsule` | What the representative approved the agent to do. | Per-transaction and daily-aggregate limits. Purposes, optional counterparty allowlist and validity window. Approval provenance: who approved, method, when, evidence, and an FI acknowledgement (conditional on `signed_attestation`). Versioned: v≥2 requires `supersedes`. `contentDigest` covers everything except `contentDigest` and `status`. |
| `execution-authorization-capsule` (EAC) | **The agent's signed payment request:** one signed request to execute one transaction, plus the FI's response. | Binds to one scope version and digest. `transactionDigest` binds the transaction. `replay`: nonce of ≥128 bits, `singleUse: true`, `ttlSeconds` ≤ 300, and `ledgerId`, the one execution ledger that may consume it (required for verification). Agent signature with a registered execution key. FI decision; `authorizationRef` and `decidedAt` are conditional on a decision. `stepUp` is conditional on `stepUpRequired`. Optional network and risk profiles. |

**What the EAC is.** To anyone outside AgentNet, call it the **agent's signed payment
request**. It asks; it is not FI payment approval, and neither is AgentNet registration.
The technical names (`execution-authorization-capsule`, `eacId`) are unchanged. "Capsule"
in them is a name: the EAC is a transaction message, not a Capsule as ANS Core v2.0
defines one, and no ANS conformance is claimed for it.

Profiles, embedded in an EAC:

| Profile | Rules |
|---|---|
| `step-up-authentication` (optional) | Provider, method, AAL, challenge and result references, result, and `boundTransactionDigest`. The subject is always a human representative, never the agent. |
| `network-registration` (optional) | `visa`, `mastercard` or `other`; `networkName` is conditional on `other`. Status. `agentEnrollmentRef` is conditional on `enrolled` or `suspended`. Optional token reference. |

### Canonical encoding, digests and signatures

- Money is `{ currency, amountMinor }`, an integer amount in minor units. Floats are rejected.
- Canonical JSON is UTF-8 JSON with object keys sorted recursively and no whitespace. Records contain no floats, so no number canonicalization is needed.
- `digest` is `{ alg: "sha-256", value: <hex of SHA-256(canonical JSON)> }`.
- `scope.contentDigest` covers the scope capsule minus `contentDigest` and `status`. A change to the scope is a new version and a new digest.
- `eac.transactionDigest` covers `eac.transaction`.
- `eac.agentSignature` is an Ed25519 signature (base64url) over the canonical JSON of the **signed content**: `mvrsVersion, recordType, environment, eacId, scope, evidence, principalId, agentId, nodeId, executionKeyId, transaction, transactionDigest, issuedAt, expiresAt, replay`. The FI response, step-up result, network profile, risk signals and status are attached after signing and are not covered.

### Coherence checks

`checkCoherence(set)` (38 checks on the Acme set) verifies that a set of
registration records is internally consistent. It covers:

- **Identity:** the Node is owned by the principal and is Registrar-issued and Active; the agent belongs to the principal and is addressed by the Node; registrations, approvals and step-up come from active representatives.
- **Limits:** scope limits sit within the FI ceilings and validity; the transaction sits within the scope and the FI maximum; purpose and counterparty are allowed.
- **Binding:** scope and transaction digests match; the EAC binds to the exact scope version; the step-up result is bound to the transaction digest.
- **Execution:** the key is active and registered; the signature verifies; the lifetime equals `ttlSeconds` and is at most 300 s; FI-demanded step-up is present.
- **Synthetic hygiene:** one environment across the set; every reference and party is marked `synthetic`; no network enrollment is claimed.

### Scope authority (ANR-005)

A published scope is the intersection of a signed `principal-delegation` and a
signed `fi-permission`, and may be narrower but never wider than either.
`src/mvrs/scopeAuthority.js` builds the scope and checks one; the scope's
`authority` block records the digests of both sources. FI restrictions with no
scope equivalent (MCC, countries, step-up threshold) are carried verbatim in
`fiRestrictions`. See `REGISTRATION_CONTRACT.md`, and `SCOPE_PUBLICATION.md` in
ant-resolver-public.

`src/mvrs/` and `mvrs/v0.1/schemas/` are shared byte for byte with
ant-resolver-public. After a change, run `npm run mvrs:contract`, copy both
directories and `mvrs/v0.1/CONTRACT.sha256`, and run both test suites: each
fails if its copy does not match the manifest.

The coherence checks validate records. There is no authorization decision,
daily-aggregate ledger or FI integration. The daily-aggregate check covers a
single transaction only.

### Execution authority (ANR-006)

`src/mvrs/executionAuthority.js` issues Execution Capsules (agent side) and
checks them. Verification, single use and the API are in ant-resolver-public
`docs/EXECUTION_AUTHORIZATION.md`. Added to the record, optional in the schema
so that earlier records stay valid, but **required for verification**:
`transaction.paymentRail`, `transaction.action` and `evidence` (the scope's
`authority`). Optional and covered by the digest when present:
`beneficiaryAccountRef`, `merchantCategoryCode`, `country`.

### FI authorization (ANR-007)

`fi-authorization-request`, `fi-authorization-decision` and `fi-payment-status`
are separate signed records, defined in `docs/FI_AUTHORIZATION_CONTRACT.md`.
`replay.ledgerId` must be the ledger the Registrar assigned to the agent
(`docs/LEDGER_GOVERNANCE.md`).

## Acme Purchasing POC (synthetic)

`mvrs/v0.1/fixtures/acme-poc/` holds the full set. Its README explains how the
fixtures were generated and signed.

| Element | Value |
|---|---|
| Principal | Acme Purchasing LLC (organization, US-DE), KYB by a synthetic verifier |
| Agent | Acme Purchasing Agent 01, procurement, principal-operated, one Ed25519 key |
| Node | Registrar-issued, owned by Acme's principal UUID, Active, v1 |
| FI permission | Synthetic First Example Bank: USD, $1,000 per transaction, $5,000 per day, step-up above $250 |
| Scope | **$500 per transaction, $2,000 daily aggregate**, procurement, Synthetic Vendors A and B, Q1 2027 |
| Transaction | **$475.00 to Synthetic Vendor B** |
| FI authorization | Approved, synthetic reference, approved amount $475, step-up required |
| Step-up | Passkey at AAL2 by the representative, through `synthetic-step-up-provider` |
| Network | Visa profile, `not_enrolled` |
| Risk | One advisory signal from `synthetic-risk-intelligence` |

All records carry `environment: synthetic`. No Visa or Mastercard enrollment
and no Koard authentication is claimed; the tests enforce both.

## Open questions

### Anchorage (FI partner)

**Settled, not open.** Anchorage, as the FI, owns permissions, risk policy,
authorization decisions and liability. AgentNet registers identities,
represents FI-approved authority, verifies compliance and retains evidence.
FirstSi provides risk intelligence, which is advisory and never authorizes a
payment. None of these allocations is a question for Anchorage; the schema
fixes them (`liabilityHolder: financial-institution`, FI-issued
`fiAuthorization`, `advisory: true` on risk signals).

The questions below cover only the interfaces through which AgentNet's
verification and evidence, and FirstSi's intelligence, reach those FI-owned
decisions.

1. **Permission representation.** Which Anchorage permission controls should `fi-permission` represent (per-transaction and daily limits, MCC allow and deny, counterparty allowlists, geography), and by what Anchorage reference? AgentNet records them; Anchorage defines them.
2. **Scope approval evidence.** Does Anchorage acknowledge each Scope Capsule (`fiAcknowledgementRef`) or approve only in its own channel (`fi_channel`)? What evidence of that approval should AgentNet retain?
3. **Authorization response format.** In what form does AgentNet receive and record Anchorage's decision: synchronous or asynchronous, the reference format, approved-amount semantics, and how Anchorage signals that its policy requires step-up?
4. **Daily aggregate.** Anchorage's ledger is authoritative. What, if anything, does Anchorage expose so that AgentNet can verify an EAC against the scope before submission (a pre-check, never a decision), and in which window and time zone?
5. **Risk intelligence delivery.** In what format, channel and consent scope does Anchorage want FirstSi signals as an input to its own risk policy?
6. **Verification evidence.** Which AgentNet verification results and evidence does Anchorage require (identity, scope digest, agent signature, step-up result), for how long are they retained, and how does Anchorage access them?
7. **Instrument references.** Which Anchorage instrument or token reference should records carry, and how does Anchorage tell AgentNet that it was rotated?

### Visa / Mastercard

1. Agent enrollment program identifiers and reference formats (`programRef`, `agentEnrollmentRef`). Which party enrolls the agent: FI, AgentNet or operator?
2. Do networks require binding the agent's execution key, or AgentNet's Node identity, into the network token or credential?
3. Status change notifications (suspension): a push or a poll?
4. Is any network data permitted in AgentNet's evidence store?

### Koard (step-up)

1. Mapping of Koard challenge and result identifiers to `challengeRef` and `resultRef`, and whether Koard can bind a result to an externally supplied transaction digest.
2. Assurance levels Koard asserts (`aal1`–`aal3`) and the method vocabulary.
3. Is the result signed, so that AgentNet can verify it rather than record it?
4. Which party invokes Koard when the FI's policy requires step-up: the FI or AgentNet on its behalf? Either way, the FI owns the step-up policy and AgentNet only verifies and records the result.

### AgentNet / ANS

1. Promotion of MVRS into the public ANS spec (`agentnet` repo) once the questions above are answered.
2. Signed Registrar Identity API responses, beyond the authenticated transport that production requires (see `OWNER_IDENTITY_DECISION.md`, "Production requirement").
3. Key rotation and revocation propagation for agent execution keys (by analogy with ANR-003 Node lifecycle).
