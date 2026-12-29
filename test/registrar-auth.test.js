// Authentication of registrar mutations: every failure mode gets the same
// generic 401, nothing is written, and reads stay open for resolver identity
// lookups.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startRegistrar } = require('./helpers/http');
const { scheme } = require('../src/services/registrarKeyService');

let h;
test.beforeEach(async () => { h = await startRegistrar(); });
test.afterEach(async () => { await h.close(); });

const writes = () => h.fake.state.nodes.length + h.fake.state.audit_log.length;

test('every credential failure is the same 401 and writes nothing', async () => {
  const revoked = h.fake.addKey(1, { status: 'revoked' });
  const wrongSecret = `${h.keyA.credential.slice(0, -1)}${h.keyA.credential.endsWith('A') ? 'B' : 'A'}`;
  const unknown = scheme.generate().credential;
  const publisherKey = h.keyA.credential.replace(/^antrk_/, 'antpk_');

  const attempts = [
    { label: 'missing', headers: {} },
    { label: 'not bearer', headers: { authorization: h.keyA.credential } },
    { label: 'basic', headers: { authorization: `Basic ${h.keyA.credential}` } },
    { label: 'malformed', token: 'antrk_nope' },
    { label: 'unknown key', token: unknown },
    { label: 'wrong secret', token: wrongSecret },
    { label: 'revoked key', token: revoked.credential },
    { label: 'publisher (antpk) key', token: publisherKey },
  ];

  const bodies = new Set();
  for (const a of attempts) {
    for (const [method, path, body] of [
      ['POST', '/nodes', {}],
      ['POST', '/nodes/00000000-0000-4000-8000-000000000000/state', { state: 'Inactive', reason_code: 'x_y' }],
    ]) {
      const res = await h.call(method, path, { body, token: a.token, headers: a.headers });
      assert.equal(res.status, 401, `${a.label} ${path}`);
      assert.equal(res.body.code, 'REGISTRAR_AUTH_REQUIRED');
      bodies.add(JSON.stringify(res.body));
    }
  }
  assert.equal(bodies.size, 1, 'response never discloses which check failed');
  assert.equal(writes(), 0);
});

test('a revoked key stops working immediately', async () => {
  const ok = await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential });
  assert.equal(ok.status, 201);
  h.fake.state.registrar_keys.find((k) => k.key_id === h.keyA.keyId).status = 'revoked';
  const res = await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential });
  assert.equal(res.status, 401);
});

test('last_used_at is recorded only after the secret verifies', async () => {
  const key = () => h.fake.state.registrar_keys.find((k) => k.key_id === h.keyA.keyId);
  const wrong = `${h.keyA.credential.slice(0, -1)}${h.keyA.credential.endsWith('A') ? 'B' : 'A'}`;
  await h.call('POST', '/nodes', { body: {}, token: wrong });
  assert.equal(key().last_used_at, null);
  await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential });
  assert.notEqual(key().last_used_at, null);
});

test('datastore failure during auth is 503, not a credential error, and leaks no detail', async () => {
  h.fake.setUnavailable(true);
  const res = await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential });
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'REGISTRAR_AUTH_UNAVAILABLE');
  assert.ok(!JSON.stringify(res.body).includes('ECONNREFUSED'));
});

test('credentials never appear in responses or in SQL parameters', async () => {
  const { secret } = scheme.parse(h.keyA.credential);
  const res = await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential });
  assert.ok(!JSON.stringify(res.body).includes(secret));
  for (const s of h.fake.statements) {
    assert.ok(!JSON.stringify(s.params).includes(secret), s.sql);
  }
});

test('read endpoints remain unauthenticated (resolver identity contract; audit read is public-redacted)', async () => {
  const issued = await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential });
  const id = issued.body.nodeId;
  assert.equal((await h.call('GET', `/nodes/${id}`)).status, 200);
  assert.equal((await h.call('GET', `/nodes/${id}/audit`)).status, 200);
  assert.equal((await h.call('GET', `/v1/nodes/${id}`)).status, 200);
  assert.equal((await h.call('POST', '/v1/nodes/batch', { body: { nodeIds: [id] } })).status, 200);
  assert.equal((await h.call('GET', '/v1/owners/ant-worker')).status, 200);
});
