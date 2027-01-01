# Execution ledger governance (ANR-007)

An Execution Capsule (the agent's signed payment request) is consumed once, in the **execution ledger** it names. Which
ledger may consume an agent's capsules is decided by the Registrar, not by the
agent: each agent has at most one current ledger.

## Rules

- The operator registers ledgers. One can be the default; a new agent is assigned
  to it in the same transaction that registers the agent. Without a default the
  agent has no ledger and cannot execute.
- An agent or its owner can read the assignment (`executionLedger` in
  `GET /v1/registrations/agents/:agentId`) and must name that id in
  `replay.ledgerId`. There is no way to request one.
- Assignments are versioned and append-only. Each change is one audit event and one
  event on the lifecycle feed. Resolvers enforce it from their own mirror, without
  asking the Registrar.
- An agent never moves directly. The assignment is first **closed**, so that no
  ledger is valid, and then a new ledger is assigned with the digest of the
  handover of what was already consumed. The database enforces both.
- Only an eligible agent is assigned: its Node and principal are active, its
  registration records are intact and name the same principal as the Node's owner, and
  it has an unexpired execution key. Nothing is repaired or reactivated for it.
- A retired ledger is never used again. A ledger with agents cannot be retired.

## On the lifecycle feed

| Field | Value |
|---|---|
| `eventType` | `AGENT_LEDGER` |
| `nodeId` | the **agent** id; it has versions of its own, like a principal |
| `ledgerId` | the ledger, or null when closed |
| `state` | `Active` with a ledger, `Inactive` when closed |

A consumer that does not know the type stores a row it does not use.

## Operator commands

```bash
npm run ledger -- --list
npm run ledger -- --register <ledger id> --label <text> --default --operator <ref>
npm run ledger -- --assign-unassigned --reason-code <code> --operator <ref>
npm run ledger -- --close-agent <agent id> --reason-code <code> --operator <ref>
npm run ledger -- --assign-agent <agent id> --ledger <ledger id> \
    --handover-digest <sha-256> --reason-code <code> --operator <ref>
npm run ledger -- --retire <ledger id> --operator <ref>
```

The ledger id is shown by the resolver's `npm run execution:ledger -- --show`. The
handover is made with the resolver's `--export-agent` and `--import`; without it
the new ledger refuses the agent.

`--assign-unassigned` gives the default ledger to eligible agents that never had one
and can be repeated. It accounts for every registered agent:

| Result | Meaning |
|---|---|
| `assigned` | assigned by this run |
| `alreadyAssigned` | not touched |
| `excluded` | Node or principal not active, assignment closed, or no valid execution key |
| `unresolved` | identity evidence missing or contradictory, or a failed write: look into it; the command exits 2 |

`nodesWithoutAgent` counts Nodes that no registered agent uses; they are never assigned.

## Migration 010

Adds `execution_ledgers`, `agent_ledger_assignments` and `lifecycle_events.ledger_id`.
It changes no existing row and assigns nothing to existing agents: use
`--assign-unassigned`. Resolvers must be able to read the assignment before the
first one is made, or they miss it: deploy them first, then register a ledger.
