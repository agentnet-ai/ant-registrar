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
| `fi-permission` | AgentNet's copy of what the FI permitted. | FI-issued permission and instrument references (tokenized, never a PAN). Restrictions are the ceiling a scope may narrow and never widen. Optional FI risk-policy reference. `liabilityHolder: financial-institution`. |
| `consent-disclosure` | Evidence that a representative accepted a specific disclosure. | Disclosure document, version and digest. Consent scope. Method. Evidence reference. |
| `scope-capsule` | What the representative approved the agent to do. | Per-transaction and daily-aggregate limits. Purposes, optional counterparty allowlist and validity window. Approval provenance: who approved, method, when, evidence, and an FI acknowledgement (conditional on `signed_attestation`). Versioned: v≥2 requires `supersedes`. `contentDigest` covers everything except `contentDigest` and `status`. |
| `execution-authorization-capsule` (EAC) | One signed request to execute one transaction, plus the FI's response. | Binds to one scope version and digest. `transactionDigest` binds the transaction. `replay`: nonce of ≥128 bits, `singleUse: true`, `ttlSeconds` ≤ 300. Agent signature with a registered execution key. FI decision; `authorizationRef` and `decidedAt` are conditional on a decision. `stepUp` is conditional on `stepUpRequired`. Optional network and risk profiles. |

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
- `eac.agentSignature` is an Ed25519 signature (base64url) over the canonical JSON of the **signed content**: `mvrsVersion, recordType, environment, eacId, scope, principalId, agentId, nodeId, executionKeyId, transaction, transactionDigest, issuedAt, expiresAt, replay`. The FI response, step-up result, network profile, risk signals and status are attached after signing and are not covered.

### Coherence checks

`checkCoherence(set)` (38 checks on the Acme set) verifies that a set of
registration records is internally consistent. It covers:

- **Identity:** the Node is owned by the principal and is Registrar-issued and Active; the agent belongs to the principal and is addressed by the Node; registrations, approvals and step-up come from active representatives.
- **Limits:** scope limits sit within the FI ceilings and validity; the transaction sits within the scope and the FI maximum; purpose and counterparty are allowed.
- **Binding:** scope and transaction digests match; the EAC binds to the exact scope version; the step-up result is bound to the transaction digest.
- **Execution:** the key is active and registered; the signature verifies; the lifetime equals `ttlSeconds` and is at most 300 s; FI-demanded step-up is present.
- **Synthetic hygiene:** one environment across the set; every reference and party is marked `synthetic`; no network enrollment is claimed.

These checks validate records. **They are not Scope or Execution processing.**
There is no authorization decision, nonce store, daily-aggregate ledger or FI
integration, all of which are out of scope for ANR-004. The daily-aggregate
check covers a single transaction only.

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

1. Which permission primitives does the FI expose: per-transaction and daily limits, MCC allow/deny, counterparty allowlists, geography? Can AgentNet hold a reference to them, or only to a narrower scope?
2. Does the FI acknowledge each Scope Capsule (`fiAcknowledgementRef`), or approve scopes only in its own channel (`fi_channel`)?
3. What is the authorization response contract: synchronous or asynchronous, the reference format, approved-amount semantics, and the step-up trigger?
4. Daily-aggregate window and time zone: whose ledger is authoritative (the FI's)? AgentNet should not keep a competing ledger.
5. Risk-intelligence sharing: does the FI want FirstSi signals delivered to it, and under what consent scope?
6. Liability allocation is in the FI agreement. Confirm that `liabilityHolder: financial-institution` reflects it for every product in scope.
7. Instrument references: an FI token or a network token? Who rotates them?

### Visa / Mastercard

1. Agent enrollment program identifiers and reference formats (`programRef`, `agentEnrollmentRef`). Which party enrolls the agent: FI, AgentNet or operator?
2. Do networks require binding the agent's execution key, or AgentNet's Node identity, into the network token or credential?
3. Status change notifications (suspension): a push or a poll?
4. Is any network data permitted in AgentNet's evidence store?

### Koard (step-up)

1. Mapping of Koard challenge and result identifiers to `challengeRef` and `resultRef`, and whether Koard can bind a result to an externally supplied transaction digest.
2. Assurance levels Koard asserts (`aal1`–`aal3`) and the method vocabulary.
3. Is the result signed, so that AgentNet can verify it rather than record it?
4. Does the FI or AgentNet invoke Koard? The ownership of the step-up policy stays with the FI.

### AgentNet / ANS

1. Promotion of MVRS into the public ANS spec (`agentnet` repo) once the questions above are answered.
2. Signing of Registrar Identity API responses (today the Resolver trusts TLS to the configured Registrar; see `OWNER_IDENTITY_DECISION.md`).
3. Key rotation and revocation propagation for agent execution keys (by analogy with ANR-003 Node lifecycle).
