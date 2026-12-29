// Node issuance (ANS §8.4-8.5): opaque, system-generated, bound to the
// AUTHENTICATED owner; body owner fields are assertions only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startRegistrar } = require('./helpers/http');

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let h;
test.beforeEach(async () => { h = await startRegistrar(); });
test.afterEach(async () => { await h.close(); });

test('issues an opaque UUIDv4 bound to the key owner, Active, with response compatible with { nodeId }', async () => {
  const res = await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential });
  assert.equal(res.status, 201);
  assert.match(res.body.nodeId, UUID_V4);
  assert.deepEqual(
    { ownerId: res.body.ownerId, ownerSlug: res.body.ownerSlug, state: res.body.state },
    { ownerId: 1, ownerSlug: 'ant-worker', state: 'Active' },
  );
  const row = h.fake.state.nodes.find((n) => n.id === res.body.nodeId);
  assert.equal(Number(row.owner_id), 1);
  assert.equal(row.state, 'Active');
});

test('identical requests produce different ids; ids never encode request content', async () => {
  const body = { owner_slug: 'ant-worker' };
  const a = await h.call('POST', '/nodes', { body, token: h.keyA.credential });
  const b = await h.call('POST', '/nodes', { body, token: h.keyA.credential });
  assert.notEqual(a.body.nodeId, b.body.nodeId);
  for (const r of [a, b]) assert.ok(!r.body.nodeId.includes('worker'));
});

test('caller-supplied node ids are refused in every spelling', async () => {
  for (const field of ['nodeId', 'node_id', 'id']) {
    const res = await h.call('POST', '/nodes', {
      body: { [field]: 'f47ac10b-58cc-4372-a567-0e02b2c3d479' }, token: h.keyA.credential,
    });
    assert.equal(res.status, 400, field);
    assert.equal(res.body.code, 'NODE_ID_NOT_ALLOWED');
  }
  assert.equal(h.fake.state.nodes.length, 0);
});

test('a matching owner assertion (id, slug, or alias) is accepted', async () => {
  for (const body of [{ owner_id: 1 }, { ownerId: '1' }, { owner_slug: 'ant-worker' }, { ownerSlug: 'worker-alias' }, { owner_id: 1, owner_slug: 'ant-worker' }]) {
    const res = await h.call('POST', '/nodes', { body, token: h.keyA.credential });
    assert.equal(res.status, 201, JSON.stringify(body));
    assert.equal(res.body.ownerId, 1);
  }
});

test('asserting another owner, or an unknown owner, is 403 with no write', async () => {
  for (const body of [{ owner_id: 2 }, { owner_slug: 'rival' }, { owner_slug: 'does-not-exist' }, { owner_id: 999 }]) {
    const res = await h.call('POST', '/nodes', { body, token: h.keyA.credential });
    assert.equal(res.status, 403, JSON.stringify(body));
    assert.equal(res.body.code, 'OWNER_SCOPE_MISMATCH');
  }
  assert.equal(h.fake.state.nodes.length, 0);
  assert.equal(h.fake.state.audit_log.length, 0);
});

test('a suspended or retired owner cannot issue nodes', async () => {
  for (const status of ['suspended', 'retired']) {
    h.fake.state.owners.find((o) => o.owner_id === 1).status = status;
    const res = await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential });
    assert.equal(res.status, 403, status);
    assert.equal(res.body.code, 'OWNER_NOT_ACTIVE');
  }
  assert.equal(h.fake.state.nodes.length, 0);
});

test('the development default-owner fallback no longer applies to issuance', async () => {
  process.env.ALLOW_DEFAULT_OWNER = 'true';
  try {
    const res = await h.call('POST', '/nodes', { body: {} });
    assert.equal(res.status, 401);
  } finally {
    delete process.env.ALLOW_DEFAULT_OWNER;
  }
});
