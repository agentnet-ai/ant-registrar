// Which agents --assign-unassigned and --assign-agent may give a ledger (ANR-007A).
// Real MySQL, synthetic registrations; scratch database only.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { execFile } = require('child_process');
const path = require('path');
const db = require('../src/db');
const mvrs = require('../src/mvrs');
const { createAcme, newKey } = require('../src/mvrs/syntheticAcme');

process.env.LIFECYCLE_PUSH_ENABLED = 'false';
const IT = process.env.REGISTRAR_IT_DB;
const DB = IT && IT.replace(/_test$/, '_elig_test');
const skip = !IT ? 'set REGISTRAR_IT_DB=<name>_test to run against local MySQL'
  : !/_test$/.test(IT) || !['localhost', '127.0.0.1', '::1'].includes(process.env.DB_HOST) ? 'REGISTRAR_IT_DB must end in _test and DB_HOST must be loopback' : false;

test('ledger assignment: eligible agents only, repeatable, every agent accounted for (live MySQL)', { skip }, async () => {
  const mysql = require('mysql2/promise');
  const base = { host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD };
  const admin = await mysql.createConnection({ ...base, multipleStatements: true });
  await admin.query(`DROP DATABASE IF EXISTS \`${DB}\`; CREATE DATABASE \`${DB}\`; USE \`${DB}\``);
  const pool = mysql.createPool({ ...base, database: DB, connectionLimit: 6 });
  try {
    await require('../scripts/migrate').runMigrations(admin);
    db.setPool(pool);
    const registrations = require('../src/services/registrationService');
    const principals = require('../src/services/principalService');
    const nodes = require('../src/services/nodeService');
    const ledgers = require('../src/services/ledgerService');
    const actor = { method: 'operator_cli', keyId: 'it' };
    const why = { actor, reasonCode: 'synthetic_test' };

    const owner = async (slug) => {
      await admin.query('INSERT INTO owners (owner_slug) VALUES (?)', [slug]);
      const [[o]] = await admin.query('SELECT owner_id, owner_principal_id FROM owners WHERE owner_slug = ?', [slug]);
      const auth = { ownerId: o.owner_id, ownerSlug: slug, ownerPrincipalId: o.owner_principal_id, ownerStatus: 'active', keyId: 'it', method: 'registrar_key' };
      const acme = createAcme({ principalId: auth.ownerPrincipalId });
      await registrations.registerPrincipal(auth, acme.principalRequest());
      return { auth, agent: async () => (await registrations.registerAgent(auth, acme.agentRequest({}, { agentKey: newKey(`agent-${crypto.randomUUID()}`) }))).record };
    };
    const A = await owner('active');

    const agents = {};
    for (const name of ['ok1', 'ok2', 'elsewhere', 'closed', 'inactive', 'retired', 'revoked']) agents[name] = await A.agent();
    for (const [name, state] of [['inactive', 'Inactive'], ['retired', 'Retired'], ['revoked', 'Revoked']]) await nodes.transitionNode(A.auth, agents[name].nodeId, { state, reasonCode: 'synthetic_test' });
    for (const [name, status] of [['suspended', 'suspended'], ['gone', 'retired']]) {
      const o = await owner(name);
      agents[name] = await o.agent();
      await principals.setPrincipalStatus({ ownerId: o.auth.ownerId, status, ...why });
    }
    await nodes.issueNode(A.auth); // a Node without an agent

    // Records the service would never write. The tables are immutable, so they are inserted as such.
    const B = await owner('other');
    const plant = async (name, { edit = () => {}, digest, principalId = A.auth.ownerPrincipalId, nodeOwner = A.auth, key = 'active' } = {}) => {
      const { nodeId } = await nodes.issueNode(nodeOwner);
      const record = { ...JSON.parse(JSON.stringify(agents.ok1)), agentId: crypto.randomUUID(), nodeId, principalId };
      record.executionKeys[0].keyId = `planted-${name}`;
      edit(record);
      await admin.query("INSERT INTO agent_registrations (agent_id, principal_id, node_id, environment, request_digest, record_json, record_digest, evidence_json, registered_by_key) VALUES (?, ?, ?, 'synthetic', ?, ?, ?, '{}', 'it')",
        [record.agentId, principalId, nodeId, crypto.randomBytes(32).toString('hex'), JSON.stringify(record), digest || mvrs.sha256(record).value]);
      if (key) await admin.query("INSERT INTO registration_keys (principal_id, holder_type, holder_id, key_id, public_key_x, status) VALUES (?, 'agent', ?, ?, ?, ?)", [principalId, record.agentId, record.executionKeys[0].keyId, newKey('x').jwk.x, key]);
      agents[name] = record;
    };
    await plant('expiredKey', { edit: (r) => { r.executionKeys[0].notAfter = '2026-01-01T00:00:00Z'; } });
    await plant('revokedKey', { key: 'revoked' });
    await plant('noKey', { key: null });
    await plant('altered', { digest: '0'.repeat(64) });
    await plant('foreignNode', { nodeOwner: B.auth });
    await plant('otherPrincipalInRecord', { edit: (r) => { r.principalId = B.auth.ownerPrincipalId; } });

    const [L1, L2] = [crypto.randomUUID(), crypto.randomUUID()];
    await ledgers.registerLedger({ ledgerId: L2, label: 'two', operator: 'it' });
    for (const name of ['elsewhere', 'closed']) await ledgers.assignLedger({ agentId: agents[name].agentId, ledgerId: L2, ...why });
    await ledgers.closeAssignment({ agentId: agents.closed.agentId, ...why });
    await ledgers.registerLedger({ ledgerId: L1, label: 'one', makeDefault: true, operator: 'it' });

    const id = (name) => agents[name].agentId;
    const table = async (t) => JSON.stringify((await admin.query(`SELECT * FROM ${t} ORDER BY 1, 2`))[0]);
    const governed = async () => Promise.all(['nodes', 'owners', 'agent_registrations', 'principal_registrations', 'registration_keys'].map(table));
    const [before, history] = [await governed(), (await admin.query('SELECT * FROM agent_ledger_assignments ORDER BY agent_id, version'))[0]];

    // Two runs at once: together they assign each eligible agent exactly once.
    const runs = await Promise.all([ledgers.assignUnassigned(why), ledgers.assignUnassigned(why)]);
    assert.deepEqual(runs.flatMap((r) => r.assigned).map((a) => [a.agentId, a.ledgerId, a.version]).sort(), [[id('ok1'), L1, 1], [id('ok2'), L1, 1]].sort());

    const expected = {
      excluded: { closed: 'assignment_closed', inactive: 'node_inactive', retired: 'node_retired', revoked: 'node_revoked', suspended: 'principal_suspended', gone: 'principal_retired', expiredKey: 'no_valid_execution_key', revokedKey: 'no_valid_execution_key', noKey: 'no_valid_execution_key' },
      unresolved: { altered: 'registration_record_altered', foreignNode: 'principal_identity_mismatch', otherPrincipalInRecord: 'principal_identity_mismatch' },
    };
    const sorted = (list) => list.map((x) => [x.agentId, x.reason]).sort();
    const run = await ledgers.assignUnassigned(why); // and again: nothing left to do
    assert.deepEqual([run.assigned, run.alreadyAssigned, run.nodesWithoutAgent, run.registeredAgents], [[], 3, 1, 15]);
    for (const r of [...runs, run]) {
      for (const k of ['excluded', 'unresolved']) assert.deepEqual(sorted(r[k]), Object.entries(expected[k]).map(([n, reason]) => [id(n), reason]).sort(), k);
      assert.equal(r.assigned.length + r.alreadyAssigned + r.excluded.length + r.unresolved.length, r.registeredAgents);
    }

    // One at a time, the same rule.
    for (const [name, reason] of Object.entries({ ...expected.excluded, ...expected.unresolved })) {
      if (name === 'closed') continue;
      await assert.rejects(ledgers.assignLedger({ agentId: id(name), ledgerId: L1, ...why }), { code: 'AGENT_NOT_ELIGIBLE', reason }, name);
    }
    // Nor can a revoked agent be moved: its closed assignment stays closed.
    await nodes.transitionNode(A.auth, agents.closed.nodeId, { state: 'Revoked', reasonCode: 'synthetic_test' });
    await assert.rejects(ledgers.assignLedger({ agentId: id('closed'), ledgerId: L1, handoverDigest: 'a'.repeat(64), ...why }), { code: 'AGENT_NOT_ELIGIBLE', reason: 'node_revoked' });

    const [after, rows] = [await governed(), (await admin.query('SELECT * FROM agent_ledger_assignments ORDER BY agent_id, version'))[0]];
    assert.deepEqual(after.slice(1), before.slice(1), 'no principal, registration or key was changed');
    assert.deepEqual(rows.filter((r) => ![id('ok1'), id('ok2')].includes(r.agent_id)), history, 'existing assignments are unchanged');
    assert.equal(rows.length, history.length + 2);

    // The command: counts, and exit code 2 because something needs attention.
    const cli = await new Promise((r) => execFile(process.execPath, [path.join(__dirname, '..', 'scripts', 'ledger.js'), '--assign-unassigned', '--reason-code', 'synthetic_test', '--operator', 'it'],
      { env: { ...process.env, DB_NAME: DB } }, (e, stdout, stderr) => r({ code: e ? e.code : 0, stdout, stderr })));
    assert.equal(cli.code, 2, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout).counts, { assigned: 0, alreadyAssigned: 3, excluded: 9, unresolved: 3 });
  } finally {
    db.setPool(null);
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
    await admin.end();
  }
});
