# Registration contract (ANR-005, ANR-006)

The minimum needed to register a principal and its agent, and to give the agent
a Scope. **Synthetic data only** unless `MVRS_ALLOWED_ENVIRONMENTS` says
otherwise; in production nothing is accepted by default.

AgentNet registers identities, represents authority the FI has approved,
verifies it and keeps the evidence. The FI owns permissions, risk policy,
liability and every Approve / Pend / Decline.

## Who supplies what

| Source | Information |
|---|---|
| **Principal** | Legal name, type, jurisdiction. Representatives and their roles. Which FI it banks with. For each agent: name, purpose, operator. One signature per agent and one per delegation (actions, rails, purposes, limits, vendors, dates). |
| **FI** | Customer relationship reference. The signed permission: per-transaction and daily maximum, currencies, rails, actions, optional restrictions (vendors, MCC, countries, step-up threshold), instrument token, effective and expiry time, authorization reference. Its public key, once, out of band. |
| **Existing identity providers** | Identity verification (KYB/KYC) result, assurance level and reference. Registry number. Evidence of the representative's authority. References only; AgentNet does not perform the verification. |
| **AgentNet, automatically** | Principal, agent and Node ids. Status and timestamps. Record digests. The Scope (computed, never typed in), its version and digest. Audit events and lifecycle propagation. |
| **Software, on the principal's side** | Key pairs for the representative and the agent. Only public keys are sent. |

So a person fills in one form per company, and one short form per agent. The
rest is referenced or generated.

### Optional: step-up enrollment (Koard or another provider)

Not integrated and not accepted by the API yet. The fields it would need:

| Field | From |
|---|---|
| `provider` (party reference) | AgentNet configuration |
| `representativeId` | already registered |
| `enrollmentRef` | step-up provider |
| `methods`, `assuranceLevel` | step-up provider |

The result of a step-up is recorded per transaction in the existing MVRS
`step-up-authentication` profile.

### Optional: Visa / Mastercard enrollment readiness

Not integrated and not accepted by the API yet. The MVRS `network-registration`
profile already has the shape:

| Field | From |
|---|---|
| `network` | `visa` or `mastercard` |
| `status` | `not_enrolled` until the network says otherwise |
| `programRef`, `agentEnrollmentRef`, token reference | the network only; `enrolled` is invalid without its reference |
| Agent id, public key, purpose, principal | already registered |

## API

| Route | Credential | Purpose |
|---|---|---|
| `POST /v1/registrations/principal` | owner registrar key | register the key's own principal |
| `GET /v1/registrations/principal` | owner registrar key | own record |
| `GET /v1/registrations/principal/governance` | owner registrar key | own status, approval keys and history |
| `POST /v1/registrations/principal/suspension` `{ reason_code }` | owner registrar key | suspend **itself** |
| `POST /v1/registrations/principal/keys/:keyId/revoke` `{ revocation, signature }` | owner registrar key **and** an active approval key's signature | revoke an approval key |
| `POST /v1/registrations/agents` | owner registrar key | register an agent and issue its Node, in one transaction |
| `GET /v1/registrations/agents/:agentId` | owner registrar key | own agent, with its assigned `executionLedger` (`LEDGER_GOVERNANCE.md`) |
| `GET /v1/registrations/agents/:agentId/binding` | lifecycle subscription secret (HMAC, both directions) | what a resolver needs: ids, states, public keys (approval and execution) |

Request bodies are built in `src/mvrs/syntheticAcme.js`. Signatures are Ed25519
over `agentnet:mvrs:0.1:signed-record\n` + canonical JSON
(`src/mvrs/scopeAuthority.js`).

Rules:

- `principalId` must be the principal of the authenticated key.
- Every approval key and every execution key signs the request it appears in.
- An agent needs the signature of an active representative of the principal. A
  key belongs to one holder only, so an agent cannot approve itself.
- `requestedAt` must be within 15 minutes. An identical repeat returns the
  first result and issues nothing.
- An agent has one Node, and its status **is** that Node's lifecycle state.
  Revoke an agent with `POST /nodes/:id/state`; the lifecycle feed carries it.
- Registrations are immutable (migration 008). There is no update API.

## Governance (ANR-006)

**Suspending a principal** disables all of its scopes and open execution
reservations at once. No Node is revoked. The status travels on the lifecycle
feed (`LIFECYCLE_CONTRACT.md`, section 9), so resolvers apply it within the
same bound as a Node revocation and need no extra call.

- A principal can suspend only itself. It cannot name another one.
- Suspending another principal, reinstating and retiring are operator actions
  without an HTTP route: `npm run principal -- --suspend | --reinstate |
  --retire --owner-slug <slug> --reason-code <code> --operator <ref>`.
- Reinstating restores the scopes, not Execution Capsules signed earlier.
  Retirement is final.
- The database refuses a status change that skips the feed.

**Revoking an approval key** is terminal. From then on it approves no agent and
no delegation. **Scopes it approved earlier stay valid** until suspended,
revoked, expired or withdrawn by the FI. After a key compromise, also suspend
the principal or revoke the affected scopes. An active approval key signs the
request, and may revoke itself. If no key can sign, the operator uses
`npm run principal -- --revoke-key <key id> ...`.

Both are written to the append-only `audit_log` under the principal id, with
the actor and reason; a key revocation keeps the signed request.

## Known limits

- Identity verification references are recorded, not checked with the verifier.
- No API adds an approval key. Once all are revoked, nothing new can be approved.
- `--operator` is a statement by whoever has database access, not a login.

## Demonstration

`node e2e/registration/harness.js` runs the synthetic Acme POC end to end on
scratch databases (33 checks, about 25 s); `node e2e/execution/harness.js` covers governance and
Execution Capsules (25 checks). No payment is initiated.
