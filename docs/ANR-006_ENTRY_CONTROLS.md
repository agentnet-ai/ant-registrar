# ANR-006 entry controls

Recorded at ANR-005 closure (2026-12-30) as mandatory for ANR-006. **Both are
implemented** (`REGISTRATION_CONTRACT.md`, "Governance"), locally and with
synthetic data.

1. **Principal suspension invalidates effective delegated authority.** Every
   scope and open reservation of the principal is denied through the existing
   feed, with no Registrar call during verification. Suspension to denial was
   4 ms with a healthy push.
2. **Representative approval credentials can be revoked**, authenticated and
   audited. A revoked credential approves nothing new. Decision: scopes it
   approved earlier stay valid unless suspended, revoked, expired or
   invalidated by the FI.

Evidence: `e2e/execution/harness.js`, `test/registrations.test.js`, and
ant-resolver-public `test/execution-authorization-mysql.test.js`.

## ANR-REC-001: authorization recovery latency

Status: **open for production acceptance only.** The objective (p95 under 2 s) is
met in local measurement (ANR-006, below).

**Requirement:**

1. Improve the measured 14.7-second authorization recovery period.
2. Preserve fail-closed behavior.
3. Validate p50/p95/p99 recovery performance before production acceptance.

**The measurement:** 14.7 s from the Registrar being reachable again to payment
being authorized again, after an outage longer than the staleness bound. It is a
single sample from the local development environment (ANR-003, 2026-12-29:
`e2e/lifecycle/results/dev-subscription-results.json`, produced by
`e2e/lifecycle/dev-subscription-verify.js`), so it says nothing about the
distribution yet.

**Context:** authorization and scope verification are denied once lifecycle
state is older than `LIFECYCLE_MAX_STALENESS_MS` (default 60 s). They resume
after the next successful feed confirmation; the resolver pulls every
`REGISTRAR_LIFECYCLE_PULL_INTERVAL_MS` (default 15 s). See
`LIFECYCLE_CONTRACT.md`.

**ANR-006 measurement** (2026-12-30, `e2e/execution/recovery.js`, results in
`e2e/execution/results/recovery-results.json`). One Registrar, 28 resolver sync
instances, pull only, 15 s interval, principal status changing throughout. Time
from connectivity restored to lifecycle evidence current, in milliseconds:

| Case | n | p50 | p95 | p99 |
|---|---|---|---|---|
| All outages | 112 | 426 | 861 | 1189 |
| Connections refused | 56 | 341 | 830 | 861 |
| Packets lost | 56 | 444 | 1099 | 1440 |
| Registrar restarted | 28 | 217 | 380 | 387 |
| Resolver sync restarted | 28 | 21 | 23 | 23 |
| ANR-005 code, refused / lost | 24 / 24 | 12994 / 12995 | 14373 / 14425 | 14409 / 14477 |

In no case was evidence reported current while stale, or without the events
missed during the outage. The ANR-005 rows are near its worst case: each outage
began soon after a pull. The p99 of 56 samples is the slowest one.

**Production requirement:** repeat the measurement in the production topology
(real network, TLS, load balancer, managed MySQL), with at least 100 outages,
and accept only if p95 is under 2 s and no stale evidence is accepted.
