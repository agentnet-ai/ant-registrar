// Audit integrity: one attributed, append-only event per accepted mutation,
// written atomically with the change it records.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startRegistrar } = require('./helpers/http');
const audit = require('../src/services/auditService');

let h;
test.beforeEach(async () => { h = await startRegistrar(); });
test.afterEach(async () => { await h.close(); });

const issue = async () => (await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential })).body.nodeId;
const move = (id, state, reason_code = 'owner_request', reason) =>
  h.call('POST', `/nodes/${id}/state`, { body: { state, reason_code, reason }, token: h.keyA.credential });

test('issuance and each transition write exactly one fully attributed event', async () => {
  const id = await issue();
  await move(id, 'Inactive', 'maintenance', 'planned window');
  await move(id, 'Revoked', 'key_compromise');

  const rows = h.fake.state.audit_log.filter((a) => a.node_id === id);
  assert.deepEqual(rows.map((r) => r.event_type), ['ISSUED', 'STATE_CHANGE', 'REVOKED']);
  assert.deepEqual(rows.map((r) => [r.prior_state, r.new_state]), [[null, 'Active'], ['Active', 'Inactive'], ['Inactive', 'Revoked']]);
  for (const r of rows) {
    assert.equal(Number(r.owner_id), 1);
    assert.equal(r.actor_type, 'registrar_key');
    assert.equal(r.actor_ref, h.keyA.keyId, 'authority reference is the non-secret key id');
  }
  assert.equal(rows[1].reason_code, 'maintenance');
  assert.equal(rows[1].reason, 'planned window');
  assert.equal(rows[2].reason_code, 'key_compromise');
});

test('rejected requests write no audit events', async () => {
  const id = await issue();
  const before = h.fake.state.audit_log.length;
  await move(id, 'Active');                                  // same state
  await move(id, 'Bogus');                                   // invalid
  await move(id, 'Inactive', null);                          // missing reason code
  await h.call('POST', `/nodes/${id}/state`, { body: { state: 'Revoked', reason_code: 'x_y' }, token: h.keyB.credential });
  await h.call('POST', '/nodes', { body: { owner_id: 2 }, token: h.keyA.credential });
  assert.equal(h.fake.state.audit_log.length, before);
});

test('if the audit write fails, issuance is rolled back', async () => {
  h.fake.failOn(/^INSERT INTO audit_log/);
  const res = await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential });
  assert.equal(res.status, 500);
  assert.equal(res.body.code, 'INTERNAL_ERROR');
  assert.ok(!JSON.stringify(res.body).includes('injected'), 'internal error detail is not leaked');
  assert.equal(h.fake.state.nodes.length, 0);
  assert.equal(h.fake.state.audit_log.length, 0);
});

test('if the audit write fails, a revocation is rolled back', async () => {
  const id = await issue();
  h.fake.failOn(/^INSERT INTO audit_log/);
  const res = await move(id, 'Revoked', 'key_compromise');
  assert.equal(res.status, 500);
  assert.equal(h.fake.state.nodes.find((n) => n.id === id).state, 'Active');
  assert.equal(h.fake.state.audit_log.filter((a) => a.node_id === id).length, 1);
});

test('audit read returns structured fields newest-first by sequence', async () => {
  const id = await issue();
  await move(id, 'Inactive', 'maintenance');
  const res = await h.call('GET', `/nodes/${id}/audit`);
  assert.equal(res.status, 200);
  const [latest, first] = res.body.events;
  assert.ok(latest.seq > first.seq);
  assert.deepEqual(
    { e: latest.eventType, p: latest.priorState, n: latest.newState, r: latest.reasonCode, a: latest.actor },
    { e: 'STATE_CHANGE', p: 'Active', n: 'Inactive', r: 'maintenance', a: { type: 'registrar_key', ref: h.keyA.keyId } },
  );
  assert.equal(first.eventType, 'ISSUED');
  assert.ok(first.payload && first.payload.ownerSlug === 'ant-worker', 'legacy payload field kept');
});

test('an unattributed event is refused', async () => {
  const conn = { execute: async () => { throw new Error('must not be reached'); } };
  await assert.rejects(audit.appendEvent(conn, { nodeId: 'n', eventType: 'ISSUED', ownerId: 1 }), { code: 'AUDIT_ACTOR_REQUIRED' });
});

test('the audit service exposes no way to change or remove events', () => {
  assert.deepEqual(Object.keys(audit).filter((k) => typeof audit[k] === 'function').sort(), ['appendEvent', 'getNodeAuditLog']);
});

test('no application code issues UPDATE/DELETE on audit_log or DELETE on nodes', () => {
  const files = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p);
  });
  walk(path.join(__dirname, '..', 'src'));
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /UPDATE\s+audit_log|DELETE\s+FROM\s+audit_log|DELETE\s+FROM\s+nodes|TRUNCATE/i, f);
  }
});
