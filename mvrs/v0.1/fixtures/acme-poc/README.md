# Acme Purchasing POC fixtures (MVRS v0.1)

**SYNTHETIC. NONPRODUCTION. NO REAL PARTY, ACCOUNT, ENROLLMENT OR AUTHENTICATION.**

Every record has `"environment": "synthetic"`. Every external reference and
party identifier starts with `synthetic`. The test suite enforces both
(`test/mvrs.test.js`).

| File | Record |
|---|---|
| `principal.json` | Acme Purchasing LLC (organization, US-DE), one authorized representative, one FI relationship |
| `consent-disclosure.json` | The representative's acceptance of a synthetic disclosure |
| `node.json` | The Registrar-issued Node owned by Acme's principal |
| `agent.json` | Acme Purchasing Agent 01: procurement purpose, principal-operated, one Ed25519 execution key |
| `fi-permission.json` | Synthetic First Example Bank permission: USD, $1,000 per transaction, $5,000 per day, step-up above $250, FI-liable |
| `scope-capsule.json` | $500 per transaction, $2,000 daily aggregate, procurement, Synthetic Vendors A and B, Q1 2027, attested by the representative and acknowledged by the FI |
| `execution-authorization-capsule.json` | $475.00 to Synthetic Vendor B: signed by the agent's execution key, 120-second single-use lifetime, FI-approved with synthetic references, step-up passed (synthetic provider), Visa profile `not_enrolled`, one advisory risk signal |

What the fixtures do **not** claim:

- **Payment networks:** no Visa or Mastercard enrollment. The network profile says `not_enrolled`.
- **Step-up:** no Koard (or any real provider) authentication. The provider is `synthetic-step-up-provider`.
- **FI:** no real FI decision. Every FI reference is `synthetic-…`.

The Ed25519 key pair was generated once, in memory. The private key was
discarded; the public key is in `agent.json`, and the tests verify the
signature in `execution-authorization-capsule.json`. To change a signed field,
regenerate the set with a new key rather than editing it by hand.

Validate: `npm run mvrs:validate`.
