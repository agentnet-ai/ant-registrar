# Decision: canonical owner identity

**Status:** decided 2026-12-29 (ANR-003 closeout). **Not yet implemented.**

## Decision

The **Registrar-issued, stable principal/owner ID is canonical** for owner
identity across AgentNet components. Numeric owner IDs local to any other
component (for example `ant_resolver.owners.owner_id`) are implementation
details. They are not identity, must not be compared across systems, and must
not appear in cross-component contracts as owner identity.

## Why

ANR-003 validation found that resolver identity verification compares the
caller's resolver-local `owner_id` with the Registrar's owner ID
(`NODE_NOT_IN_NAMESPACE` on mismatch). This works only because the capsulizer
writes the same number into both databases, and nothing enforces that. Two
independently auto-incremented registries will diverge. The Registrar is the
authority for nodes and their lifecycle (ANS Core v2.0 §8.4), so it is also the
natural authority for the principals that own them.

## Consequences (for the implementing phase)

- Cross-system references (Identity API responses, the lifecycle feed's
  `ownerId`, publisher onboarding) carry the Registrar principal ID.
- Each consumer keeps an explicit, persisted mapping from its local owner
  row to the Registrar principal ID. It never assumes numeric equality.
- Identity verification compares Registrar principal IDs through that
  mapping.
- Still to decide: whether the Registrar's existing `owners.owner_id`
  becomes the stable principal ID, or the Registrar issues a separate
  opaque principal identifier. The canonical-authority rule holds either
  way.

## Current state (unchanged by this record)

- Registrar `owners.owner_id` (BIGINT) is what the Identity API and the
  lifecycle feed (`ownerId`) expose today.
- The resolver's `owners.owner_id` happens to equal it for nodes issued
  through the capsulizer. No mapping column exists yet.
- Related: ant-resolver-public `docs/REGISTRAR_ISSUANCE_CONSOLIDATION.md`
  (this mapping is a prerequisite of step 2 there).
