// src/services/ledgerService.js
//
// Which execution ledger may consume an agent's Execution Capsules (ANR-007,
// docs/LEDGER_GOVERNANCE.md).
//
// Only an operator decides (scripts/ledger.js); there is no HTTP route, and an
// agent or its owner can only read the result. Registration assigns the default
// ledger. Every change is one append-only row, one audit event on the agent's
// Node and one AGENT_LEDGER event on the lifecycle feed, in one transaction, so
// resolvers enforce it from their mirror without asking.
//
// Moving an agent takes two steps: close(), after which no ledger is valid for it,
// then assign() with the digest of the handover imported into the new ledger.

'use strict';

const db = require('../db');
const { appendEvent } = require('./auditService');
const { appendLifecycleEvent } = require('./lifecycleFeed');
const { normalizeReason } = require('./lifecycle');
const { withTransaction } = require('./nodeService');
const { lockOwner } = require('./principalService');
const notifier = require('./lifecycleNotifier');

const EVENT_AGENT_LEDGER = 'AGENT_LEDGER';
const LEDGER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;

const fail = (code, message) => Object.assign(new Error(message), { code });

async function registerLedger({ ledgerId, label, makeDefault = false, operator }) {
  if (!LEDGER_ID_RE.test(String(ledgerId))) throw fail('LEDGER_INVALID', 'ledger id must be the UUID shown by the resolver\'s execution:ledger --show');
  if (!label || String(label).length > 128) throw fail('LEDGER_INVALID', 'a label of at most 128 characters is required');
  return withTransaction(async (conn) => {
    await conn.execute('INSERT INTO execution_ledgers (ledger_id, label, registered_by) VALUES (?, ?, ?)', [ledgerId, label, operator]);
    if (makeDefault) await setDefaultOn(conn, ledgerId);
    return { ledgerId, label, status: 'active', isDefault: makeDefault };
  }).catch((e) => { throw e.code === 'ER_DUP_ENTRY' ? fail('LEDGER_ALREADY_REGISTERED', 'this ledger is already registered') : e; });
}

async function setDefaultOn(conn, ledgerId) {
  await conn.execute('UPDATE execution_ledgers SET is_default = NULL WHERE is_default = 1 AND ledger_id <> ?', [ledgerId]);
  const [r] = await conn.execute("UPDATE execution_ledgers SET is_default = 1 WHERE ledger_id = ? AND status = 'active'", [ledgerId]);
  if (r.affectedRows !== 1) throw fail('LEDGER_NOT_ACTIVE', 'no such active ledger');
}
const setDefaultLedger = (ledgerId) => withTransaction((conn) => setDefaultOn(conn, ledgerId));

/** Agents whose current assignment is `ledgerId`. */
const CURRENT_ON = `SELECT a.agent_id FROM agent_ledger_assignments a WHERE a.ledger_id = ?
   AND NOT EXISTS (SELECT 1 FROM agent_ledger_assignments n WHERE n.agent_id = a.agent_id AND n.version > a.version)`;

/** Terminal. Refused while any agent is assigned to it. */
async function retireLedger(ledgerId) {
  return withTransaction(async (conn) => {
    // Conflicts with the foreign-key lock of an assignment being written now.
    const [rows] = await conn.execute('SELECT status FROM execution_ledgers WHERE ledger_id = ? FOR UPDATE', [ledgerId]);
    if (!rows.length) throw fail('LEDGER_NOT_ACTIVE', 'no such ledger');
    const [used] = await conn.execute(`${CURRENT_ON} LIMIT 1`, [ledgerId]);
    if (used.length) throw fail('LEDGER_IN_USE', 'agents are still assigned to this ledger');
    await conn.execute("UPDATE execution_ledgers SET status = 'retired', is_default = NULL WHERE ledger_id = ?", [ledgerId]);
    return { ledgerId, status: 'retired' };
  });
}

/** Append one version. The caller holds the owner row, which serializes an agent's changes. */
async function append(conn, { agentId, nodeId, ownerId, prior, ledgerId, handoverDigest = null, actor, reasonCode, reason = null }) {
  const version = (prior ? prior.version : 0) + 1;
  await conn.execute(
    'INSERT INTO agent_ledger_assignments (agent_id, version, ledger_id, handover_digest, reason_code, actor_type, actor_ref) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [agentId, version, ledgerId, handoverDigest, reasonCode, actor.method, actor.keyId],
  );
  await appendEvent(conn, { nodeId, eventType: EVENT_AGENT_LEDGER, ownerId, actor, reasonCode, reason, payload: { agentId, version, priorLedgerId: prior ? prior.ledgerId : null, ledgerId, handoverDigest } });
  await appendLifecycleEvent(conn, {
    nodeId: agentId, ownerId, eventType: EVENT_AGENT_LEDGER, priorState: prior ? stateOf(prior.ledgerId) : null, state: stateOf(ledgerId), version, reasonCode, ledgerId,
  });
  return { agentId, version, ledgerId, handoverDigest };
}
const stateOf = (ledgerId) => (ledgerId ? 'Active' : 'Inactive');

/** At registration: the default ledger, or nothing when none is configured (the agent then cannot execute). */
async function assignDefault(conn, { agentId, nodeId, ownerId, actor }) {
  const [rows] = await conn.execute("SELECT ledger_id FROM execution_ledgers WHERE is_default = 1 AND status = 'active' FOR SHARE");
  if (!rows.length) return null;
  return append(conn, { agentId, nodeId, ownerId, prior: null, ledgerId: rows[0].ledger_id, actor, reasonCode: 'agent_registered' });
}

async function currentAssignment(agentId, conn = null) {
  // In a transaction: the latest committed row, not the one of its snapshot.
  const [rows] = await (conn || db).execute(`SELECT version, ledger_id, handover_digest, assigned_at FROM agent_ledger_assignments WHERE agent_id = ? ORDER BY version DESC LIMIT 1${conn ? ' FOR UPDATE' : ''}`, [agentId]);
  return rows.length ? { version: Number(rows[0].version), ledgerId: rows[0].ledger_id, handoverDigest: rows[0].handover_digest, assignedAt: new Date(rows[0].assigned_at).toISOString() } : null;
}

async function change(agentId, why, fn) {
  const result = await withTransaction(async (conn) => {
    const [rows] = await conn.execute('SELECT a.node_id, n.owner_id FROM agent_registrations a JOIN nodes n ON n.id = a.node_id WHERE a.agent_id = ?', [agentId]);
    if (!rows.length) throw fail('AGENT_NOT_FOUND', 'Agent not found');
    await lockOwner(conn, rows[0].owner_id);
    const prior = await currentAssignment(agentId, conn);
    return append(conn, { agentId, nodeId: rows[0].node_id, ownerId: rows[0].owner_id, prior, ...why, ...(await fn(conn, prior)) });
  });
  notifier.kick(); // after COMMIT
  return result;
}

/** Step 1 of a move: no ledger may consume anything for this agent any more. */
async function closeAssignment({ agentId, actor, reasonCode, reason }) {
  return change(agentId, { actor, ...normalizeReason(reasonCode, reason) }, async (conn, prior) => {
    if (!prior || !prior.ledgerId) throw fail('LEDGER_ASSIGNMENT_CONFLICT', 'the agent has no open ledger assignment');
    return { ledgerId: null };
  });
}

/** The first assignment, or step 2 of a move. */
async function assignLedger({ agentId, ledgerId, handoverDigest = null, actor, reasonCode, reason }) {
  return change(agentId, { actor, ...normalizeReason(reasonCode, reason) }, async (conn, prior) => {
    if (prior && prior.ledgerId) throw fail('LEDGER_ASSIGNMENT_CONFLICT', 'close the current assignment first');
    if (prior ? !DIGEST_RE.test(String(handoverDigest)) : handoverDigest) throw fail('LEDGER_HANDOVER_REQUIRED', 'a reassignment, and only a reassignment, needs the handover digest printed by the resolver\'s execution:ledger --import');
    const [rows] = await conn.execute("SELECT ledger_id FROM execution_ledgers WHERE ledger_id = ? AND status = 'active' FOR SHARE", [ledgerId]);
    if (!rows.length) throw fail('LEDGER_NOT_ACTIVE', 'no such active ledger');
    return { ledgerId, handoverDigest };
  });
}

/** Give every agent that never had a ledger the default one. */
async function assignUnassigned({ actor, reasonCode, reason }) {
  const [d] = await db.execute('SELECT ledger_id FROM execution_ledgers WHERE is_default = 1');
  if (!d.length) throw fail('LEDGER_NOT_ACTIVE', 'no default ledger is configured');
  const [rows] = await db.execute('SELECT a.agent_id FROM agent_registrations a WHERE NOT EXISTS (SELECT 1 FROM agent_ledger_assignments l WHERE l.agent_id = a.agent_id) ORDER BY a.agent_id');
  const out = [];
  for (const r of rows) out.push(await assignLedger({ agentId: r.agent_id, ledgerId: d[0].ledger_id, actor, reasonCode, reason }));
  return out;
}

async function listLedgers() {
  const [rows] = await db.execute('SELECT ledger_id, label, status, is_default FROM execution_ledgers ORDER BY created_at');
  const out = [];
  for (const r of rows) {
    const [agents] = await db.execute(CURRENT_ON, [r.ledger_id]);
    out.push({ ledgerId: r.ledger_id, label: r.label, status: r.status, isDefault: Boolean(r.is_default), agents: agents.length });
  }
  return out;
}

module.exports = { registerLedger, setDefaultLedger, retireLedger, assignDefault, currentAssignment, closeAssignment, assignLedger, assignUnassigned, listLedgers };
