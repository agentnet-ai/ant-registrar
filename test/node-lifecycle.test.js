// Governed lifecycle over HTTP, including ownership isolation and revocation.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startRegistrar } = require('./helpers/http');

let h;
test.beforeEach(async () => { h = await startRegistrar(); });
test.afterEach(async () => { await h.close(); });

const issue = async (key = h.keyA) => (await h.call('POST', '/nodes', { body: {}, token: key.credential })).body.nodeId;
const move = (id, state, { key = h.keyA, reason_code = 'owner_request', reason, extra = {} } = {}) =>
  h.call('POST', `/nodes/${id}/state`, { body: { state, reason_code, reason, ...extra }, token: key.credential });
const nodeState = (id) => h.fake.state.nodes.find((n) => n.id === id).state;

test('full governed path Active -> Inactive -> Active -> Retired -> Revoked', async () => {
  const id = await issue();
  for (const [to, from] of [['Inactive', 'Active'], ['Active', 'Inactive'], ['Retired', 'Active'], ['Revoked', 'Retired']]) {
    const res = await move(id, to);
    assert.equal(res.status, 200, to);
    assert.deepEqual(
      { priorState: res.body.priorState, state: res.body.state, reasonCode: res.body.reasonCode },
      { priorState: from, state: to, reasonCode: 'owner_request' },
    );
    assert.equal(nodeState(id), to);
  }
});

test('Revoked never reactivates: every exit is 409 and nothing changes', async () => {
  const id = await issue();
  assert.equal((await move(id, 'Revoked', { reason_code: 'key_compromise' })).status, 200);
  const auditBefore = h.fake.state.audit_log.length;
  for (const to of ['Active', 'Inactive', 'Retired', 'Revoked']) {
    const res = await move(id, to);
    assert.equal(res.status, 409, to);
    assert.equal(res.body.code, 'INVALID_TRANSITION');
  }
  assert.equal(nodeState(id), 'Revoked');
  assert.equal(h.fake.state.audit_log.length, auditBefore);
});

test('Retired cannot be reopened; Inactive -> Active requires an active owner', async () => {
  const retired = await issue();
  await move(retired, 'Retired');
  assert.equal((await move(retired, 'Active')).status, 409);
  assert.equal((await move(retired, 'Inactive')).status, 409);

  const paused = await issue();
  await move(paused, 'Inactive');
  h.fake.state.owners.find((o) => o.owner_id === 1).status = 'suspended';
  const res = await move(paused, 'Active');
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'OWNER_NOT_ACTIVE');
  // A suspended owner may still close down or revoke its own nodes.
  assert.equal((await move(paused, 'Revoked', { reason_code: 'owner_suspended' })).status, 200);
});

test('reason_code is mandatory; invalid states and same-state requests are rejected', async () => {
  const id = await issue();
  let res = await move(id, 'Inactive', { reason_code: null, reason: 'free text only' });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'REASON_CODE_REQUIRED');
  res = await move(id, 'Deleted');
  assert.equal(res.body.code, 'INVALID_STATE');
  res = await move(id, 'Active');
  assert.equal(res.status, 409);
  assert.equal(nodeState(id), 'Active');
  // camelCase reasonCode is accepted too.
  res = await h.call('POST', `/nodes/${id}/state`, { body: { state: 'Inactive', reasonCode: 'maintenance' }, token: h.keyA.credential });
  assert.equal(res.status, 200);
});

test('ownership isolation: another owner cannot see or change a node', async () => {
  const id = await issue(h.keyA);
  const auditBefore = h.fake.state.audit_log.length;
  for (const to of ['Inactive', 'Retired', 'Revoked']) {
    const res = await move(id, to, { key: h.keyB });
    assert.equal(res.status, 404, to);
    assert.equal(res.body.code, 'NODE_NOT_FOUND');
  }
  assert.equal(nodeState(id), 'Active');
  assert.equal(h.fake.state.audit_log.length, auditBefore);

  // Owner B cannot borrow owner A's scope by asserting it in the body.
  const res = await move(id, 'Revoked', { key: h.keyB, extra: { owner_id: 1 } });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'OWNER_SCOPE_MISMATCH');
  assert.equal(nodeState(id), 'Active');
});

test('every lifecycle SQL statement carries the owner predicate', async () => {
  const id = await issue();
  await move(id, 'Inactive');
  const lifecycleSql = h.fake.statements.filter((s) => /FROM nodes WHERE id = \? AND owner_id = \?|^UPDATE nodes/.test(s.sql));
  assert.ok(lifecycleSql.length >= 2);
  for (const s of lifecycleSql) assert.match(s.sql, /owner_id = \?/);
});

test('unknown node is 404', async () => {
  const res = await move('00000000-0000-4000-8000-000000000000', 'Inactive');
  assert.equal(res.status, 404);
});
