// src/routes/registrations.js
//
// ANR-005 registration API (docs/REGISTRATION_CONTRACT.md).
//
//   POST /v1/registrations/principal          owner key; register the principal
//   GET  /v1/registrations/principal          owner key; own record
//   GET  /v1/registrations/principal/governance   owner key; status, approval keys, history
//   POST /v1/registrations/principal/suspension   owner key; suspend ITSELF (reinstating is
//                                             for operators: scripts/principal.js)
//   POST /v1/registrations/principal/keys/:keyId/revoke   owner key + approval signature
//   POST /v1/registrations/agents             owner key; register agent + issue Node
//   GET  /v1/registrations/agents/:agentId    owner key; own agent
//   GET  /v1/registrations/agents/:agentId/binding
//        subscribed resolvers only. The request is signed with the lifecycle
//        subscription secret (its own purpose) and so is the response, which
//        lets the resolver authenticate the Registrar's answer.

'use strict';

const { Router } = require('express');
const db = require('../db');
const authRegistrar = require('../middleware/authRegistrar');
const sig = require('../services/lifecycleSignature');
const registrations = require('../services/registrationService');
const principals = require('../services/principalService');
const { sendMappedError } = require('../utils/httpErrorMap');

const PURPOSE_BINDING = 'agent-binding';
const PURPOSE_BINDING_RESPONSE = 'agent-binding-response';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const router = Router();
const handle = (fn) => async (req, res) => { try { await fn(req, res); } catch (err) { sendMappedError(res, err); } };

router.post('/principal', authRegistrar, handle(async (req, res) => {
  const r = await registrations.registerPrincipal(req.registrarAuth, req.body || {});
  res.status(r.alreadyRegistered ? 200 : 201).json(r);
}));

router.get('/principal', authRegistrar, handle(async (req, res) => {
  res.json(await registrations.getPrincipal(req.registrarAuth));
}));

router.get('/principal/governance', authRegistrar, handle(async (req, res) => {
  res.json(await principals.principalGovernance(req.registrarAuth));
}));

router.post('/principal/suspension', authRegistrar, handle(async (req, res) => {
  const { reason_code: reasonCode, reason } = req.body || {};
  res.json(await principals.setPrincipalStatus({ ownerId: req.registrarAuth.ownerId, status: 'suspended', actor: req.registrarAuth, reasonCode, reason }));
}));

router.post('/principal/keys/:keyId/revoke', authRegistrar, handle(async (req, res) => {
  res.json(await registrations.revokeApprovalKey(req.registrarAuth, req.params.keyId, req.body || {}));
}));

router.post('/agents', authRegistrar, handle(async (req, res) => {
  const r = await registrations.registerAgent(req.registrarAuth, req.body || {});
  res.status(r.alreadyRegistered ? 200 : 201).json(r);
}));

router.get('/agents/:agentId', authRegistrar, handle(async (req, res) => {
  res.json(await registrations.getAgent(req.registrarAuth, req.params.agentId));
}));

router.get('/agents/:agentId/binding', handle(async (req, res) => {
  const denied = () => res.status(401).json({ error: 'agent binding authentication failed', code: 'BINDING_AUTH_FAILED' });
  const { agentId } = req.params;
  const name = String(req.get(sig.SUBSCRIPTION_HEADER) || '');
  if (!UUID_RE.test(agentId) || !name || name.length > 64) return denied();
  const [subs] = await db.execute("SELECT id, secret_ref FROM lifecycle_subscriptions WHERE name = ? AND status = 'active' LIMIT 1", [name]);
  if (!subs || subs.length === 0) return denied();
  const secret = process.env[subs[0].secret_ref];
  if (!sig.verify(secret, PURPOSE_BINDING, `${name}:${agentId}`, req.get(sig.SIGNATURE_HEADER)).ok) return denied();
  const body = JSON.stringify(await registrations.agentBinding(agentId));
  res.set(sig.SIGNATURE_HEADER, sig.sign(secret, PURPOSE_BINDING_RESPONSE, `${name}:${body}`));
  return res.type('application/json').send(body);
}));

module.exports = router;
