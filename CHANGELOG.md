# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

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
