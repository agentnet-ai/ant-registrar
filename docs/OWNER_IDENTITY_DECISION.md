# Canonical owner identity: decision and contract

**Status:** decided 2026-12-29 (ANR-003 reconciliation). **Implemented across
the Registrar, Resolvers and Capsulizer in ANR-004.**

## Decision

- The canonical owner identity across AgentNet is the **owner principal id**:
  a stable, opaque, Registrar-issued identifier.
- Numeric owner ids (`owners.owner_id` in any component, including the
  Registrar's own) are **local keys only**. No cross-service decision compares
  them, and no component copies another component's numeric id.
- A separate canonical identifier was chosen over re-using the Registrar's
  numeric id because it needs no change to any existing key, foreign key or
  owner relationship.

## The identifier

| Property | Value |
|---|---|
| Column | Registrar `owners.owner_principal_id` (migration 007) |
| Wire name | `ownerPrincipalId` (`owner_principal_id` accepted on input) |
| Format | lower-case RFC 4122 version-4 UUID from `RANDOM_BYTES`; reveals no time, host or sequence |
| Issued by | the Registrar only, at owner creation (trigger); backfilled once for owners that predate it |
| Stability | immutable once issued (trigger); unique |
| Confidentiality | not secret: an identifier, not a credential; it grants nothing |

## Exchange

The Registrar reports `ownerPrincipalId` in:

- `POST /nodes` (issuance), `GET /nodes/:id`
- `GET /v1/nodes/:id`, `POST /v1/nodes/batch` (Identity API)
- `GET /v1/owners/:slug`, `GET /v1/owners/id/:id`, and **`GET /v1/owners/principal/:principalId`** (ANR-004; 400 `OWNER_PRINCIPAL_INVALID` for a non-UUID such as a numeric id)
- **lifecycle feed events** (`GET /v1/lifecycle/events` and signed push; ANR-004), joined from the owner at read time so every event, old or new, carries it

The numeric `ownerId` is still reported for compatibility. It is the
Registrar's local key, not an identity for other services.

**Principal assertion (ANR-004).** `POST /nodes` and `POST /nodes/:id/state`
accept `owner_principal_id`. If it is not the authenticated key owner's
principal, the request is refused 403 `OWNER_SCOPE_MISMATCH` and nothing is
issued or changed. Callers issue by principal, so a wrong configuration fails
before a node exists.

## Production requirement: authenticated Registrar identity communications

**Status: required before any production deployment; not yet implemented.**
Recorded at the ANR-004 closeout.

Every identity decision in this document depends on what the Registrar says,
so a party that can impersonate the Registrar, or alter its answers, can
register a forged node, bind an owner to the wrong principal, or make payment
appear consistent.

**Already authenticated (ANR-003):**
- The lifecycle feed, pull and push, is HMAC-signed with the subscription
  secret, purpose-separated and time-limited. Since ANR-004 it carries
  `ownerPrincipalId`, so the mirror principal behind payment identity already
  has an authenticated source.
- Issuance and transitions (`POST /nodes`, `POST /nodes/:id/state`) need the
  owner's Registrar key.

**Not authenticated today:**
- The Identity API reads that the resolver and capsulizer rely on:
  - `GET /v1/nodes/:id` and `POST /v1/nodes/batch`;
  - `GET /v1/owners/:slug`, `/v1/owners/id/:id` and `/v1/owners/principal/:id`.
- These reads drive node registration (`node-request`), the identity cache,
  and owner binding by slug.
- The resolver trusts whatever answers at `REGISTRAR_BASE_URL`. That is
  acceptable only for loopback development.

**Requirement (all of):**
1. **Transport:** HTTPS to the Registrar with certificate verification. A
   non-loopback `http://` `REGISTRAR_BASE_URL` is refused at startup in
   production.
2. **Response authenticity:** the Registrar proves each identity answer is its
   own, by mutual TLS or by a signature over the response body bound to the
   request (path, time, nonce). The caller verifies it. A response that cannot
   be verified is treated as Registrar-unavailable: registration returns 503,
   nothing is cached or bound, and payment identity stays unknown (fail
   closed).
3. **Caller authentication:** the resolver and capsulizer authenticate to the
   Identity API (mTLS or a per-service credential), so the Registrar can scope,
   rate-limit and audit identity lookups.
4. **Secrets:** signing keys and credentials come from the deployment's secret
   store, never Git or logs. They have a documented rotation that does not
   interrupt verification.
5. **Evidence:** the verification result of each identity response used for a
   registration or binding is recorded with that registration or binding.

Until this is implemented and tested, the resolver, sandbox and capsulizer
must not be deployed against a Registrar reached over a network that someone
other than the operator controls.

## Enforcement

| Component | Records | Enforces |
|---|---|---|
| **ant-registrar** | `owners.owner_principal_id` (007) | Principal assertion on issuance and transitions. Sole Node issuer. |
| **ant-resolver-public, ant-resolver-sandbox** | `owners.registrar_owner_principal_id`: explicit operator binding (014; `scripts/owner-principal.js --bind`, by Registrar slug or by `--registrar-owner-principal-id`), immutable once set. `nodes.registrar_owner_principal_id`: identity-cache copy. `registrar_node_lifecycle.owner_principal_id`: the feed's principal (015), write-once by trigger. | **Verified resolution:** the local owner must be bound, and its principal must equal the Registrar's; otherwise 404 `NODE_NOT_IN_NAMESPACE` (reasons `OWNER_PRINCIPAL_UNBOUND`, `OWNER_PRINCIPAL_UNKNOWN`, `OWNER_PRINCIPAL_MISMATCH`, logged), also on identity-cache hits. There is no numeric fallback. **Payment** (`/v1/lifecycle/status`): denied `IDENTITY_OWNER_UNBOUND`, `IDENTITY_UNKNOWN` or `IDENTITY_MISMATCH` unless the bound principal equals the mirrored (feed) principal, or the cached identity principal where no feed row exists. Lifecycle denials are reported first. **Registration** (`node-request`): only nodes the Registrar issued to the owner's bound principal. The identity cache never overwrites the local `nodes.owner_id`. |
| **ant-capsulizer** | `nodes.registrar_owner_principal_id` on every row it writes | Issues only for a bound local owner, asserting its principal (`OWNER_PRINCIPAL_UNBOUND`). Optional `ANT_WORKER_OWNER_PRINCIPAL_ID` must equal the binding (`OWNER_PRINCIPAL_CONFIG_MISMATCH`). The issued node's principal must equal it (`OWNER_PRINCIPAL_MISMATCH`). Applies to `upsertNode` and `ensureNode`. |

**Nonpayment discovery** (capsule resolution, query, routing index) is
unchanged. It is addressed by the local owner id within one resolver database
and never consults another system's numeric id.

## Operating rule

Every resolver owner that publishes, resolves verified nodes or takes part in
payment must be bound once:

```
node scripts/owner-principal.js --bind --owner-id <local id> --registrar-owner-slug <slug>
node scripts/owner-principal.js --bind --owner-id <local id> --registrar-owner-principal-id <uuid>
```

Binding is never automatic and cannot be changed. Unbound owners keep
nonpayment discovery and are refused everything identity-dependent. No
production data exists (ANR-004 rule 5), so there is no historical migration.
The local development `ant_resolver` database is at 015 (ANR-004 closeout,
2026-12-30, with a backup taken beforehand). Its only owner, `ant-worker`, is
bound to its verified Registrar principal, and all mirror rows carry their
principal from the feed. The sandbox database is not migrated; it needs
012–015 and bound owners before the current code is deployed.

## Evidence

- `e2e/identity/harness.js` (ANR-004) runs real processes with numeric owner ids **crossed** between the Registrar and Resolver. It covers:
  - binding;
  - the principal assertion;
  - registration (valid, forged, foreign, revoked, inactive, unbound, malformed, unauthenticated);
  - the feed principal and mirror write-once;
  - payment identity denials;
  - collision;
  - revocation;
  - capsulizer issuance;
  - Registrar-only issuance;
  - Registrar unavailability.
- `e2e/lifecycle/harness.js` scenario I: the collision is denied whether the owner is unbound or bound elsewhere; a binding is immutable; the capsulizer issues by principal.
- Unit tests:
  - Registrar: `test/owner-principal.test.js`, `test/lifecycle-feed.test.js`, and `test/mysql-integration.test.js` (007).
  - Resolver: `test/owner-principal.test.js`, `test/node-registration.test.js`, `test/lifecycle-propagation*.test.js` (015 live on MySQL).
  - Capsulizer: `test/owner-principal.test.js`.
