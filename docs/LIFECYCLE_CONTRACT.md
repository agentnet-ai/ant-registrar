# Node Lifecycle Contract — Registrar → Resolver propagation (ANR-003)

> Contract id: `ans-node-lifecycle/1`. Applies to `ant-registrar` (authority),
> `ant-resolver-public` and `ant-resolver-sandbox` (consumers).
> Machine-checkable vectors: `test/fixtures/lifecycle-contract-vectors.json`,
> byte-identical in all three repositories.

## 1. Authority and states

The Registrar is the only authority for node lifecycle (ANS Core v2.0 §5.8,
§8.6–8.9). Resolvers mirror it; they never decide it, and the Registrar never
resolves (§8.8).

| State | Meaning | Allowed next states |
|---|---|---|
| `Active` | Resolvable | `Inactive`, `Retired`, `Revoked` |
| `Inactive` | Temporarily withdrawn | `Active`, `Retired`, `Revoked` |
| `Retired` | Permanently closed | `Revoked` |
| `Revoked` | Invalidated. **Terminal.** | — |

Every change is governed: authenticated owner key, reason code, timestamp and
authority reference, recorded in the append-only audit log (ANR-002).

## 2. Versions and sequence

* **`lifecycle_version`** (per node): `1` at issuance, `+1` on every accepted
  transition, never decreasing (database trigger). A version names exactly
  one state of one node: `UNIQUE (node_id, lifecycle_version)` in the feed.
* **`feed_seq`** (global): every lifecycle fact is appended to
  `lifecycle_events` in the same transaction as the node change. The sequence
  is allocated under the single `lifecycle_feed_head` row lock, so it is
  **gapless and commit-ordered**: a reader that sees seq N can already see
  every seq < N, and a rolled-back change consumes no number.
* `changed_at` (millisecond time of the change) and `event_type`
  (`ISSUED`, `STATE_CHANGE`, `REVOKED`, or `SNAPSHOT` for nodes that existed
  before migration 006) accompany each event. Wire events carry no actor and no
  free-text reason.
* **`ownerPrincipalId`** (ANR-004): every event carries the canonical owner
  principal of the node's owner (`docs/OWNER_IDENTITY_DECISION.md`), joined
  from `owners` at read time, so events written before ANR-004 carry it too.
  The numeric `ownerId` is still present; it is the Registrar's local key and
  consumers must not use it as identity.

## 3. Consumer rule (how a resolver applies a fact)

Given the current mirror row `C` and an incoming fact `I`:

1. `I.state` outside the vocabulary → ignore (and the cursor cannot advance past it).
2. No `C` → apply.
3. `C` is `Revoked` → ignore. **Nothing ever replaces a revocation.**
4. `I` is `Revoked` → apply, version `max(I.version, C.version)` (fail closed).
5. `I.version > C.version` → apply; otherwise ignore (duplicate or stale).

Consequences: duplicate, replayed, stale and out-of-order events are
no-ops; a revocation is effective as soon as any copy of it arrives; and no
sequence of events can reactivate a revoked node. The resolver database
enforces rule 3 and version monotonicity again (migration 013 triggers).

Identity-API snapshots (`GET /v1/nodes/:id`, now carrying `lifecycleVersion`)
are applied with the same rule. A snapshot without a version is stored as
version 0, so it only fills an empty slot or records a revocation.

When several local sources disagree (mirror, older identity cache), the
effective state is: `Revoked` if any source says so; otherwise the source with
the highest version.

**Owner principal (ANR-004, resolver migration 015).** The mirror records the
fact's `ownerPrincipalId` in `registrar_node_lifecycle.owner_principal_id`.
It is write-once: a fact whose state is a no-op still fills an empty principal,
and a fact naming a *different* principal is counted as an identity conflict
(`FEED_IDENTITY_CONFLICT`) and never overwrites it. A database trigger
enforces the same rule. A Registrar never moves a node between owners, so a
conflict means misconfiguration or tampering.

Rows mirrored before migration 015 have no principal, and the cursor never
revisits their events. At start, when any such row exists, the resolver
replays the signed feed from 0 up to its applied cursor. It fills only the
empty principals and leaves state, version and the cursor untouched. Until a
row is filled, payment identity for its node is unknown (fail closed).

## 4. Propagation protocol

### Push (low latency)
After a lifecycle change **commits**, the Registrar sends every event after
the subscriber's `delivered_seq` to the subscriber's endpoint:

```
POST <resolver>/v1/registrar/lifecycle-events
x-ans-lifecycle-subscription: <name>
x-ans-signature: t=<unix ms>,v1=<hex HMAC-SHA256(secret, "<t>.lifecycle-push:<raw body>")>
{ "source": "ant-registrar", "subscription": "<name>", "after": N, "headSeq": H, "events": [ ... ] }
→ 200 { "ok": true, "appliedThroughSeq": A }
```

`A` is the highest seq the resolver has applied **contiguously**. The
Registrar stores it as the new `delivered_seq`, so a resolver that lost
state rewinds delivery to where it really is. A failed delivery records
`attempts`, a machine `last_error` code and `next_attempt_at` (capped
exponential backoff, 1–30 s with jitter); a background pass (default every
5 s) retries due subscriptions, so delivery survives restarts on both sides.
Subscribers are served independently: one that hangs does not delay the others. A
push without an answer is sent again on another connection after 0.5 s, then 1 s and
so on; a failed one is retried when its backoff ends.

### Pull (reconciliation)
```
GET <registrar>/v1/lifecycle/events?after=<applied_seq>&limit=<n≤500>
x-ans-lifecycle-subscription: <name>
x-ans-signature: t=<unix ms>,v1=<hex HMAC-SHA256(secret, "<t>.lifecycle-feed:<name>:<after>:<limit>")>
→ 200 { "after", "headSeq", "nextAfter", "caughtUp", "events": [ ... ] }
  x-ans-signature: t=<unix ms>,v1=<hex HMAC-SHA256(secret, "<t>.lifecycle-feed-response:<request's x-ans-signature>:<raw body>")>
```

The answer is signed over the request's own signature (ANR-007), so it is an answer
to this request and no other. ant-resolver-public refuses one that is not.

The resolver pulls from its persisted cursor at start-up (restart and
reconnection recovery), every `REGISTRAR_LIFECYCLE_PULL_INTERVAL_MS`
(default 5 s; missed-push recovery), and immediately when a push reveals a
gap. `headSeq` is read before the events, so a resolver that has applied
through `headSeq` is provably caught up as of that read; it then records
`last_confirmed_at`, as of when it **sent** the request. Only a pull does this. A
push may be delayed or repeated, so it delivers facts and proves no freshness.

### Authentication
One shared secret per subscriber (≥ 32 characters). The Registrar keeps only
the *name* of the environment variable holding it (`secret_ref`); the
resolver holds the same value in `REGISTRAR_LIFECYCLE_SECRET`. Signatures
are bound to a purpose (push vs feed) and expire after 5 minutes; replaying
a valid message is harmless because application is idempotent. The feed is
not public: it enumerates every node of every owner.

### Feed reset
If a Registrar's feed is ever rebuilt (development `reset:dev` only), its
head can fall below a resolver's cursor. The resolver reports
`FEED_REGRESSED`, keeps its mirror (revocations are never discarded) and goes
stale, which fails payment closed. Operator action: reset that resolver's
`registrar_lifecycle_sync.applied_seq` to 0 for a full replay.

## 5. Enforcement (resolver)

Resolution requests never call the Registrar; they read the local mirror.

| Path | Revoked | Inactive / Retired | Unknown state value |
|---|---|---|---|
| `POST /v1/resolve/node` | 404 `NODE_REVOKED` (no Registrar call) | unchanged: rejected only with identity verification on | 404 `NODE_LIFECYCLE_INVALID` |
| `POST /v1/resolve/capsules` (incl. historical) | excluded in SQL + resolvability trace | unchanged: resolvable | excluded |
| `POST /v1/resolve/query` (incl. historical) | excluded in SQL + resolvability trace | unchanged: resolvable | excluded |
| `GET /v1/routing/index` | not counted | unchanged | not counted |

### Freshness and payment authorization (fail closed)

`GET /v1/lifecycle/status?owner_id=&node_id=` reports, from the local mirror:
effective state, version, basis (`feed`, `identity`, `identity_cache`,
`none`), freshness, discovery eligibility and the payment decision.

* **Feed current**: the resolver was provably caught up with the Registrar
  head within `LIFECYCLE_MAX_STALENESS_MS` (default 60 s).
* **Payment is authorized only** for an `Active` node whose state is current
  (from the feed while the feed is current, or from an Identity-API snapshot
  younger than the staleness bound) **and whose owner identity is
  consistent** (ANR-004). Lifecycle denials come first: `LIFECYCLE_REVOKED`,
  `LIFECYCLE_NOT_ACTIVE`, `LIFECYCLE_INVALID`, `LIFECYCLE_UNKNOWN` (no
  Registrar record, or sync disabled), `LIFECYCLE_STALE`. Then the identity
  denials:
  * `IDENTITY_OWNER_UNBOUND`: the local owner has no Registrar principal binding.
  * `IDENTITY_UNKNOWN`: no Registrar principal is known for the node.
  * `IDENTITY_MISMATCH`: the bound principal differs from the Registrar's.

  The Registrar principal comes from the mirror (feed), or from the identity
  cache where no feed row exists. The response's `identity` object reports
  `status`, `basis` and `owner_principal_id`. Every input is local state:
  **the payment decision never calls the Registrar.**
* **Discovery** (non-payment resolution) keeps its prior behavior when status
  is unknown or stale: the last known Registrar state governs, and only
  `Revoked` / out-of-vocabulary values are excluded.

Any paid or settlement-bearing use of a node must obtain
`payment.authorized === true` from this endpoint first. No such paid path
exists in the resolvers today (`resolution_events.fee_microunits` is always 0).

## 6. Exposure window

| Condition | Bound on a resolver serving a revoked node |
|---|---|
| Push healthy | push latency (measured; see ANR-003 report) |
| Push lost, pull healthy | ≤ pull interval (5 s) + one pull |
| Resolver down | none while down; on start it pulls before serving more than a moment (measured) |
| Registrar unreachable | discovery: until the Registrar is reachable again (last known state governs); **payment: ≤ `LIFECYCLE_MAX_STALENESS_MS` (60 s), then denied; Execution Capsules: ≤ `EXECUTION_MAX_AUTHORITY_AGE_MS` (15 s)** |

## 7. Operations

Registrar:
```
npm run db:migrate                     # applies 006
npm run subscriber -- --add --name resolver-public \
    --url https://<resolver>/v1/registrar/lifecycle-events \
    --secret-ref LIFECYCLE_SECRET_RESOLVER_PUBLIC
npm run subscriber -- --list           # delivery state; never prints secrets
# LIFECYCLE_SECRET_RESOLVER_PUBLIC=<≥32 chars> in the registrar's secret store
# LIFECYCLE_DELIVERY_INTERVAL_MS (default 5000), LIFECYCLE_PUSH_ENABLED=false to disable
```

Resolver (public or sandbox):
```
npm run db:migrate                     # applies 012 + 013
REGISTRAR_BASE_URL=https://<registrar>
REGISTRAR_LIFECYCLE_SUBSCRIPTION=resolver-public
REGISTRAR_LIFECYCLE_SECRET=<same value>
REGISTRAR_LIFECYCLE_PULL_INTERVAL_MS=5000    # optional
LIFECYCLE_MAX_STALENESS_MS=60000             # optional
```
Without the subscription settings the resolver runs as before; push returns
503 and every node reports payment `LIFECYCLE_UNKNOWN`.

## 8. Shared files

Byte-identical across the repositories that use them; change together:

| File | Registrar | Resolver public | Resolver sandbox |
|---|---|---|---|
| `src/services/lifecycleSignature.js` | ✓ | ✓ | ✓ |
| `test/fixtures/lifecycle-contract-vectors.json` | ✓ | ✓ | ✓ |
| `src/services/nodeLifecycle.js`, `lifecycleMirror.js`, `lifecyclePolicy.js`, `lifecycleSync.js`, `src/routes/lifecycle.js` | — | ✓ | ✓ |
| `src/services/identitySyncService.js`, `resolvabilityService.js` | — | ✓ | ✓ |
| `migrations/012_*.sql`, `migrations/013_*.sql`, `test/helpers/lifecycleFakeDb.js` | — | ✓ | ✓ |

Since ANR-006 `lifecycleMirror.js`, `lifecyclePolicy.js` and `lifecycleSync.js`
in ant-resolver-public are **ahead of the sandbox copy** (principal status, fast
recovery). The sandbox was outside that phase. Its copy keeps working and stores
principal events as rows it does not use, so it does **not** enforce principal
suspension. Synchronize them before the sandbox handles payment authority.

## 9. Principals on the feed (ANR-006)

A principal is a subject like a node. Its events have `eventType`
`PRINCIPAL_STATE`, its owner principal id in `nodeId`, and versions of its own;
sections 2 to 4 apply unchanged.

| `owners.status` | `state` |
|---|---|
| active | Active |
| suspended | Inactive |
| retired | Retired |

A principal is put on the feed by migration 009 or when it registers. Payment is
denied with `PRINCIPAL_NOT_ACTIVE` for every node of a principal that is not
Active. Scopes and Execution Capsules also require a reported status: silence is
`PRINCIPAL_STATE_UNKNOWN`. Publishing a scope catches up with the feed first, so
a principal registered just before is known.

**Ledger assignments (ANR-007)** use the same mechanism, with the agent id as the
subject: `docs/LEDGER_GOVERNANCE.md`.

**Recovery (ANR-REC-001).** While the Registrar is unreachable the resolver
repeats its pull after 250 ms, doubling to 1 s, instead of waiting for the
interval, and asks again every second while a request hangs. HTTP 3xx and 4xx
answers are refusals and wait for the interval. Payment stays denied until a
pull has caught up.

## Validation and owner identity

Cross-service validation scripts and the measured results are in
`e2e/lifecycle/` (lifecycle) and `e2e/identity/` (ANR-004 owner identity and
registration). Feed events carry the canonical `ownerPrincipalId`; their
numeric `ownerId` is the Registrar's local key
(`docs/OWNER_IDENTITY_DECISION.md`).

## Local development subscription

Configured 2026-12-29 for `ant-resolver-public` (subscription
`resolver-public-dev`). Secrets live only in git-ignored `.env` files
(mode 600) and are never printed:

1. Generate one random secret (>= 32 chars). Put it in this repo's `.env` as
   `LIFECYCLE_SECRET_RESOLVER_PUBLIC_DEV`, and in ant-resolver-public's
   `.env` as `REGISTRAR_LIFECYCLE_SECRET`, together with
   `REGISTRAR_LIFECYCLE_SUBSCRIPTION=resolver-public-dev` and
   `REGISTRAR_BASE_URL=http://127.0.0.1:4002`.
2. `npm run subscriber -- --add --name resolver-public-dev --url
   http://127.0.0.1:5175/v1/registrar/lifecycle-events --secret-ref
   LIFECYCLE_SECRET_RESOLVER_PUBLIC_DEV`
3. Bind resolver owners to Registrar principals:
   `node scripts/owner-principal.js --bind --owner-id <local id> --registrar-owner-slug <slug>`
   (ant-resolver-public). Mandatory since ANR-004 for verified resolution,
   registration and payment; the resolver database needs migrations 014 and 015.

Verification: `e2e/lifecycle/dev-subscription-verify.js`. Results:
`e2e/lifecycle/results/dev-subscription-results.json` (16/16; push, restart
reconciliation, revocation enforcement, unknown and stale fail closed). It
adds one labeled smoke node (left Revoked) and one smoke key (revoked).

`ant-resolver-sandbox` is deliberately **not** subscribed. Its `.env` targets
a remote/tunneled database that this setup does not change.

