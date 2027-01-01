# ANS Core v2.0 Registrar Gap Matrix

Status after ANR-005 (2026-12-30). This service does **not** claim ANS Registrar
conformance. The matrix shows how far the implementation goes.

Legend: **Met** = implemented and tested · **Partial** · **Gap** = not implemented · **Deferred** = out of ANR-002 scope by decision.

| § | Requirement | Status | Notes |
|---|---|---|---|
| 8.3 | Registrar accreditation; publicly verifiable status | **Deferred** | No accreditation model or public verification endpoint. |
| 8.4 | IDs generated only by registrar systems; opaque, non-semantic | Met | UUIDv4; caller-supplied ids refused. |
| 8.4 | No human-influenced identifier values | Met | `NODE_ID_NOT_ALLOWED`. |
| 8.4 | Global uniqueness across all Registrars | Partial | UUIDv4 + primary key. There is no cross-registrar namespace or federation. |
| 8.4 | No reuse or reassignment | Met | No delete path. A trigger blocks `id`/`owner_id` changes. |
| 8.5 | Issue only within accredited scope | Partial | Owner-scoped keys. "Accredited scope" awaits 8.3. |
| 8.5 | Not on behalf of unverified entities | Partial | Requires an operator-issued key and an `active` owner. There is no owner verification or KYC process and no owner-creation API. |
| 8.5 | Delegated issuance must not relax requirements | Gap | No delegation model. |
| 5.8 / 8.6 | Exactly one of Active, Inactive, Retired, Revoked | Met | Enum + governed transition table. |
| 8.6 | Explicit, timestamped, auditable transitions | Met | Transactional audit row with prior/new state. |
| 5.8 | Transitions performed by the issuing Registrar | Met | Only this service mutates state. |
| 8.6 | Nodes never deleted | Met | No delete path; DB trigger. |
| 8.7 | Mechanisms to revoke or retire | Met | `POST /nodes/:id/state`. |
| 8.7 | Revocation includes timestamp, reason code, authority reference | Met | `reason_code` required; `actor_ref` = key id. |
| 8.7 | Revocation must not erase history | Met | Lifecycle-only change; audit is append-only. |
| 8.7 | Registrar-initiated revocation (e.g. against an owner's will) | Partial | An operator can suspend or retire a principal (`npm run principal`), which disables all of its authority. A single node can still be changed only by its owner's key. |
| 8.7 | Immutable logs of issuance, transitions, revocations | Met | DB triggers block UPDATE/DELETE. TRUNCATE by a DBA is not prevented, and there is no tamper-evident hash chain or external anchoring. |
| 8.7 | Immutable logs of merge/split actions | Gap | No merge/split operations exist. |
| 8.7 | Logs retained for node lifetime; accessible for review | Partial | Never deleted by the app. `GET /nodes/:id/audit`: lifecycle facts public; actor key id and free-text reason owner-only (ANR-002R). No export, reviewer role or retention policy. |
| 8.7 | Key issuance/revocation audited | Gap | `registrar_keys` keeps timestamps but there is no event log for credential lifecycle. |
| 8.8 | No authority over Capsule content; no Resolver functions | Met | No capsule data or endpoints. |
| 8.9 | Must not conceal lifecycle events | Met | Audit read endpoint; authenticated lifecycle feed with push to resolvers (ANR-003, `docs/LIFECYCLE_CONTRACT.md`). |
| 8.9 | Must not privilege publishers/ontologies | Met | No allowlists. |
| 8.10 | Node Policy create/retrieve/versioned update, append-only | **Deferred** | No Node Policy model. |
| 11.5 / 11.7 | Registrar compliance claims and signaling | Gap | No `/conformance` endpoint. The resolver has one to model from. |
| — | Principal / agent registration | Partial | Synthetic data only (ANR-005, `docs/REGISTRATION_CONTRACT.md`). Verification references are recorded, not checked. Approval keys can be revoked (ANR-006), not added. |
| — | Scope Capsules | Partial | Built and checked here; published and resolved by ant-resolver-public (`docs/SCOPE_PUBLICATION.md` there). Synthetic data only. |
| — | Execution Capsules (the agent's signed payment request) | Partial | Not an ANS requirement and not a Capsule as ANS defines one; no ANS conformance is claimed. Verification and single use in ant-resolver-public (ANR-006), synthetic data only. The FI's decision is outside AgentNet. |
| — | Authenticated Registrar identity communications | **Gap (production gate)** | Feed, issuance and the agent binding (ANR-005, signed both ways) are authenticated. Identity API reads (nodes and owners) are neither authenticated nor signed. Required before production: HTTPS, response authenticity (mTLS or signed responses), caller authentication, fail closed. See `docs/OWNER_IDENTITY_DECISION.md`. |
| — | Payment / economic integrations | **Deferred** | §8.10 forbids mandating them anyway. |

## Known follow-ups outside this repository

- ANR-002R (resolved): `ant-capsulizer` sends `REGISTRAR_API_KEY` (79ed55f).
  `ant-resolver-public` rejects Revoked nodes on node, capsule and query paths
  (3727594; its migration 012 must be applied for the capsule and query paths).
- ANR-003 (resolved): revocation propagation. This registrar publishes a
  versioned, gapless lifecycle feed and pushes it to subscribed resolvers;
  `ant-resolver-public` and `ant-resolver-sandbox` mirror it and enforce it on
  every resolution path (`docs/LIFECYCLE_CONTRACT.md`).
- Owner identity (resolved, ANR-004): this registrar issues the canonical
  owner principal id (migration 007). It carries it on the lifecycle feed and
  accepts it as an issuance assertion. Resolvers and the capsulizer bind to it
  and enforce it (`docs/OWNER_IDENTITY_DECISION.md`).
- Node issuance (resolved, ANR-004): this registrar is the **sole** Node
  issuer. `ant-resolver-public` `/v1/publish/node-request` now registers
  Registrar-issued nodes after verifying them through the Identity API. Its
  local issuance was removed (ant-resolver-public
  `docs/REGISTRAR_ISSUANCE_CONSOLIDATION.md`).
