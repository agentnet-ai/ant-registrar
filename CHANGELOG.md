# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Documentation — what the Execution Authorization Capsule is called

- Externally it is the agent's signed payment request. Technical names, schemas and the
  API are unchanged.

### ANR-007A — ledger assignment only for eligible agents

- `npm run ledger -- --assign-unassigned` and `--assign-agent` refuse agents whose Node
  or principal is not active, whose identity cannot be verified or who have no valid
  execution key (`AGENT_NOT_ELIGIBLE`). `--assign-unassigned` reports assigned,
  excluded and unresolved agents; its output format changed.

### ANR-007 — ledger governance and FI authorization contract

- The Registrar assigns each agent its one execution ledger, versioned, audited and
  published on the lifecycle feed (`docs/LEDGER_GOVERNANCE.md`; `npm run ledger`).
  Migration 010.
- **Behavior change:** an agent no longer chooses its ledger. Existing agents have
  none until an operator runs `--assign-unassigned`.
- MVRS: `fi-authorization-request`, `fi-authorization-decision` and
  `fi-payment-status`, with a payment identity that is stable across capsules
  (`docs/FI_AUTHORIZATION_CONTRACT.md`). Synthetic use only.
- Feed answers are signed, bound to the request. Pushes go to all subscribers
  independently.
- The migration backup check also requires the dump to be complete.
- **Deploy:** migration 010 and this code; then the resolvers; then register a
  ledger and assign.

### ANR-006R — global execution replay protection

- MVRS: `replay.ledgerId` names the one execution ledger that may consume an
  Execution Capsule. Optional in the schema, required for verification.
  `issueExecutionCapsule` requires it.
- No migration and no change to the API.

### ANR-006 closeout

- Dev databases migrated to 009 / 017 and verified: existing rows kept, rerun
  changes nothing.
- `e2e/execution/dev-closeout-verify.js`: the demonstration on the dev databases.
- Lifecycle harness: allows one push retry interval after start-up. It failed
  when the first push found the resolver still starting.

### ANR-006 — authority governance and execution authorization

- `npm run db:migrate` refuses to migrate an existing database unless a backup
  was taken, restored and compared (`docs/DATABASE_MIGRATION_PREFLIGHT.md`).
- Principals can be suspended, reinstated and retired; the status is published
  on the lifecycle feed. Approval keys can be revoked by API with a signature.
  `npm run principal` for operators. Migration 009.
- **Behavior change:** the database refuses `UPDATE owners SET status` that does
  not go through the feed.
- MVRS: `executionAuthority.js` issues and checks Execution Capsules; payment
  rail, action, beneficiary account reference and evidence added to the record.
- The signed agent binding includes the agent's public execution keys.
- `e2e/execution/`: POC harness and recovery measurement (ANR-REC-001).

### ANR-005 closeout

- Mandatory migration preflight: a failed backup or restore verification stops
  the migration (`docs/DATABASE_MIGRATION_PREFLIGHT.md`), with the corrected
  MySQL backup procedure.
- ANR-REC-001 recorded with its requirement and the source of its measurement.
- Two mandatory controls recorded for ANR-006, and ANR-REC-001 carried forward
  (`docs/ANR-006_ENTRY_CONTROLS.md`).
- `e2e/registration/dev-closeout-verify.js`: verification against the local dev
  databases after migrations 008 and 016 (15 checks, synthetic owner only).

### ANR-005 — principal/agent registration and scope authority

- Registration API under `/v1/registrations` (`docs/REGISTRATION_CONTRACT.md`):
  signed principal and agent requests; an agent and its Node are issued in one
  transaction; identical repeats issue nothing. Synthetic data only by default.
- Signed agent binding for subscribed resolvers.
- Migration 008: `principal_registrations`, `agent_registrations`,
  `registration_keys` (immutable).
- MVRS: `principal-delegation` record; rails, actions and authority provenance
  on scopes; `scopeAuthority.js` (signatures, intersection, scope checks);
  `CONTRACT.sha256` for the copy in ant-resolver-public.
- Fixed: the MVRS validator accepted undeclared properties named like
  `Object.prototype` members, and canonical JSON dropped `__proto__`.
- `e2e/registration/harness.js`: synthetic end-to-end demonstration.

### ANR-004 closeout

- `e2e/identity/dev-closeout-verify.js`: verification against the local dev
  databases after migration 015 (13 checks). It covers:
  - the mirror principal backfill;
  - binding confirmed by the Identity API;
  - registration of a Registrar-issued smoke node, with forged and orphaned
    ids refused;
  - payment identity;
  - revocation by push;
  - write-once enforcement;
  - subscription settlement.
  Labeled smoke records only; keys are revoked at the end.
- Docs:
  - Production requirement for authenticated Registrar identity
    communications (`docs/OWNER_IDENTITY_DECISION.md`, `ANS_REGISTRAR_GAPS.md`).
  - MVRS Anchorage register corrected: the FI's ownership of liability, risk
    policy and authorization decisions is settled, not an open question.
    AgentNet and FirstSi provide verification, intelligence and evidence.

### ANR-004 — canonical identity, registration and authoritative issuance

- Lifecycle feed events (pull and push) carry `ownerPrincipalId`.
- `POST /nodes` and `POST /nodes/:id/state` accept an `owner_principal_id`
  assertion; a principal other than the key owner's is refused 403
  `OWNER_SCOPE_MISMATCH` before anything is issued or changed.
- `GET /v1/owners/principal/:principalId` (400 `OWNER_PRINCIPAL_INVALID` for
  a non-UUID).
- MVRS v0.1 (`docs/MVRS_v0.1.md`): JSON Schemas for principal, agent, node,
  FI permission, consent and disclosure, Scope Capsule and Execution
  Authorization Capsule, with optional step-up and network-registration
  profiles. Every field is classified required, optional or conditional and
  attributed to its issuer (`mvrs/v0.1/FIELDS.md`, generated). Includes a
  dependency-free strict validator, coherence checks, and synthetic Acme
  Purchasing POC fixtures (`npm run mvrs:validate`). Schema and validation
  only: no Scope or Execution processing.
- `e2e/identity/harness.js`: cross-repo identity and registration validation.
  The lifecycle harness (scenario I) and the bench were updated for ANR-004.
- `docs/OWNER_IDENTITY_DECISION.md` is final; `LIFECYCLE_CONTRACT.md` and
  `ANS_REGISTRAR_GAPS.md` were updated.

### ANR-003 reconciliation

- Migration 007: `owners.owner_principal_id`, a stable, opaque
  (random UUID v4), immutable, Registrar-issued owner identifier; existing
  owners backfilled, numeric `owner_id` and all relationships unchanged.
- `ownerPrincipalId` added to issuance, node, Identity API and owner lookup
  responses (no field removed or renamed).
- `docs/OWNER_IDENTITY_DECISION.md` is now the owner identity contract.
- e2e harness scenario I (owner identity), 35 checks.

### ANR-003 closeout

- `e2e/lifecycle/`: cross-service validation harness, resolution-overhead
  benchmark, dev-migration state tool and recorded results (not part of
  `npm test`).
- `docs/OWNER_IDENTITY_DECISION.md`: Registrar-issued principal/owner ID is
  canonical; component-local numeric IDs are implementation details
  (decision only).

### ANR-003 — authoritative lifecycle feed and propagation

- Migration 006: `nodes.lifecycle_version` (1 at issuance, +1 per transition,
  never decreasing); append-only, gapless, commit-ordered `lifecycle_events`
  feed with `lifecycle_feed_head`; one-time `SNAPSHOT` backfill of existing
  nodes; `lifecycle_subscriptions` with persisted delivery state.
- Issuance and transitions append their feed event in the same transaction.
- Signed push to subscribed resolvers after commit, with retry/backoff; the
  resolver's ack becomes the delivery cursor.
- `GET /v1/lifecycle/events`: authenticated feed read for reconciliation.
- Identity API returns `lifecycleVersion`.
- `npm run subscriber` operator CLI. Contract: `docs/LIFECYCLE_CONTRACT.md`.

### ANR-002R — audit read access boundary

- `GET /nodes/:id/audit` now takes optional auth. Anonymous callers and other
  owners get lifecycle facts only (`visibility: "public"`). The node owner's
  key also sees the acting key id, free-text reason and payload. An invalid
  presented credential is `401`.
- `nodes.state_reason` (public `stateReason`) stores the reason code only.
- Identity endpoints used by resolvers are unchanged.

### ANR-002 — Registrar foundation

- **Breaking:** `POST /nodes` and `POST /nodes/:id/state` require an owner-bound
  registrar key (`Authorization: Bearer antrk_…`). The owner comes from the key.
  Body owner fields are assertions only. Unauthenticated callers (currently
  `ant-capsulizer`) receive `401` until they send a key.
- **Breaking:** lifecycle transitions require `reason_code`. Disallowed and
  same-state transitions return `409`. Another owner's node returns `404`.
- Added the `Revoked` lifecycle state (terminal; also enforced by a DB trigger).
- Issuance and transitions are transactional with their audit event. Audit rows
  record owner, actor key id, prior/new state, reason code and reason. The DB
  rejects UPDATE/DELETE on `audit_log`, DELETE on `nodes`, and node id/owner
  changes.
- Reproducible schema: migration `000` baseline, `004` lifecycle/audit, `005`
  `registrar_keys`, plus `npm run db:migrate` runner (legacy `001` skipped when
  already applied). All non-destructive.
- Real test suite (`npm test`) replacing the placeholder. Opt-in live MySQL suite.
- `npm run key:issue|key:list|key:revoke` operator CLI.
- 5xx responses no longer echo internal error messages.
- `reset:dev` is blocked in production and no longer passes the DB password on
  the command line. `scripts/reset-dev.sql` is now tracked.

## [0.1.0] - YYYY-MM-DD

- Initial placeholder release.
