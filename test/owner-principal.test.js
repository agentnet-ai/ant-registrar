// ANR-003 reconciliation: the Registrar-issued owner principal id is exposed
// wherever owner identity crosses a component boundary.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startRegistrar } = require('./helpers/http');

let h;
test.beforeEach(async () => { h = await startRegistrar(); });
test.afterEach(async () => { await h.close(); });

const principalOf = (ownerId) => h.fake.state.owners.find((o) => Number(o.owner_id) === Number(ownerId)).owner_principal_id;

test('issuance, node record, identity API and owner lookups all carry the owner principal id', async () => {
  const issued = await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential });
  assert.equal(issued.status, 201);
  const expected = principalOf(issued.body.ownerId);
  assert.match(expected, /^[0-9a-f-]{36}$/);
  assert.equal(issued.body.ownerPrincipalId, expected);

  const id = issued.body.nodeId;
  assert.equal((await h.call('GET', `/nodes/${id}`)).body.ownerPrincipalId, expected);
  assert.equal((await h.call('GET', `/v1/nodes/${id}`)).body.ownerPrincipalId, expected);
  const batch = await h.call('POST', '/v1/nodes/batch', { body: { nodeIds: [id] } });
  assert.equal(batch.status, 200);
  assert.equal(JSON.stringify(batch.body).includes(expected), true);

  const owner = h.fake.state.owners.find((o) => o.owner_principal_id === expected);
  assert.equal((await h.call('GET', `/v1/owners/id/${owner.owner_id}`)).body.ownerPrincipalId, expected);
  assert.equal((await h.call('GET', `/v1/owners/${owner.owner_slug}`)).body.ownerPrincipalId, expected);
});

test('different owners have different principal ids; numeric owner id is unchanged', async () => {
  const a = await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential });
  const b = await h.call('POST', '/nodes', { body: {}, token: h.keyB.credential });
  assert.notEqual(a.body.ownerId, b.body.ownerId);
  assert.notEqual(a.body.ownerPrincipalId, b.body.ownerPrincipalId);
  assert.equal(typeof a.body.ownerId, 'number');
});
