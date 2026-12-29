# Canonical owner identity: decision and contract

**Status:** decided 2026-12-29 (ANR-003 reconciliation). Minimal
compatibility layer implemented; full migration is ANR-004.

## Decision

- The canonical owner identity across AgentNet is the **owner principal id**:
  a stable, opaque, Registrar-issued identifier.
- Numeric owner ids (`owners.owner_id` in any component, including the
  Registrar's own) are internal keys. They are kept, but must never be
  assumed equal across services.
- A separate canonical identifier was chosen over re-using the Registrar's
  numeric id because it needs no change to any existing key, foreign key or
  owner relationship. That keeps migration risk lowest.

## The identifier

| Property | Value |
|---|---|
| Column | Registrar `owners.owner_principal_id` (migration 007) |
| Wire name | `ownerPrincipalId` |
| Format | lower-case RFC 4122 version-4 UUID from `RANDOM_BYTES`; reveals no time, host or sequence |
| Issued by | the Registrar only, at owner creation (trigger), and backfilled once for existing owners |
| Stability | immutable once issued (trigger); unique |
| Confidentiality | not secret: an identifier, not a credential; it grants nothing |

## Exchange

The Registrar reports `ownerPrincipalId` alongside the unchanged numeric
`ownerId` and `ownerSlug` in:

- `POST /nodes` (issuance response)
- `GET /nodes/:id`
- `GET /v1/nodes/:id` and `POST /v1/nodes/batch` (Identity API)
- `GET /v1/owners/:slug` and `GET /v1/owners/id/:id`

No field was removed or renamed. The lifecycle feed still carries the
numeric `ownerId`; adding the principal there is ANR-004 work (resolvers
do not use the feed's owner field for authorization).

## Validation (minimal compatibility layer)

| Component | Records | Checks |
|---|---|---|
| ant-resolver-public, ant-resolver-sandbox | `owners.registrar_owner_principal_id`: an explicit operator binding (migration 014; `scripts/owner-principal.js --bind`), immutable once set. `nodes.registrar_owner_principal_id`: identity-cache copy | Verified node resolution keeps the numeric check (needed to address local rows). If the local owner is bound and the Registrar reports a different principal, the request is denied `NODE_NOT_IN_NAMESPACE` (fail closed, also on identity-cache hits) |
| ant-capsulizer | nothing new | After issuance, before writing the resolver node row: if the local owner is bound and the issued node's principal differs, it refuses (`OWNER_PRINCIPAL_MISMATCH`) |

Unbound owners, databases without migration 014, and registrars without
migration 007 keep exactly the previous behavior. Binding is never automatic:
the script binds by canonical Registrar slug, refuses alias resolution, and
never compares numeric ids.

## Migration approach

1. **Done (ANR-003):**
   - The Registrar issues and exposes principals (007).
   - Consumers can bind and cache them, and deny on conflict (014, capsulizer guard).
   - Development owner `ant-worker` is bound.
2. **ANR-004:**
   - Bind every resolver owner in every environment; then make binding mandatory for verified resolution and publishing.
   - Key cross-system lookups by principal: identity verification, publisher onboarding, capsulizer configuration (`ANT_WORKER_OWNER_PRINCIPAL_ID` instead of a numeric id).
   - Stop the identity cache overwriting the resolver's local `nodes.owner_id` with the Registrar's numeric id.
   - Add `ownerPrincipalId` to lifecycle feed events.
3. **Afterwards:** numeric ids stay as purely local keys; no cross-service contract carries them as identity.

## Evidence

`e2e/lifecycle/harness.js` scenario I covers:

- the issuance response is unchanged apart from the added field;
- binding is explicit and idempotent;
- the numeric-collision case is served when unbound and denied when bound, including on a cache hit;
- a binding cannot be changed;
- the capsulizer refuses mismatched writes and writes matching ones.

`test/mysql-integration.test.js` covers 007's backfill, stability across re-runs, issuance on insert, uniqueness and immutability.
