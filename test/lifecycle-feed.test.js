// ANR-003: authoritative lifecycle feed — versions, gapless sequencing,
// transactional atomicity, and the authenticated feed read endpoint.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startRegistrar } = require('./helpers/http');
const sig = require('../src/services/lifecycleSignature');

const SECRET = 'test-only-lifecycle-secret-0123456789abcdef';
const SUB = 'resolver-test';

let h;
test.beforeEach(async () => {
  h = await startRegistrar();
  process.env.LIFECYCLE_SECRET_TEST = SECRET;
  h.fake.addSubscription({ name: SUB, endpoint_url: 'http://127.0.0.1:9/unused', secret_ref: 'LIFECYCLE_SECRET_TEST' });
});
test.afterEach(async () => { await h.close(); delete process.env.LIFECYCLE_SECRET_TEST; });

const issue = async (key = h.keyA) => (await h.call('POST', '/nodes', { body: {}, token: key.credential })).body.nodeId;
const move = (id, state, { key = h.keyA, reason_code = 'owner_request' } = {}) =>
  h.call('POST', `/nodes/${id}/state`, { body: { state, reason_code }, token: key.credential });
const feed = () => h.fake.state.lifecycle_events;

const pull = (after = 0, limit = 500, { name = SUB, secret = SECRET, purpose = sig.PURPOSE_FEED, signed, now } = {}) =>
  h.call('GET', `/v1/lifecycle/events?after=${after}&limit=${limit}`, {
    headers: {
      [sig.SUBSCRIPTION_HEADER]: name,
      [sig.SIGNATURE_HEADER]: signed || sig.sign(secret, purpose, sig.feedMessage(name, String(after), String(limit)), now),
    },
  });

test('issuance and every transition append one versioned event, gapless and in commit order', async () => {
  const id = await issue();
  for (const s of ['Inactive', 'Active', 'Retired', 'Revoked']) assert.equal((await move(id, s)).status, 200);
  assert.deepEqual(
    feed().map((e) => [e.feed_seq, e.event_type, e.prior_state, e.lifecycle_state, e.lifecycle_version]),
    [
      [1, 'ISSUED', null, 'Active', 1],
      [2, 'STATE_CHANGE', 'Active', 'Inactive', 2],
      [3, 'STATE_CHANGE', 'Inactive', 'Active', 3],
      [4, 'STATE_CHANGE', 'Active', 'Retired', 4],
      [5, 'REVOKED', 'Retired', 'Revoked', 5],
    ],
  );
  assert.equal(h.fake.state.feed_head, 5);
  assert.equal(h.fake.state.nodes[0].lifecycle_version, 5);
});

test('a rejected transition consumes no sequence number and no version', async () => {
  const id = await issue();
  await move(id, 'Revoked');
  for (const s of ['Active', 'Inactive', 'Retired', 'Revoked']) assert.equal((await move(id, s)).status, 409);
  assert.equal(feed().length, 2);
  assert.equal(h.fake.state.feed_head, 2);
  assert.equal(h.fake.state.nodes[0].lifecycle_version, 2);
});

test('a failed feed write rolls back the node change and its audit row', async () => {
  const id = await issue();
  const auditBefore = h.fake.state.audit_log.length;
  h.fake.failOn(/^INSERT INTO lifecycle_events/);
  const res = await move(id, 'Revoked');
  assert.equal(res.status, 500);
  assert.equal(h.fake.state.nodes[0].state, 'Active');
  assert.equal(h.fake.state.nodes[0].lifecycle_version, 1);
  assert.equal(h.fake.state.audit_log.length, auditBefore);
  assert.equal(feed().length, 1);
  assert.equal(h.fake.state.feed_head, 1);
});

test('a failed issuance leaves neither a node nor a feed event', async () => {
  h.fake.failOn(/^UPDATE lifecycle_feed_head/);
  const res = await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential });
  assert.equal(res.status, 500);
  assert.equal(h.fake.state.nodes.length, 0);
  assert.equal(feed().length, 0);
  assert.equal(h.fake.state.feed_head, 0);
});

test('identity API reports lifecycleVersion', async () => {
  const id = await issue();
  await move(id, 'Inactive');
  const r = await h.call('GET', `/v1/nodes/${id}`);
  assert.equal(r.body.lifecycleState, 'Inactive');
  assert.equal(r.body.lifecycleVersion, 2);
  const b = await h.call('POST', '/v1/nodes/batch', { body: { nodeIds: [id] } });
  assert.equal(b.body.found[0].lifecycleVersion, 2);
});

test('feed read returns public wire events in order, paged, with head', async () => {
  const a = await issue();
  const b = await issue(h.keyB);
  await move(a, 'Revoked', { reason_code: 'key_compromise' });
  const r = await pull(0, 2);
  assert.equal(r.status, 200);
  assert.equal(r.body.headSeq, 3);
  assert.equal(r.body.caughtUp, false);
  assert.deepEqual(r.body.events.map((e) => [e.seq, e.nodeId, e.state, e.version]), [[1, a, 'Active', 1], [2, b, 'Active', 1]]);
  const r2 = await pull(r.body.nextAfter, 2);
  assert.deepEqual(r2.body.events.map((e) => [e.seq, e.state, e.reasonCode]), [[3, 'Revoked', 'key_compromise']]);
  assert.equal(r2.body.caughtUp, true);
  for (const e of [...r.body.events, ...r2.body.events]) {
    assert.deepEqual(Object.keys(e).sort(), ['changedAt', 'eventType', 'nodeId', 'ownerId', 'ownerPrincipalId', 'priorState', 'reasonCode', 'seq', 'state', 'version']);
    assert.match(e.ownerPrincipalId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
});

test('feed read is authenticated: unknown, disabled, unsigned, wrong, expired or cross-purpose signatures are 401', async () => {
  await issue();
  const cases = {
    unknownSub: await pull(0, 500, { name: 'nobody' }),
    wrongSecret: await pull(0, 500, { secret: 'x'.repeat(48) }),
    pushPurpose: await pull(0, 500, { purpose: sig.PURPOSE_PUSH }),
    expired: await pull(0, 500, { now: Date.now() - sig.TOLERANCE_MS - 1000 }),
    malformed: await pull(0, 500, { signed: 't=1,v1=zz' }),
    boundToParams: await pull(0, 500, { signed: sig.sign(SECRET, sig.PURPOSE_FEED, sig.feedMessage(SUB, '5', '500')) }),
    noHeaders: await h.call('GET', '/v1/lifecycle/events?after=0'),
  };
  for (const [name, r] of Object.entries(cases)) {
    assert.equal(r.status, 401, name);
    assert.equal(r.body.code, 'LIFECYCLE_AUTH_FAILED', name);
    assert.equal(r.body.events, undefined, name);
  }
  h.fake.state.lifecycle_subscriptions[0].status = 'disabled';
  assert.equal((await pull()).status, 401, 'disabled');
});

test('the answer is signed for this very request', async () => {
  await issue();
  const asked = sig.sign(SECRET, sig.PURPOSE_FEED, sig.feedMessage(SUB, '0', '500'));
  const url = `${h.base}/v1/lifecycle/events?after=0&limit=500`;
  const res = await fetch(url, { headers: { [sig.SUBSCRIPTION_HEADER]: SUB, [sig.SIGNATURE_HEADER]: asked } });
  const body = await res.text();
  const ok = (request, text) => sig.verify(SECRET, 'lifecycle-feed-response', `${request}:${text}`, res.headers.get(sig.SIGNATURE_HEADER)).ok;
  assert.ok(ok(asked, body));
  assert.ok(!ok(asked, `${body} `));
  assert.ok(!ok(`${asked}0`, body), 'not an answer to another request');
});

test('feed read rejects malformed paging and an unset secret', async () => {
  const bad = await h.call('GET', '/v1/lifecycle/events?after=-1', { headers: { [sig.SUBSCRIPTION_HEADER]: SUB } });
  assert.equal(bad.status, 400);
  delete process.env.LIFECYCLE_SECRET_TEST;
  assert.equal((await pull()).status, 401);
});

test('signature module: valid, tampered and short-secret behavior', () => {
  const header = sig.sign(SECRET, sig.PURPOSE_PUSH, '{"a":1}');
  assert.deepEqual(sig.verify(SECRET, sig.PURPOSE_PUSH, '{"a":1}', header), { ok: true });
  assert.equal(sig.verify(SECRET, sig.PURPOSE_PUSH, '{"a":2}', header).reason, 'SIGNATURE_INVALID');
  assert.equal(sig.verify('short', sig.PURPOSE_PUSH, '{"a":1}', header).reason, 'SECRET_UNAVAILABLE');
  assert.throws(() => sig.sign('short', sig.PURPOSE_PUSH, 'x'), { code: 'LIFECYCLE_SECRET_UNUSABLE' });
});
