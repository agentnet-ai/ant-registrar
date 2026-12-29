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

test('owner audit read returns full structured fields newest-first by sequence', async () => {
  const id = await issue();
  await move(id, 'Inactive', 'maintenance', 'planned window');
  const res = await h.call('GET', `/nodes/${id}/audit`, { token: h.keyA.credential });
  assert.equal(res.status, 200);
  assert.equal(res.body.visibility, 'owner');
  const [latest, first] = res.body.events;
  assert.ok(latest.seq > first.seq);
  assert.deepEqual(
    { e: latest.eventType, p: latest.priorState, n: latest.newState, r: latest.reasonCode, t: latest.reason, a: latest.actor },
    { e: 'STATE_CHANGE', p: 'Active', n: 'Inactive', r: 'maintenance', t: 'planned window', a: { type: 'registrar_key', ref: h.keyA.keyId } },
  );
  assert.equal(first.eventType, 'ISSUED');
  assert.ok(first.payload && first.payload.ownerSlug === 'ant-worker', 'legacy payload field kept');
});

test('public audit read keeps lifecycle facts and omits actor key id, free-text reason and payload', async () => {
  const id = await issue();
  await move(id, 'Revoked', 'key_compromise', 'contact jane@example.com re: incident 4411');
  for (const token of [undefined, h.keyB.credential]) {   // anonymous, and another owner's valid key
    const res = await h.call('GET', `/nodes/${id}/audit`, { token });
    assert.equal(res.status, 200);
    assert.equal(res.body.visibility, 'public');
    const text = JSON.stringify(res.body);
    for (const secret of [h.keyA.keyId, h.keyB.keyId, 'jane@example.com', 'incident 4411']) {
      assert.ok(!text.includes(secret), `public view must not include ${secret}`);
    }
    const [revoked, issued] = res.body.events;
    assert.deepEqual(revoked, { seq: revoked.seq, eventType: 'REVOKED', timestamp: revoked.timestamp, priorState: 'Active', newState: 'Revoked', reasonCode: 'key_compromise' });
    assert.equal(issued.newState, 'Active');
  }
});

test('an invalid credential on the audit read is 401, not a silent downgrade', async () => {
  const id = await issue();
  const res = await h.call('GET', `/nodes/${id}/audit`, { token: 'antrk_bogus' });
  assert.equal(res.status, 401);
});

test('audit read of an unknown node is 404', async () => {
  const res = await h.call('GET', '/nodes/00000000-0000-4000-8000-000000000000/audit');
  assert.equal(res.status, 404);
});

test('public view derives lifecycle state for legacy (pre-004) events from their payload only', () => {
  const legacy = { seq: 3, eventType: 'STATE_CHANGE', timestamp: 't', priorState: null, newState: null, reasonCode: null, reason: null, actor: null, payload: { newState: 'Retired', reason: 'free text' } };
  assert.deepEqual(audit.publicAuditView(legacy), { seq: 3, eventType: 'STATE_CHANGE', timestamp: 't', priorState: null, newState: 'Retired', reasonCode: null });
});

test('the public node record carries the reason code, never the free-text reason', async () => {
  const id = await issue();
  await move(id, 'Inactive', 'maintenance', 'private note');
  const res = await h.call('GET', `/nodes/${id}`);
  assert.equal(res.body.stateReason, 'maintenance');
  assert.ok(!JSON.stringify(res.body).includes('private note'));
});

test('an unattributed event is refused', async () => {
  const conn = { execute: async () => { throw new Error('must not be reached'); } };
  await assert.rejects(audit.appendEvent(conn, { nodeId: 'n', eventType: 'ISSUED', ownerId: 1 }), { code: 'AUDIT_ACTOR_REQUIRED' });
});

test('the audit service exposes no way to change or remove events', () => {
  assert.deepEqual(Object.keys(audit).filter((k) => typeof audit[k] === 'function').sort(), ['appendEvent', 'getNodeAuditLog', 'publicAuditView']);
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
