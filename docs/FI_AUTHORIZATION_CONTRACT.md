# FI authorization and idempotency contract (ANR-007)

What AgentNet and a financial institution (FI) say to each other about one payment.
It does not depend on a payment rail. **Status: proposed by AgentNet, exercised with
synthetic data only. No FI has reviewed or agreed to it.**

AgentNet establishes who is asking and with what delegated authority. **Only the FI
approves, pends or declines.** AgentNet holds no key that could sign a decision, has
no function that creates one, and treats silence as "not obtained".

The Execution Capsule named below (MVRS `execution-authorization-capsule`) is the
**agent's signed payment request**. It is not an approval.

## Records

Schemas in `mvrs/v0.1/schemas`, functions in `src/mvrs/fiAuthorization.js`. Each is
signed with Ed25519 over the canonical JSON of the record.

| Record | From | Content |
|---|---|---|
| `fi-authorization-request` | the resolver that verified the capsule | principal, agent and Node ids; scope reference and digest; Execution Capsule reference and digest; digest of the exact instruction; `paymentId`; the verification result, when, and as of what authority state; the digests of the delegation and the FI's own permission; optional risk references. The instruction is sent with it and must match the digest. |
| `fi-authorization-decision` | the FI | `approve`, `pend` or `decline`; the digests of the request and instruction it answers; the FI's decision and policy references; a sequence; for an approval, until when it may be used |
| `fi-payment-status` | the FI | `received`, `rejected` or `not_received`, for one `paymentId`, as of a time |

**Risk intelligence** (for example from FirstSi) is optional and carried as
references: provider, assessment, evidence. The schema has no field for a score, and
every reference says `advisory: true` and `verifiedByAgentNet: false`.

**Decisions.** The highest sequence is current, so an earlier one cannot be replayed
over a later one. `decline` is final for the payment. An approval that has run out
is no approval.

## Payment identity

`paymentId = "anpay1_" + base64url(SHA-256("agentnet:payment:1\n" + canonical JSON of { agentId, transactionRef }))`

It is the idempotency key at the FI and on the rail. It is the same for every
capsule, resolver, ledger and retry of the payment. `eac_id` is not enough: a
capsule lives for a minute, so a payment that the FI pends needs a second capsule,
with another `eac_id`. The `eac_id` is still in the request as evidence.

One `transactionRef` stands for one instruction. The same reference with a different
instruction is refused; the agent uses a new reference.

## Two stages

Authorization and submission are separate:

```
verify -> reserve -> FI request -> FI decision -> commit -> begin submission -> submit
                                   pend: wait     (once)    (once per attempt)
                                   decline: stop
```

*Begin submission* answers `may_submit: true` to one caller, and only if the capsule
is committed, the FI's current decision is an unexpired approval of this exact
instruction, and the authority still stands.

**An uncertain outcome is never resolved by submitting again.** After *begin*, every
further request, also from another resolver, is answered `may_submit: false,
next: "reconcile"`. The caller asks the FI by `paymentId`. Only the FI's signed
`not_received`, dated after the attempt began, allows another attempt, with the same
`paymentId`.

## What the FI has to provide

AgentNet cannot see the rail, so it cannot prove on its own that a payment happens
only once. To be agreed in writing and tested with each FI:

1. It treats `paymentId` as the idempotency key and remembers it longer than any
   retry or reconciliation can take.
2. A repeat returns the first result and moves nothing.
3. It answers "what happened to this `paymentId`?", and `not_received` means that a
   submission still under way with that id will not be executed as a second payment.
4. It says how it treats a repeated `transactionRef` with another instruction.
5. It checks the request's signature against a resolver key it received directly,
   and that the instruction matches the digest.
