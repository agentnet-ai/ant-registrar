// Principal and agent registration (ANR-005, docs/REGISTRATION_CONTRACT.md).
//
// The same scenarios run against the in-memory fake (always) and against a
// real MySQL scratch database (opt-in, as in mysql-integration.test.js):
//   REGISTRAR_IT_DB=ant_registrar_it_test npm test
// This file uses <name>_reg_test so both live suites can run at once.
'use strict';

require('dotenv').config({ quiet: true });
process.env.LIFECYCLE_PUSH_ENABLED = 'false';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const db = require('../src/db');
const principals = require('../src/services/principalService');
const app = require('../src/app');
const sig = require('../src/services/lifecycleSignature');
const { allowedEnvironments } = require('../src/services/registrationService');
const mvrs = require('../src/mvrs');
const { signRecord } = require('../src/mvrs/scopeAuthority');
const { createAcme, newKey } = require('../src/mvrs/syntheticAcme');
const { readFeed } = require('../src/services/lifecycleFeed');
const { createFakeDb } = require('./helpers/fakeDb');

const SUB = 'resolver-test';
process.env.TEST_BINDING_SECRET = crypto.randomBytes(32).toString('hex');
const SECRET = process.env.TEST_BINDING_SECRET;

const IT = process.env.REGISTRAR_IT_DB;
const IT_DB = IT && IT.replace(/_test$/, '_reg_test');
const skipLive = !IT ? 'set REGISTRAR_IT_DB=<name>_test to run against local MySQL'
  : !/_test$/.test(IT) || !['localhost', '127.0.0.1', '::1'].includes(process.env.DB_HOST) ? 'REGISTRAR_IT_DB must end in _test and DB_HOST must be loopback' : false;

async function fakeBackend() {
  const fake = createFakeDb();
  fake.addOwner(1, 'acme');
  fake.addOwner(2, 'rival');
  fake.addSubscription({ name: SUB, endpoint_url: 'http://127.0.0.1:1/', secret_ref: 'TEST_BINDING_SECRET' });
  return {
    pool: fake.pool, principals: fake.state.owners.map((o) => o.owner_principal_id), keys: [fake.addKey(1).credential, fake.addKey(2).credential],
    count: async (t) => fake.state[t].length, failAudit: () => fake.failOn(/^INSERT INTO audit_log/), close: async () => {},
  };
}

async function mysqlBackend() {
  const mysql = require('mysql2/promise');
  const base = { host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD };
  const admin = await mysql.createConnection({ ...base, multipleStatements: true });
  await admin.query(`DROP DATABASE IF EXISTS \`${IT_DB}\`; CREATE DATABASE \`${IT_DB}\`; USE \`${IT_DB}\``);
  const { runMigrations } = require('../scripts/migrate');
  await runMigrations(admin);
  await runMigrations(admin); // re-runnable
  await admin.query("INSERT INTO owners (owner_slug) VALUES ('acme'), ('rival')");
  await admin.query('INSERT INTO lifecycle_subscriptions (name, endpoint_url, secret_ref) VALUES (?, ?, ?)', [SUB, 'http://127.0.0.1:1/', 'TEST_BINDING_SECRET']);
  const pool = mysql.createPool({ ...base, database: IT_DB, connectionLimit: 6 });
  const { issueKey } = require('../src/services/registrarKeyService');
  const [owners] = await admin.query("SELECT owner_slug, owner_principal_id FROM owners WHERE owner_slug IN ('acme', 'rival') ORDER BY owner_slug");
  const keys = [];
  for (const o of owners) keys.push((await issueKey((s, p) => pool.query(s, p), { ownerSlug: o.owner_slug, label: 'it' })).credential);
  return {
    pool, admin, principals: owners.map((o) => o.owner_principal_id), keys,
    count: async (t) => Number((await admin.query(`SELECT COUNT(*) n FROM ${t}`))[0][0].n),
    close: async () => { await pool.end(); await admin.query(`DROP DATABASE IF EXISTS \`${IT_DB}\``); await admin.end(); },
  };
}

function scenarios(name, start, skip) {
  test(name, { skip }, async (t) => {
    const b = await start();
    db.setPool(b.pool);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const url = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, body, key, headers = {}) => {
      const res = await fetch(url + path, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
      const text = await res.text();
      return { status: res.status, text, headers: res.headers, body: JSON.parse(text) };
    };
    const [KEY, RIVAL] = b.keys;
    const acme = createAcme({ principalId: b.principals[0] });
    const principal = (body, key = KEY) => call('POST', '/v1/registrations/principal', body, key);
    const agents = (body, key = KEY) => call('POST', '/v1/registrations/agents', body, key);
    const FEED = `SELECT e.feed_seq, e.node_id, e.owner_id, o.owner_principal_id,
      e.event_type, e.prior_state, e.lifecycle_state, e.lifecycle_version, e.reason_code, e.ledger_id, e.changed_at
      FROM lifecycle_events e LEFT JOIN owners o ON o.owner_id = e.owner_id
      WHERE e.feed_seq > ? AND e.feed_seq <= ? ORDER BY e.feed_seq ASC LIMIT ?`;
    let feedStart = 0;
    const refused = async (promise, status, code) => { const r = await promise; assert.deepEqual([r.status, r.body.code], [status, code], r.text); };

    try {
      await t.test('refusals before registration', async () => {
        await refused(principal(acme.principalRequest(), null), 401, 'REGISTRAR_AUTH_REQUIRED');
        await refused(principal(acme.principalRequest(), RIVAL), 403, 'OWNER_SCOPE_MISMATCH');
        await refused(principal({ ...acme.principalRequest(), signatures: [] }), 403, 'KEY_PROOF_INVALID');
        const tampered = acme.principalRequest();
        tampered.registration.legalName = 'Someone Else LLC';
        await refused(principal(tampered), 403, 'KEY_PROOF_INVALID');
        await refused(principal(acme.principalRequest({ environment: 'production' })), 403, 'ENVIRONMENT_NOT_ALLOWED');
        await refused(principal(acme.principalRequest({ requestedAt: '2026-01-01T00:00:00Z' })), 400, 'REGISTRATION_EXPIRED');
        await refused(principal(acme.principalRequest({ status: 'active' })), 400, 'REGISTRATION_INVALID');
        await refused(principal(acme.principalRequest({ registrationNumber: { issuer: 'de-sos', ref: '123' } })), 400, 'SYNTHETIC_MARKING_REQUIRED');
        await refused(principal(acme.principalRequest({ approvalKeys: [{ keyId: acme.keys.rep.keyId, representativeId: crypto.randomUUID(), publicKeyJwk: acme.keys.rep.jwk }] })), 403, 'REPRESENTATIVE_NOT_AUTHORIZED');
        await refused(principal({}), 400, 'REGISTRATION_INVALID');
        await refused(agents(acme.agentRequest()), 409, 'PRINCIPAL_NOT_REGISTERED');
        assert.equal(await b.count('principal_registrations'), 0);
        assert.equal(await b.count('nodes'), 0);
      });

      await t.test('principal: registered once, as the authenticated owner principal; a repeat is idempotent', async () => {
        const request = acme.principalRequest();
        const r = await principal(request);
        assert.equal(r.status, 201, r.text);
        assert.equal(r.body.record.principalId, b.principals[0]);
        assert.deepEqual(mvrs.validateRecord(r.body.record).errors, []);
        const again = await principal(request);
        assert.deepEqual([again.status, again.body.alreadyRegistered], [200, true]);
        assert.deepEqual(again.body.record, r.body.record);
        await refused(principal(acme.principalRequest()), 409, 'PRINCIPAL_ALREADY_REGISTERED');
        assert.equal((await call('GET', '/v1/registrations/principal', null, KEY)).body.record.legalName, 'Acme Purchasing LLC');
        await refused(call('GET', '/v1/registrations/principal', null, RIVAL), 409, 'PRINCIPAL_NOT_REGISTERED');
        feedStart = await b.count('lifecycle_events');
        const [mine] = await b.pool.query(FEED, [0, 99, 99]).then(([rows]) => [rows.filter((e) => e.node_id === b.principals[0])]);
        assert.deepEqual(mine.map((e) => [e.event_type, e.lifecycle_state, Number(e.lifecycle_version)]), [['PRINCIPAL_STATE', 'Active', 1]], 'resolvers are told the principal is active');
      });

      await t.test('agent refusals issue no Node', async () => {
        const good = acme.agentRequest();
        const stranger = newKey('stranger-key-1');
        await refused(agents(acme.agentRequest({}, { approver: stranger })), 403, 'REPRESENTATIVE_APPROVAL_INVALID');
        await refused(agents(acme.agentRequest({}, { approver: acme.keys.agent })), 403, 'REPRESENTATIVE_APPROVAL_INVALID');
        await refused(agents(acme.agentRequest({ registeredBy: crypto.randomUUID() })), 403, 'REPRESENTATIVE_APPROVAL_INVALID');
        await refused(agents({ ...good, keyProofs: [signRecord(good.registration, stranger)] }), 403, 'KEY_PROOF_INVALID');
        await refused(agents({ ...good, keyProofs: [] }), 403, 'KEY_PROOF_INVALID');
        await refused(agents(acme.agentRequest({}, { agentKey: acme.keys.rep })), 409, 'KEY_ALREADY_REGISTERED');
        await refused(agents(acme.agentRequest({ nodeId: crypto.randomUUID() })), 400, 'REGISTRATION_INVALID');
        await refused(agents(good, RIVAL), 403, 'OWNER_SCOPE_MISMATCH');
        if (b.failAudit) { b.failAudit(); assert.equal((await agents(good)).status, 500); }
        assert.equal(await b.count('nodes'), 0);
        assert.equal(await b.count('agent_registrations'), 0);
        assert.equal(await b.count('lifecycle_events'), feedStart);
      });

      let agent;
      await t.test('agent: one Node, Registrar-issued ids, feed event; concurrent repeats issue nothing more', async () => {
        const request = acme.agentRequest();
        const all = await Promise.all([agents(request), agents(request), agents(request)]);
        const created = all.filter((r) => r.status === 201);
        assert.equal(created.length, 1);
        for (const r of all) assert.ok([200, 201].includes(r.status) || r.body.code === 'REGISTRATION_CONFLICT', r.text);
        agent = created[0].body.record;
        assert.deepEqual(mvrs.validateRecord(agent).errors, []);
        const again = await agents(request);
        assert.deepEqual([again.status, again.body.record.agentId, again.body.record.nodeId], [200, agent.agentId, agent.nodeId]);
        assert.equal(await b.count('nodes'), 1);
        assert.equal(await b.count('lifecycle_events'), feedStart + 1);
        const node = await call('GET', `/v1/nodes/${agent.nodeId}`);
        assert.deepEqual([node.body.ownerPrincipalId, node.body.lifecycleState], [b.principals[0], 'Active']);
        const audit = await call('GET', `/nodes/${agent.nodeId}/audit`, null, KEY);
        assert.deepEqual(audit.body.events.map((e) => e.eventType), ['AGENT_REGISTERED', 'ISSUED']);
        await refused(call('GET', `/v1/registrations/agents/${agent.agentId}`, null, RIVAL), 404, 'AGENT_NOT_FOUND');
        await refused(call('GET', `/v1/registrations/agents/${agent.agentId}`), 401, 'REGISTRAR_AUTH_REQUIRED');
      });

      const binding = (id, { secret = SECRET, purpose = 'agent-binding', name = SUB, signedId = id } = {}) => call('GET', `/v1/registrations/agents/${id}/binding`, null, null, {
        [sig.SUBSCRIPTION_HEADER]: name, [sig.SIGNATURE_HEADER]: sig.sign(secret, purpose, `${name}:${signedId}`),
      });

      await t.test('binding: subscribed resolvers only, signed answer, no personal or commercial data', async () => {
        const r = await binding(agent.agentId);
        assert.equal(r.status, 200, r.text);
        assert.equal(sig.verify(SECRET, 'agent-binding-response', `${SUB}:${r.text}`, r.headers.get(sig.SIGNATURE_HEADER)).ok, true);
        assert.deepEqual([r.body.principalId, r.body.nodeId, r.body.nodeState, r.body.approvalKeys.length], [b.principals[0], agent.nodeId, 'Active', 1]);
        assert.deepEqual(r.body.executionKeys.map((k) => [k.keyId, k.x]), [[acme.keys.agent.keyId, acme.keys.agent.jwk.x]], 'public half only');
        assert.doesNotMatch(r.text, /"d"/);
        assert.doesNotMatch(r.text, /Acme|Pat Synthetic|Director|kyb|customer-ref|legalName/i);
        await refused(call('GET', `/v1/registrations/agents/${agent.agentId}/binding`), 401, 'BINDING_AUTH_FAILED');
        await refused(call('GET', `/v1/registrations/agents/${agent.agentId}/binding`, null, KEY), 401, 'BINDING_AUTH_FAILED');
        await refused(binding(agent.agentId, { secret: 'x'.repeat(40) }), 401, 'BINDING_AUTH_FAILED');
        await refused(binding(agent.agentId, { purpose: sig.PURPOSE_FEED }), 401, 'BINDING_AUTH_FAILED');
        await refused(binding(agent.agentId, { signedId: crypto.randomUUID() }), 401, 'BINDING_AUTH_FAILED');
        await refused(binding(agent.agentId, { name: 'unknown' }), 401, 'BINDING_AUTH_FAILED');
        await refused(binding(crypto.randomUUID()), 404, 'AGENT_NOT_FOUND');
      });

      const suspend = (key, body = { reason_code: 'security_hold' }) => call('POST', '/v1/registrations/principal/suspension', body, key);
      const history = async (key = KEY) => (await call('GET', '/v1/registrations/principal/governance', null, key)).body;

      await t.test('suspension: only of oneself, published on the feed, no Node changed; reinstated by an operator only', async () => {
        const reinstate = () => principals.setPrincipalStatus({ ownerId: owner, status: 'active', actor: { method: 'operator_cli', keyId: 'op-1' }, reasonCode: 'review_complete' });
        const [[{ owner_id: owner }]] = await b.pool.query('SELECT owner_id, owner_principal_id, owner_slug, display_name, status FROM owners WHERE owner_principal_id = ?', [b.principals[0]]);
        await refused(suspend(null), 401, 'REGISTRAR_AUTH_REQUIRED');
        await refused(suspend(KEY, {}), 400, 'REASON_CODE_REQUIRED');
        // A caller naming someone else suspends only itself.
        const rival = await suspend(RIVAL, { reason_code: 'security_hold', principalId: b.principals[0], owner_slug: 'acme' });
        assert.equal(rival.body.principalId, b.principals[1]);
        assert.equal((await history()).status, 'active');

        const nodes = await b.count('nodes');
        const r = await suspend(KEY);
        assert.deepEqual([r.status, r.body.status, r.body.version], [200, 'suspended', 2], r.text);
        await refused(suspend(KEY), 409, 'INVALID_TRANSITION');
        assert.equal((await binding(agent.agentId)).body.ownerStatus, 'suspended');
        assert.equal((await binding(agent.agentId)).body.nodeState, 'Active', 'no Node is revoked');
        assert.notEqual((await agents(acme.agentRequest({}, { agentKey: newKey('while-suspended') }))).status, 201);
        assert.equal(await b.count('nodes'), 1);
        const [events] = await b.pool.query(FEED, [0, 999, 999]);
        assert.deepEqual(events.filter((e) => e.node_id === b.principals[0]).map((e) => [e.lifecycle_state, Number(e.lifecycle_version)]), [['Active', 1], ['Inactive', 2]]);

        assert.equal((await reinstate()).version, 3);
        const g = await history();
        assert.deepEqual(g.events.filter((e) => e.eventType === 'PRINCIPAL_STATE').map((e) => e.newState), ['Active', 'Inactive', 'Active'], 'history is kept');
        assert.equal((await history(RIVAL)).events.some((e) => e.eventType === 'APPROVAL_KEY_REVOKED' || e.newState === 'Retired'), false);
        await assert.rejects(principals.setPrincipalStatus({ ownerId: owner, status: 'active', actor: {}, reasonCode: 'again_x' }), { code: 'INVALID_TRANSITION' });
      });

      if (b.admin) await t.test('execution ledger: assigned by the Registrar only, on the feed, moved only through a closed assignment', async () => {
        const ledgers = require('../src/services/ledgerService');
        const actor = { method: 'operator_cli', keyId: 'it' };
        const why = { actor, reasonCode: 'synthetic_test' };
        const [L1, L2, digest] = [crypto.randomUUID(), crypto.randomUUID(), 'a'.repeat(64)];
        const mine = async (id) => (await call('GET', `/v1/registrations/agents/${id}`, null, KEY)).body.executionLedger;
        const events = async (id) => (await readFeed({ after: 0, limit: 500 })).events.filter((e) => e.nodeId === id).map((e) => [e.eventType, e.version, e.state, e.ledgerId]);
        assert.equal(await mine(agent.agentId), null, 'no ledger was configured');
        await assert.rejects(ledgers.assignUnassigned(why), { code: 'LEDGER_NOT_ACTIVE' });
        await ledgers.registerLedger({ ledgerId: L1, label: 'one', makeDefault: true, operator: 'it' });
        await ledgers.registerLedger({ ledgerId: L2, label: 'two', operator: 'it' });
        await assert.rejects(ledgers.registerLedger({ ledgerId: L2, label: 'two', operator: 'it' }), { code: 'LEDGER_ALREADY_REGISTERED' });

        // A new agent gets the default with its registration; it cannot ask for one.
        const second = acme.agentRequest({}, { agentKey: newKey('ledger-agent') });
        await refused(agents({ ...second, registration: { ...second.registration, ledgerId: L2 } }), 400, 'REGISTRATION_INVALID');
        const made = await agents(second);
        assert.equal(made.status, 201, made.text);
        const id = made.body.record.agentId;
        assert.deepEqual([made.body.executionLedger, await mine(id), (await agents(second)).body.executionLedger], Array(3).fill({ ledgerId: L1, version: 1 }));
        assert.deepEqual((await ledgers.assignUnassigned(why)).assigned.map((a) => a.agentId), [agent.agentId]);

        await assert.rejects(ledgers.assignLedger({ agentId: id, ledgerId: L2, handoverDigest: digest, ...why }), { code: 'LEDGER_ASSIGNMENT_CONFLICT' });
        await assert.rejects(ledgers.retireLedger(L1), { code: 'LEDGER_IN_USE' });
        const closing = await Promise.allSettled([1, 2, 3].map(() => ledgers.closeAssignment({ agentId: id, ...why })));
        assert.equal(closing.filter((r) => r.status === 'fulfilled').length, 1, 'one of three concurrent closes');
        assert.deepEqual(await mine(id), { ledgerId: null, version: 2 });
        await assert.rejects(ledgers.assignLedger({ agentId: id, ledgerId: L2, ...why }), { code: 'LEDGER_HANDOVER_REQUIRED' });
        await ledgers.assignLedger({ agentId: id, ledgerId: L2, handoverDigest: digest, ...why });
        assert.deepEqual(await events(id), [['AGENT_LEDGER', 1, 'Active', L1], ['AGENT_LEDGER', 2, 'Inactive', null], ['AGENT_LEDGER', 3, 'Active', L2]]);
        const [[audit]] = await b.admin.query("SELECT COUNT(*) n FROM audit_log WHERE event_type = 'AGENT_LEDGER' AND node_id = ? AND actor_type IS NOT NULL", [made.body.record.nodeId]);
        assert.equal(Number(audit.n), 3);

        // The database refuses what the service would never write.
        const raw = (version, ledger, d) => b.admin.query("INSERT INTO agent_ledger_assignments (agent_id, version, ledger_id, handover_digest, reason_code, actor_type, actor_ref) VALUES (?, ?, ?, ?, 'x', 'x', 'x')", [id, version, ledger, d]);
        for (const args of [[4, L1, digest], [5, null, null], [3, null, null]]) await assert.rejects(raw(...args), String(args));
        for (const sql of ['UPDATE agent_ledger_assignments SET ledger_id = NULL', 'DELETE FROM agent_ledger_assignments', 'DELETE FROM execution_ledgers']) await assert.rejects(b.admin.query(sql), { sqlState: '45000' }, sql);
        await ledgers.closeAssignment({ agentId: id, ...why });
        await ledgers.retireLedger(L2);
        await assert.rejects(ledgers.assignLedger({ agentId: id, ledgerId: L2, handoverDigest: digest, ...why }), { code: 'LEDGER_NOT_ACTIVE' });
        await assert.rejects(raw(5, L2, digest), /not active/);
        await assert.rejects(b.admin.query("UPDATE execution_ledgers SET status = 'active' WHERE ledger_id = ?", [L2]), /cannot be reactivated/);
      });

      await t.test('approval key: revocation needs the owner key and an approval signature, is terminal and recorded', async () => {
        const id = acme.keys.rep.keyId;
        const revoke = (body, { key = KEY, keyId = id } = {}) => call('POST', `/v1/registrations/principal/keys/${keyId}/revoke`, body, key);
        await refused(revoke(acme.keyRevocation(id), { key: null }), 401, 'REGISTRAR_AUTH_REQUIRED');
        await refused(revoke(acme.keyRevocation(id), { key: RIVAL }), 403, 'OWNER_SCOPE_MISMATCH');
        await refused(revoke(acme.keyRevocation(id, { principalId: b.principals[1] }), { key: RIVAL }), 404, 'APPROVAL_KEY_NOT_FOUND');
        for (const signer of [acme.keys.agent, newKey('stranger-key-2'), { ...newKey('x-key-00002'), keyId: id }]) await refused(revoke(acme.keyRevocation(id, { signer })), 403, 'REPRESENTATIVE_APPROVAL_INVALID');
        const altered = acme.keyRevocation(id);
        altered.revocation.reasonCode = 'altered_reason';
        await refused(revoke(altered), 403, 'REPRESENTATIVE_APPROVAL_INVALID');
        await refused(revoke(acme.keyRevocation(id, { requestedAt: '2026-01-01T00:00:00Z' })), 400, 'REGISTRATION_EXPIRED');
        await refused(revoke(acme.keyRevocation('another-key-1')), 400, 'REGISTRATION_INVALID');
        await refused(revoke(acme.keyRevocation(acme.keys.agent.keyId), { keyId: acme.keys.agent.keyId }), 404, 'APPROVAL_KEY_NOT_FOUND');
        assert.equal((await history()).approvalKeys[0].status, 'active');

        const r = await revoke(acme.keyRevocation(id));
        assert.deepEqual([r.status, r.body.status, r.body.activeKeysRemaining], [200, 'revoked', 0], r.text);
        assert.equal((await revoke(acme.keyRevocation(id))).body.alreadyRevoked, true);
        const g = await history();
        assert.ok(g.approvalKeys[0].status === 'revoked' && g.approvalKeys[0].revokedAt);
        const recorded = g.events.filter((e) => e.eventType === 'APPROVAL_KEY_REVOKED');
        assert.equal(recorded.length, 1);
        assert.match(JSON.stringify(recorded[0]), /key_compromise/);
        assert.deepEqual((await binding(agent.agentId)).body.approvalKeys, [], 'no longer offered to resolvers');
        await refused(agents(acme.agentRequest({}, { agentKey: newKey('after-revocation') })), 403, 'REPRESENTATIVE_APPROVAL_INVALID');
      });

      if (b.admin) {
        await t.test('database guards: registrations are immutable, key bindings fixed, revoked keys terminal', async () => {
          for (const [sql, re] of [
            ['UPDATE principal_registrations SET record_digest = REPEAT("0", 64)', /immutable/],
            ['DELETE FROM agent_registrations', /immutable/],
            ['UPDATE agent_registrations SET node_id = UUID()', /immutable/],
            ["UPDATE registration_keys SET holder_type = 'representative' WHERE holder_type = 'agent'", /immutable/],
            ['DELETE FROM registration_keys', /never deleted/],
          ]) await assert.rejects(b.admin.query(sql), re, sql);
          await b.admin.query("UPDATE registration_keys SET status = 'revoked' WHERE holder_type = 'representative'");
          await assert.rejects(b.admin.query("UPDATE registration_keys SET status = 'active'"), /cannot be reactivated/);
          assert.deepEqual((await binding(agent.agentId)).body.approvalKeys, [], 'a revoked approval key is no longer offered');
          await refused(agents(acme.agentRequest({}, { agentKey: newKey('second-agent-1') })), 403, 'REPRESENTATIVE_APPROVAL_INVALID');
        });
      }

      await t.test('revoking the Node revokes the agent; a repeated request does not bring it back', async () => {
        const before = await b.count('nodes');
        assert.equal((await call('POST', `/nodes/${agent.nodeId}/state`, { state: 'Revoked', reason_code: 'agent_retired' }, KEY)).status, 200);
        const view = await call('GET', `/v1/registrations/agents/${agent.agentId}`, null, KEY);
        assert.deepEqual([view.body.record.status, view.body.nodeState], ['revoked', 'Revoked']);
        assert.equal((await binding(agent.agentId)).body.nodeState, 'Revoked');
        assert.equal(await b.count('nodes'), before);
      });
    } finally {
      await new Promise((r) => server.close(r));
      db.setPool(null);
      await b.close();
    }
  });
}

scenarios('registrations (in-memory)', fakeBackend, false);
scenarios('registrations (live MySQL)', mysqlBackend, skipLive);

test('only synthetic data is accepted by default, and nothing in production', () => {
  assert.deepEqual(allowedEnvironments({}), ['synthetic']);
  assert.deepEqual(allowedEnvironments({ NODE_ENV: 'production' }), []);
  assert.deepEqual(allowedEnvironments({ MVRS_ALLOWED_ENVIRONMENTS: 'sandbox, synthetic' }), ['sandbox', 'synthetic']);
});
