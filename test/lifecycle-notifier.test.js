// ANR-003: registrar -> resolver push with persisted delivery state and retry.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startRegistrar } = require('./helpers/http');
const notifier = require('../src/services/lifecycleNotifier');
const sig = require('../src/services/lifecycleSignature');

const SECRET = 'test-only-lifecycle-secret-0123456789abcdef';

// A stub resolver: verifies the signature, records batches, and acks
// according to `mode`.
async function startStubResolver() {
  const stub = { batches: [], mode: 'ack', applied: 0, verifyFailures: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const v = sig.verify(SECRET, sig.PURPOSE_PUSH, raw, req.headers[sig.SIGNATURE_HEADER]);
      if (!v.ok) { stub.verifyFailures += 1; res.writeHead(401); return res.end('{}'); }
      const body = JSON.parse(raw);
      stub.batches.push({ subscription: req.headers[sig.SUBSCRIPTION_HEADER], body });
      if (stub.mode === 'fail') { res.writeHead(503); return res.end('{}'); }
      if (stub.mode === 'hang') return; // never answers
      const last = body.events[body.events.length - 1].seq;
      let ack = last;
      if (stub.mode === 'rewind') ack = 0;
      if (stub.mode === 'overack') ack = body.headSeq + 1;
      if (stub.mode === 'ahead') ack = body.headSeq;
      stub.applied = ack;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, appliedThroughSeq: ack }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  stub.url = `http://127.0.0.1:${server.address().port}/v1/registrar/lifecycle-events`;
  stub.close = () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); };
  return stub;
}

let h; let stub;
test.beforeEach(async () => {
  h = await startRegistrar();
  stub = await startStubResolver();
  process.env.LIFECYCLE_SECRET_TEST = SECRET;
  h.fake.addSubscription({ name: 'resolver-test', endpoint_url: stub.url, secret_ref: 'LIFECYCLE_SECRET_TEST' });
  notifier.configure({ timeoutMs: 300, batchSize: 500, maxBatchesPerPass: 20 });
});
test.afterEach(async () => {
  await notifier.stop();
  await stub.close();
  await h.close();
  delete process.env.LIFECYCLE_SECRET_TEST;
});

const issue = async () => (await h.call('POST', '/nodes', { body: {}, token: h.keyA.credential })).body.nodeId;
const move = (id, state) => h.call('POST', `/nodes/${id}/state`, { body: { state, reason_code: 'owner_request' }, token: h.keyA.credential });
const sub = () => h.fake.state.lifecycle_subscriptions[0];

test('kick after commit delivers signed events immediately and persists the ack as delivered_seq', async () => {
  notifier.start({ intervalMs: 60000 });
  const id = await issue();
  await move(id, 'Revoked');
  await new Promise((r) => setTimeout(r, 50));
  await notifier.idle();
  const all = stub.batches.flatMap((b) => b.body.events);
  assert.deepEqual(all.map((e) => [e.seq, e.state, e.version]).slice(-1), [[2, 'Revoked', 2]]);
  assert.equal(stub.verifyFailures, 0);
  assert.equal(stub.batches[0].subscription, 'resolver-test');
  assert.equal(sub().delivered_seq, 2);
  assert.equal(sub().attempts, 0);
});

test('no push happens unless the notifier is started (tests, CLI tools)', async () => {
  await issue();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(stub.batches.length, 0);
});

test('failure persists attempts, error code and a backoff; a later pass delivers', async () => {
  await issue();
  stub.mode = 'fail';
  const [r1] = await notifier.deliverDue();
  assert.deepEqual([r1.ok, r1.error], [false, 'HTTP_503']);
  assert.equal(sub().attempts, 1);
  assert.equal(sub().last_error, 'HTTP_503');
  assert.ok(sub().next_attempt_at > Date.now());
  assert.equal(sub().delivered_seq, 0);
  // Not due yet: skipped.
  assert.deepEqual(await notifier.deliverDue(), []);
  // Due again and the resolver recovered.
  sub().next_attempt_at = Date.now() - 1;
  stub.mode = 'ack';
  const [r2] = await notifier.deliverDue();
  assert.equal(r2.ok, true);
  assert.deepEqual([sub().delivered_seq, sub().attempts, sub().last_error], [1, 0, null]);
});

test('unreachable and hung resolvers are recorded as UNREACHABLE / TIMEOUT', async () => {
  await issue();
  stub.mode = 'hang';
  const [r1] = await notifier.deliverDue();
  assert.equal(r1.error, 'TIMEOUT');
  sub().next_attempt_at = null;
  sub().endpoint_url = 'http://127.0.0.1:9/closed';
  const [r2] = await notifier.deliverDue();
  assert.equal(r2.error, 'UNREACHABLE');
  assert.equal(sub().attempts, 2);
});

test('a resolver that hangs does not delay the others, also for events that follow', async () => {
  const slow = await startStubResolver();
  slow.mode = 'hang';
  try {
    h.fake.state.lifecycle_subscriptions.length = 0;
    h.fake.addSubscription({ name: 'resolver-slow', endpoint_url: slow.url, secret_ref: 'LIFECYCLE_SECRET_TEST' });
    h.fake.addSubscription({ name: 'resolver-test', endpoint_url: stub.url, secret_ref: 'LIFECYCLE_SECRET_TEST' });
    notifier.start({ timeoutMs: 1500 });
    const id = await issue();
    const t = Date.now();
    for (const [state, seq] of [['Inactive', 2], ['Active', 3], ['Revoked', 4]]) {
      await move(id, state);
      while (stub.applied < seq && Date.now() - t < 1400) await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(stub.applied, 4);
    assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
  } finally { await slow.close(); }
});

test('a push into a dead connection is sent again; a failed one is retried when due, not at the next interval', async () => {
  let calls = 0;
  const waitFor = async (seq, ms) => { const t = Date.now(); while (stub.applied < seq && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 5)); return stub.applied >= seq; };
  notifier.start({ timeoutMs: 5000, hedgeMs: 50, baseBackoffMs: 100, intervalMs: 60000, fetch: (url, o) => { calls += 1; return calls === 1 ? new Promise(() => {}) : fetch(url, o); } });
  try {
    const id = await issue();
    assert.ok(await waitFor(1, 1000));
    assert.equal(calls, 2);
    stub.mode = 'fail';
    await move(id, 'Inactive');
    await new Promise((r) => setTimeout(r, 30));
    stub.mode = 'ack';
    assert.ok(await waitFor(2, 1000));
  } finally { notifier.configure({ fetch: (...a) => fetch(...a), hedgeMs: 500, baseBackoffMs: 1000 }); }
});

test('a missing secret is never sent around: SECRET_UNAVAILABLE, nothing delivered', async () => {
  await issue();
  delete process.env.LIFECYCLE_SECRET_TEST;
  const [r] = await notifier.deliverDue();
  assert.equal(r.error, 'SECRET_UNAVAILABLE');
  assert.equal(stub.batches.length, 0);
});

test('the resolver ack is authoritative: a lower ack rewinds delivery, an impossible ack is rejected', async () => {
  await issue(); await issue();
  stub.mode = 'rewind';
  await notifier.deliverDue();
  assert.equal(sub().delivered_seq, 0);
  stub.mode = 'overack';
  const [r] = await notifier.deliverDue();
  assert.equal(r.error, 'ACK_INVALID');
  assert.equal(sub().delivered_seq, 0);
  stub.mode = 'ack'; sub().next_attempt_at = null;
  await notifier.deliverDue();
  assert.equal(sub().delivered_seq, 2);
});

test('an ack ahead of the batch (resolver already pulled further) is accepted up to the head', async () => {
  await issue(); await issue(); await issue();
  sub().delivered_seq = 0;
  notifier.configure({ batchSize: 1 });
  stub.mode = 'ahead';
  await notifier.deliverDue();
  assert.equal(stub.batches.length, 1, 'one batch: the ack covered everything');
  assert.equal(sub().delivered_seq, 3);
});

test('backlog larger than one batch is delivered in ordered batches in one pass', async () => {
  for (let i = 0; i < 7; i += 1) await issue();
  notifier.configure({ batchSize: 3 });
  await notifier.deliverDue();
  assert.deepEqual(stub.batches.map((b) => b.body.events.map((e) => e.seq)), [[1, 2, 3], [4, 5, 6], [7]]);
  assert.equal(sub().delivered_seq, 7);
});

test('disabled subscriptions and up-to-date subscriptions are skipped', async () => {
  await issue();
  sub().status = 'disabled';
  assert.deepEqual(await notifier.deliverDue(), []);
  sub().status = 'active'; sub().delivered_seq = 1;
  assert.deepEqual(await notifier.deliverDue(), []);
});

test('backoff is capped and jittered', () => {
  for (let a = 0; a < 40; a += 1) {
    const ms = notifier.backoffMs(a);
    assert.ok(ms >= 0 && ms <= notifier.defaults.maxBackoffMs, `${a}: ${ms}`);
  }
});
