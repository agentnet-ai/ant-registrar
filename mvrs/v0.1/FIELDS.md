# MVRS v0.1 field classification

Generated from the schemas by `npm run mvrs:fields`; `test/mvrs.test.js` fails if this file drifts.
"External" marks fields issued by a party outside AgentNet. Every record also carries `mvrsVersion`,
`recordType` (or `profile`) and `environment`, omitted below.

## MVRS v0.1 Agent registration

| Field | Presence | Issued by | External |
|---|---|---|---|
| `agentId` | required | registrar |  |
| `principalId` | required | registrar |  |
| `displayName` | required | principal |  |
| `operator` | required | agent-operator |  |
| `declaredPurpose` | required | principal |  |
| `executionKeys` | required | agent-operator |  |
| `nodeId` | required | registrar |  |
| `registeredBy` | required | principal |  |
| `status` | required | registrar |  |
| `registeredAt` | required | registrar |  |

## MVRS v0.1 Consent and disclosure evidence

| Field | Presence | Issued by | External |
|---|---|---|---|
| `consentRecordId` | required | agentnet |  |
| `principalId` | required | registrar |  |
| `representativeId` | required | principal |  |
| `disclosure` | required | agentnet |  |
| `consentScope` | required | principal |  |
| `method` | required | principal |  |
| `consentedAt` | required | agentnet |  |
| `evidence` | required | agentnet |  |
| `withdrawnAt` | optional | principal |  |

## MVRS v0.1 Execution Authorization Capsule

| Field | Presence | Issued by | External |
|---|---|---|---|
| `eacId` | required | agent |  |
| `scope` | required | agent |  |
| `evidence` | optional | agent |  |
| `principalId` | required | registrar |  |
| `agentId` | required | registrar |  |
| `nodeId` | required | registrar |  |
| `executionKeyId` | required | agent-operator |  |
| `transaction` | required | agent |  |
| `transactionDigest` | required | agent |  |
| `issuedAt` | required | agent |  |
| `expiresAt` | required | agent |  |
| `replay` | required | agent |  |
| `agentSignature` | required | agent |  |
| `fiAuthorization` | required | financial-institution | yes |
| `stepUp` | conditional: fiAuthorization.constraints.stepUpRequired is true | step-up-provider | yes |
| `networkRegistration` | optional | card-network | yes |
| `riskIntelligence` | optional | risk-intelligence | yes |
| `status` | required | agentnet |  |

## MVRS v0.1 FI authorization decision

| Field | Presence | Issued by | External |
|---|---|---|---|
| `decisionId` | required | financial-institution | yes |
| `paymentId` | required | financial-institution | yes |
| `fi` | required | financial-institution | yes |
| `requestDigest` | required | financial-institution | yes |
| `transactionDigest` | required | financial-institution | yes |
| `sequence` | required | financial-institution | yes |
| `decision` | required | financial-institution | yes |
| `decisionRef` | required | financial-institution | yes |
| `policyRef` | required | financial-institution | yes |
| `riskEvidenceRefs` | optional | financial-institution | yes |
| `decidedAt` | required | financial-institution | yes |
| `validUntil` | conditional: decision is approve | financial-institution | yes |

## MVRS v0.1 FI authorization request

| Field | Presence | Issued by | External |
|---|---|---|---|
| `paymentId` | required | agentnet |  |
| `fi` | required | financial-institution | yes |
| `principalId` | required | registrar |  |
| `agentId` | required | registrar |  |
| `nodeId` | required | registrar |  |
| `scope` | required | agentnet |  |
| `executionCapsule` | required | agent |  |
| `transactionDigest` | required | agent |  |
| `verification` | required | agentnet |  |
| `evidence` | required | agentnet |  |
| `permissionRef` | required | financial-institution | yes |
| `riskIntelligence` | optional | risk-intelligence | yes |
| `decisionRequired` | required | agentnet |  |
| `issuedAt` | required | agentnet |  |

## MVRS v0.1 FI payment status

| Field | Presence | Issued by | External |
|---|---|---|---|
| `statusId` | required | financial-institution | yes |
| `paymentId` | required | financial-institution | yes |
| `fi` | required | financial-institution | yes |
| `transactionDigest` | required | financial-institution | yes |
| `status` | required | financial-institution | yes |
| `statusRef` | conditional: status is received or rejected | financial-institution | yes |
| `asOf` | required | financial-institution | yes |

## MVRS v0.1 FI permission reference

| Field | Presence | Issued by | External |
|---|---|---|---|
| `permissionId` | required | agentnet |  |
| `fi` | required | financial-institution | yes |
| `permissionRef` | required | financial-institution | yes |
| `principalId` | required | registrar |  |
| `agentId` | required | registrar |  |
| `instrumentRef` | required | financial-institution | yes |
| `restrictions` | required | financial-institution | yes |
| `delegation` | optional | financial-institution | yes |
| `riskPolicyRef` | optional | financial-institution | yes |
| `liabilityHolder` | required | financial-institution | yes |
| `status` | required | financial-institution | yes |
| `issuedAt` | required | financial-institution | yes |
| `effectiveAt` | optional | financial-institution | yes |
| `expiresAt` | required | financial-institution | yes |

## MVRS v0.1 Network registration profile (optional)

| Field | Presence | Issued by | External |
|---|---|---|---|
| `network` | required | card-network | yes |
| `networkName` | conditional: network is other | card-network | yes |
| `programRef` | optional | card-network | yes |
| `status` | required | card-network | yes |
| `agentEnrollmentRef` | conditional: status is enrolled or suspended | card-network | yes |
| `tokenRef` | optional | card-network | yes |
| `asOf` | required | agentnet |  |

## MVRS v0.1 Node identity and lifecycle

| Field | Presence | Issued by | External |
|---|---|---|---|
| `nodeId` | required | registrar |  |
| `ownerPrincipalId` | required | registrar |  |
| `issuer` | required | registrar |  |
| `state` | required | registrar |  |
| `lifecycleVersion` | required | registrar |  |
| `issuedAt` | required | registrar |  |
| `stateChangedAt` | conditional: lifecycleVersion is greater than 1 | registrar |  |

## MVRS v0.1 Principal delegation

| Field | Presence | Issued by | External |
|---|---|---|---|
| `delegationId` | required | principal |  |
| `principalId` | required | registrar |  |
| `agentId` | required | registrar |  |
| `nodeId` | required | registrar |  |
| `fi` | required | principal |  |
| `approvedBy` | required | principal |  |
| `statement` | required | principal |  |
| `actions` | required | principal |  |
| `paymentRails` | required | principal |  |
| `purposeCodes` | required | principal |  |
| `limits` | required | principal |  |
| `allowedCounterparties` | optional | principal |  |
| `validFrom` | required | principal |  |
| `validUntil` | required | principal |  |
| `approvedAt` | required | principal |  |

## MVRS v0.1 Principal registration

| Field | Presence | Issued by | External |
|---|---|---|---|
| `principalId` | required | registrar |  |
| `principalType` | required | principal |  |
| `legalName` | required | principal |  |
| `jurisdiction` | required | principal |  |
| `registrationNumber` | conditional: principalType is organization | government-registry | yes |
| `identityVerification` | required | identity-verifier | yes |
| `authorizedRepresentatives` | required | principal |  |
| `fiRelationships` | required | financial-institution | yes |
| `consentRecordIds` | conditional: principalType is individual | agentnet |  |
| `status` | required | registrar |  |
| `registeredAt` | required | registrar |  |

## MVRS v0.1 Scope Capsule

| Field | Presence | Issued by | External |
|---|---|---|---|
| `scopeCapsuleId` | required | agentnet |  |
| `version` | required | agentnet |  |
| `supersedes` | conditional: version is greater than 1 | agentnet |  |
| `principalId` | required | registrar |  |
| `agentId` | required | registrar |  |
| `nodeId` | required | registrar |  |
| `fiPermission` | required | financial-institution | yes |
| `limits` | required | principal |  |
| `purposeCodes` | required | principal |  |
| `actions` | optional | principal |  |
| `paymentRails` | optional | principal |  |
| `fiRestrictions` | optional | financial-institution | yes |
| `authority` | optional | agentnet |  |
| `allowedCounterparties` | optional | principal |  |
| `validFrom` | required | principal |  |
| `validUntil` | required | principal |  |
| `approval` | required | principal |  |
| `contentDigest` | required | agentnet |  |
| `status` | required | agentnet |  |

## MVRS v0.1 Step-up authentication profile (optional, provider-neutral)

| Field | Presence | Issued by | External |
|---|---|---|---|
| `provider` | required | step-up-provider | yes |
| `subject` | required | principal |  |
| `method` | required | step-up-provider | yes |
| `assuranceLevel` | required | step-up-provider | yes |
| `challengeRef` | required | step-up-provider | yes |
| `resultRef` | required | step-up-provider | yes |
| `result` | required | step-up-provider | yes |
| `completedAt` | required | step-up-provider | yes |
| `boundTransactionDigest` | required | agentnet |  |
