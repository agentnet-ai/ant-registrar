# ANR-006 entry controls

Recorded at ANR-005 closure (2026-12-30). Both controls are **mandatory for
ANR-006**. Neither is implemented. ANR-006 itself needs separate authorization.

## 1. Principal suspension must invalidate effective delegated authority

**Today:** suspending a principal (`owners.status`) blocks new registrations
and new scope publications. A scope that is already published **still
verifies**: owner status is not on the lifecycle feed, and resolution reads
local state only.

**Workaround:** revoke the Nodes of the principal's agents as well. The owner's
key can still do this while the principal is suspended.

**Done when:** after suspension, resolving or verifying any scope of that
principal is denied within the same bound as a Node revocation, fail closed,
with no synchronous Registrar call added to verification.

## 2. Representative approval credentials must support revocation

**Today:** there is no API, only operator SQL
(`registration_keys.status = 'revoked'`, terminal by trigger). Once set, the
key can approve no new agent (`REPRESENTATIVE_APPROVAL_INVALID`) and no new
scope (`DELEGATION_UNAUTHORIZED`). Scopes it approved earlier still verify.

**Done when:** an authenticated, audited revocation exists; the credential can
approve nothing afterwards; and there is an explicit decision on scopes it
approved before revocation, in particular after a key compromise.

Evidence: `e2e/registration/harness.js`, step 12, and
`e2e/registration/dev-closeout-verify.js`.

## ANR-REC-001: authorization recovery latency

Status: **open**. Required before production acceptance.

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
`LIFECYCLE_CONTRACT.md`. No target value has been set.
