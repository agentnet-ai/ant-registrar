// ANR-003 reconciliation / ANR-004: the Registrar-issued owner principal id is exposed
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

// ── ANR-004 ──────────────────────────────────────────────────────────────

test('owner lookup by principal: exact match, invalid format 400, unknown 404', async () => {
  const p = principalOf(1); // keyA belongs to owner 1 (test/helpers/http.js)
  const r = await h.call('GET', `/v1/owners/principal/${p}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.ownerPrincipalId, p);
  assert.equal(r.body.resolvedVia, 'principal');
  assert.equal((await h.call('GET', `/v1/owners/principal/${p.toUpperCase()}`)).body.ownerPrincipalId, p);
  const bad = await h.call('GET', '/v1/owners/principal/42');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'OWNER_PRINCIPAL_INVALID');
  const unknown = await h.call('GET', '/v1/owners/principal/00000000-0000-4000-8000-000000000000');
  assert.equal(unknown.status, 404);
});

test('issuance accepts the caller\'s own principal assertion and rejects any other', async () => {
  const own = principalOf(1);
  const ok = await h.call('POST', '/nodes', { body: { owner_principal_id: own }, token: h.keyA.credential });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.ownerPrincipalId, own);

  const other = principalOf(2);
  const nodesBefore = h.fake.state.nodes.length;
  for (const body of [{ owner_principal_id: other }, { ownerPrincipalId: other }, { owner_principal_id: 'not-a-uuid' }]) {
    const r = await h.call('POST', '/nodes', { body, token: h.keyA.credential });
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.equal(r.body.code, 'OWNER_SCOPE_MISMATCH');
  }
  assert.equal(h.fake.state.nodes.length, nodesBefore, 'no node issued on a mismatched assertion');

  // The same rule governs lifecycle transitions.
  const t = await h.call('POST', `/nodes/${ok.body.nodeId}/state`, { body: { state: 'Inactive', reason_code: 'owner_request', owner_principal_id: other }, token: h.keyA.credential });
  assert.equal(t.status, 403);
});
