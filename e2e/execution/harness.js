// ANR-006 end-to-end proof: Execution Authorization Capsules and authority
// governance for the synthetic Acme POC (scratch databases only).
// Run: node e2e/execution/harness.js   (not part of npm test)
//
// "Eligible" means AgentNet's evidence is complete. It is never an FI approval:
// the FI has not been asked, and nothing is submitted anywhere.
'use strict';

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { REG, RES, OUT, DB, mysql, crypto, sleep, stats, env, resolverEnv, run, call, up, start, stop, stopAll, proxy } = require('./lib');
const mvrs = require(`${REG}/src/mvrs`);
const ex = require(`${REG}/src/mvrs/executionAuthority`);
const { createAcme, newKey, usd, FI, VENDOR_A } = require(`${REG}/src/mvrs/syntheticAcme`);

const REG_DB = 'anr006_e2e_registrar_test';
const RES_DB = 'anr006_e2e_resolver_test';
const REG_URL = 'http://127.0.0.1:46602';
const RES_URL = 'http://127.0.0.1:46675';
const SUB = 'resolver-anr006-e2e';
const SECRET = crypto.randomBytes(32).toString('hex');
const STALENESS_MS = 4000;
const regEnv = env(REG_DB, { PORT: '46602', LIFECYCLE_SECRET_E2E: SECRET });
const resEnv = resolverEnv(RES_DB, { port: 46675, registrarUrl: 'http://127.0.0.1:46603', subscription: SUB, secret: SECRET, REGISTRAR_LIFECYCLE_PULL_INTERVAL_MS: '1000', LIFECYCLE_MAX_STALENESS_MS: String(STALENESS_MS) });

const results = { synthetic: true, payment_initiated: false, fi_decision_obtained: false, checks: [], measurements: {} };
const check = (group, name, ok, detail = '') => { results.checks.push({ group, name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  [${group}] ${name}${detail ? `  (${detail})` : ''}`); };
const uuid = () => crypto.randomUUID();
const reasonOf = (r) => (r.body.error ? r.body.error.code : r.body.agentnet_verification ? r.body.agentnet_verification.reason : r.body.code) || null;
const show = (...rs) => rs.map((r) => `${r.status}${reasonOf(r) ? `:${reasonOf(r)}` : ''}`).join(' ');
/** Refused by AgentNet, and the answer claims nothing about the FI. */
const no = (r, code) => reasonOf(r) === code && r.body.authorizes_payment === false && r.body.fi_decision.status === 'not_obtained';
const yes = (r) => r.status === 200 && r.body.agentnet_verification.result === 'eligible' && r.body.authorizes_payment === false && r.body.fi_decision.status === 'not_obtained';

let admin; let regPool; let resPool; let link;

async function main() {
  admin = await mysql.createConnection({ ...DB, multipleStatements: true });
  for (const d of [REG_DB, RES_DB]) await admin.query(`DROP DATABASE IF EXISTS \`${d}\`; CREATE DATABASE \`${d}\``);
  await Promise.all([run(REG, ['scripts/migrate.js'], regEnv), run(RES, ['scripts/initDb.js'], resEnv)]);
  regPool = mysql.createPool({ ...DB, database: REG_DB, connectionLimit: 3 });
  resPool = mysql.createPool({ ...DB, database: RES_DB, connectionLimit: 3 });
  link = await proxy(46603, 46602);

  await regPool.query("INSERT INTO owners (owner_slug, display_name) VALUES ('acme', 'Acme Purchasing LLC (synthetic)'), ('rival', 'Rival (synthetic)')");
  const P = Object.fromEntries((await regPool.query('SELECT owner_slug s, owner_principal_id p FROM owners'))[0].map((r) => [r.s, r.p]));
  const K = {}; const PK = {};
  for (const s of ['acme', 'rival']) K[s] = (await require(`${REG}/src/services/registrarKeyService`).issueKey((a, b) => regPool.query(a, b), { ownerSlug: s, label: 'anr006-e2e' })).credential;
  await run(REG, ['scripts/lifecycle-subscriber.js', '--add', '--name', SUB, '--url', `${RES_URL}/v1/registrar/lifecycle-events`, '--secret-ref', 'LIFECYCLE_SECRET_E2E'], regEnv);
  await resPool.query("INSERT INTO owners (owner_id, owner_slug) VALUES (601, 'acme-local'), (602, 'rival-local')");
  Object.assign(process.env, { DATABASE_URL: '' });
  for (const [s, id] of [['acme', 601], ['rival', 602]]) PK[s] = (await require(`${RES}/src/services/publisherKeyService`).issueKey((a, b) => resPool.query(a, b), { ownerId: id, label: 'anr006-e2e' })).credential;
  start('registrar', REG, 'src/server.js', regEnv);
  await up(REG_URL);
  start('resolver', RES, 'src/index.js', resEnv);
  await up(RES_URL);
  for (const [s, id] of [['acme', '601'], ['rival', '602']]) await run(RES, ['scripts/owner-principal.js', '--bind', '--owner-id', id, '--registrar-owner-slug', s], resEnv);

  const acme = createAcme({ principalId: P.acme });
  await run(RES, ['scripts/trusted-fi-key.js', '--add', '--fi', FI.partyId, '--key-id', acme.keys.fi.keyId, `--public-x=${acme.keys.fi.jwk.x}`, '--environment', 'synthetic', '--label', 'anr006-e2e'], resEnv);
  const reg = (p, body, who = 'acme') => call('POST', `${REG_URL}/v1/registrations/${p}`, body, K[who]);
  const publish = (b) => call('POST', `${RES_URL}/v1/publish/${b.supersedes ? 'capsule-version' : 'capsule'}`, b, PK.acme);
  const op = (name, body, who = 'acme') => call('POST', `${RES_URL}/v1/execution/${name}`, body, PK[who]);
  const verify = (eac, transaction = eac.transaction, who) => op('verify', { execution_capsule: eac, transaction }, who);
  const reserve = (eac, id, transaction = eac.transaction) => op('reserve', { execution_capsule: eac, transaction, reservation_id: id });
  const commit = (eac, id, transaction = eac.transaction) => op('commit', { eac_id: eac.eacId, reservation_id: id, transaction });
  const principalCli = (...args) => run(REG, ['scripts/principal.js', ...args, '--owner-slug', 'acme', '--reason-code', 'synthetic_review', '--operator', 'e2e-operator'], regEnv);
  /** Time until `fn()` is refused with `code`. */
  const until = async (fn, code) => { const t = performance.now(); let r; do { r = await fn(); } while (reasonOf(r) !== code && performance.now() - t < 8000); return [r, +(performance.now() - t).toFixed(1)]; };

  if ((await reg('principal', acme.principalRequest())).status !== 201) throw new Error('principal registration failed');
  async function agentWithScope(label, key) {
    const r = await reg('agents', acme.agentRequest({ displayName: `Acme Purchasing Agent ${label}` }, key ? { agentKey: key } : {}));
    if (r.status !== 201) throw new Error(`agent ${label}: ${show(r)}`);
    const a = r.body.record;
    await call('POST', `${RES_URL}/v1/publish/node-request`, { node_id: a.nodeId, publisher: 'synthetic-acme-publisher', domain: `acme-${label}.invalid` }, PK.acme);
    const b = acme.publication(a);
    const p = await publish(b);
    if (p.status !== 201) throw new Error(`scope ${label}: ${show(p)}`);
    return { a, b, key: key || acme.keys.agent, scope: b.capsule.data };
  }
  const assigned = (await call('GET', `${RES_URL}/v1/execution/ledger`, null, PK.acme)).body.ledger_id;
  await run(REG, ['scripts/ledger.js', '--register', assigned, '--label', 'harness', '--default', '--operator', 'harness'], regEnv);
  const one = await agentWithScope('01');
  const ledgerId = (await call('GET', `${RES_URL}/v1/execution/ledger`, null, PK.acme)).body.ledger_id;
  const capsule = (x = one, tx = acme.instruction(), options = {}) => ex.issueExecutionCapsule({ ledgerId, scope: x.scope, transaction: tx, agentKey: x.key, ...options });
  const rogue = (edit) => { const { agentSignature, ...eac } = JSON.parse(JSON.stringify(capsule())); edit(eac); eac.transactionDigest = mvrs.transactionDigest(eac.transaction); return ex.signExecutionCapsule(eac, one.key); };

  // ── The POC payment ──
  check('poc', 'Acme Purchasing Agent 01 has a scope of $500 per transaction and $2,000 daily', one.scope.limits.perTransaction.amountMinor === 50000 && one.scope.limits.dailyAggregate.amountMinor === 200000);
  const eac = capsule();
  const v = await verify(eac);
  check('poc', '$475 to Synthetic Vendor B: capsule verified; AgentNet says eligible, the FI has decided nothing', yes(v) && eac.transaction.amount.amountMinor === 47500 && eac.replay.ttlSeconds === 60, show(v));
  const id = uuid();
  const [r1, c1, c2] = [await reserve(eac, id), await commit(eac, id), await commit(eac, id)];
  check('poc', 'reserved, then consumed at the execution boundary; repeating the commit is answered, not executed again', yes(r1) && yes(c1) && !c1.body.execution.repeated && c2.body.execution.repeated === true, show(r1, c1, c2));

  // ── Refusals ──
  let refusedLocally = null;
  try { capsule(one, acme.instruction({ amount: usd(525) })); } catch (e) { refusedLocally = e.code; }
  const big = await verify(rogue((e) => { e.transaction.amount = usd(525); }));
  check('refused', '$525: not issued, and refused when the agent signs it anyway', refusedLocally === 'AMOUNT_EXCEEDS_SCOPE' && no(big, 'AMOUNT_EXCEEDS_SCOPE'), show(big));
  const fresh = capsule();
  const swaps = await Promise.all([{ counterparty: VENDOR_A }, { beneficiaryAccountRef: { issuer: 'synthetic-bank-b', ref: 'attacker' } }, { paymentRail: 'card' }].map((x) => verify(fresh, { ...fresh.transaction, ...x })));
  check('refused', 'changed beneficiary, beneficiary account or rail', swaps.every((r) => no(r, 'TRANSACTION_MISMATCH')), show(...swaps));
  const replays = [await verify(eac), await reserve(eac, uuid()), await commit(eac, uuid()), await reserve(capsule(one, eac.transaction), uuid())];
  check('refused', 'replayed capsule, and a new capsule for the payment already committed', replays.slice(0, 3).every((r) => no(r, 'EXECUTION_ALREADY_COMMITTED')) && no(replays[3], 'TRANSACTION_ALREADY_COMMITTED'), show(...replays));
  const expired = await verify(capsule(one, acme.instruction(), { now: Date.now() - 60001 }));
  const { agentSignature, ...unsigned } = fresh;
  const forged = await verify(ex.signExecutionCapsule(unsigned, { ...newKey('x'), keyId: one.key.keyId }));
  const wrongKey = await verify(ex.signExecutionCapsule({ ...unsigned, executionKeyId: acme.keys.rep.keyId }, acme.keys.rep));
  const claims = await verify({ ...fresh, status: 'authorized', fiAuthorization: { ...fresh.fiAuthorization, decision: 'approved', decidedAt: new Date().toISOString(), authorizationRef: { issuer: FI.partyId, ref: 'forged' } } });
  check('refused', 'expired, forged, signed with the wrong credential, or carrying a claimed FI approval', no(expired, 'EXECUTION_EXPIRED') && no(forged, 'EXECUTION_SIGNATURE_INVALID') && no(wrongKey, 'EXECUTION_KEY_UNKNOWN') && no(claims, 'EXECUTION_ATTACHMENT_NOT_ACCEPTED'), show(expired, forged, wrongKey, claims));
  const other = await verify(fresh, fresh.transaction, 'rival');
  check('refused', 'another principal cannot use, or learn about, the capsule', no(other, 'SCOPE_NOT_FOUND'), show(other));
  const shared = capsule();
  const ids = Array.from({ length: 20 }, uuid);
  const rs = await Promise.all(ids.map((i) => reserve(shared, i)));
  const cs = await Promise.all(ids.map((i) => commit(shared, i)));
  check('refused', '20 concurrent attempts to consume one authorization: exactly one succeeds', [rs, cs].every((a) => a.filter((r) => r.status === 200).length === 1), `${rs.filter((r) => r.status === 200).length} reserved, ${cs.filter((r) => r.status === 200).length} committed`);

  // ── Lifetime ──
  const ttl = [];
  for (const seconds of [30, 60, 120]) {
    if (seconds === 120) {
      const refused = await verify(capsule(one, acme.instruction(), { ttlSeconds: 120 }));
      check('lifetime', '120 s is refused at the default maximum of 60 s', no(refused, 'EXECUTION_TTL_INVALID'), show(refused));
      await stop('resolver'); start('resolver', RES, 'src/index.js', { ...resEnv, EXECUTION_MAX_TTL_SECONDS: '120' }); await up(RES_URL);
      await until(() => verify(capsule()), null);
    }
    const old = capsule(one, acme.instruction(), { ttlSeconds: seconds, now: Date.now() - seconds * 1000 + 700 });
    const before = await verify(old);
    await sleep(750);
    ttl.push([seconds, yes(before), no(await verify(old), 'EXECUTION_EXPIRED')]);
  }
  check('lifetime', '30, 60 and 120 s capsules work until, and not after, their last second', ttl.every(([, a, b]) => a && b), JSON.stringify(ttl));
  await stop('resolver'); start('resolver', RES, 'src/index.js', resEnv); await up(RES_URL);
  await until(() => verify(capsule()), null);

  // ── Verification overhead, and who is asked ──
  await sleep(300);
  link.requests.clear();
  const lat = { scope_verify_baseline: [], execution_verify: [], execution_reserve: [], execution_commit: [], whole_flow: [] };
  const timed = async (k, fn) => { const t = performance.now(); const r = await fn(); if (r.status !== 200 || (k !== 'scope_verify_baseline' && !yes(r))) throw new Error(`bench ${k}: ${show(r)}`); return performance.now() - t; };
  for (let i = -50; i < 1000; i += 1) {
    const e = capsule(); const rid = uuid();
    const row = {
      scope_verify_baseline: await timed('scope_verify_baseline', () => call('POST', `${RES_URL}/v1/resolve/scope/verify`, { agent_id: one.a.agentId, version: 1, content_digest: one.scope.contentDigest.value, transaction: acme.transaction() }, PK.acme)),
      execution_verify: await timed('v', () => verify(e)), execution_reserve: await timed('r', () => reserve(e, rid)), execution_commit: await timed('c', () => commit(e, rid)),
    };
    row.whole_flow = row.execution_verify + row.execution_reserve + row.execution_commit;
    if (i >= 0) for (const k of Object.keys(lat)) lat[k].push(row[k]);
  }
  results.measurements.http_ms = Object.fromEntries(Object.entries(lat).map(([k, a]) => [k, stats(a)]));
  const paths = [...link.requests.keys()];
  check('latency', 'over 1,050 payments the resolver asked the Registrar for nothing but the lifecycle feed', paths.every((p) => p === '/v1/lifecycle/events' || /lifecycle/.test(p)), paths.join(' ') || 'no request');

  // ── Governance ──
  const intruder = await reg('principal/suspension', { reason_code: 'x_attack', principalId: P.acme, owner_slug: 'acme' }, 'rival');
  const anon = await call('POST', `${REG_URL}/v1/registrations/principal/suspension`, { reason_code: 'x_attack' });
  const foreignKey = await reg(`principal/keys/${acme.keys.rep.keyId}/revoke`, acme.keyRevocation(acme.keys.rep.keyId), 'rival');
  const unsignedRevocation = await reg(`principal/keys/${acme.keys.rep.keyId}/revoke`, acme.keyRevocation(acme.keys.rep.keyId, { signer: acme.keys.agent }));
  check('governance', 'nobody can suspend another principal or revoke its credentials', intruder.body.principalId === P.rival && anon.status === 401 && foreignKey.status === 403 && unsignedRevocation.status === 403 && yes(await verify(capsule())), show(anon, foreignKey, unsignedRevocation));

  const two = await agentWithScope('02', newKey('agent-key-0002'));
  const three = await agentWithScope('03', newKey('agent-key-0003'));
  const held = capsule(); const heldId = uuid();
  await reserve(held, heldId);
  const [suspended] = [await reg('principal/suspension', { reason_code: 'security_hold' })];
  const [d1, ms] = await until(() => verify(capsule(two)), 'PRINCIPAL_NOT_ACTIVE');
  results.measurements.suspension_to_denial_ms = ms;
  const all = [d1, await verify(capsule(one)), await verify(capsule(three)), await commit(held, heldId)];
  const [nodeStates] = await regPool.query("SELECT DISTINCT state FROM nodes WHERE owner_id = (SELECT owner_id FROM owners WHERE owner_slug = 'acme')");
  check('governance', 'suspending the principal disables every scope and an open reservation; no Node was revoked', suspended.status === 200 && all.every((r) => no(r, 'PRINCIPAL_NOT_ACTIVE')) && nodeStates.map((n) => n.state).join() === 'Active', `${show(...all)} ${ms} ms`);
  await stop('resolver'); start('resolver', RES, 'src/index.js', resEnv); await up(RES_URL);
  await sleep(1500);
  check('governance', 'a restarted resolver still refuses', no(await verify(capsule(two)), 'PRINCIPAL_NOT_ACTIVE'));
  const cli = await principalCli('--reinstate');
  await sleep(100);
  const [revived, renewed] = [await commit(held, heldId), await verify(capsule(two))];
  check('governance', 'reinstated by the operator CLI: scopes work again, a capsule signed before the suspension does not', /delivered/.test(cli) && no(revived, 'AUTHORITY_CHANGED_SINCE_ISSUE') && yes(renewed), show(revived, renewed));

  const kr = await reg(`principal/keys/${acme.keys.rep.keyId}/revoke`, acme.keyRevocation(acme.keys.rep.keyId));
  const late = await publish(acme.publication(two.a, { previous: two.scope }));
  check('governance', 'revoked approval credential: no new delegation; scopes it approved earlier stand', kr.status === 200 && reasonOf(late) === 'DELEGATION_UNAUTHORIZED' && yes(await verify(capsule(two))), show(kr, late));
  const history = await call('GET', `${REG_URL}/v1/registrations/principal/governance`, null, K.acme);
  const events = history.body.events.map((e) => e.eventType);
  check('governance', 'the history shows registration, suspension, reinstatement and credential revocation', events.filter((e) => e === 'PRINCIPAL_STATE').length === 3 && events.includes('APPROVAL_KEY_REVOKED') && Boolean(history.body.approvalKeys[0].revokedAt), events.join(' '));

  // ── Agent, Node and scope ──
  await call('POST', `${RES_URL}/v1/publish/revoke-capsule`, { capsule_uri: three.b.capsule.capsule_uri, reason: 'synthetic' }, PK.acme);
  const s3 = await verify(capsule(three));
  const s1 = await verify(rogue((e) => { e.scope.version = 2; }));
  const staleScope = await agentScopeSuperseded();
  check('refused', 'revoked, superseded and unknown scope versions', no(s3, 'SCOPE_REVOKED') && no(staleScope, 'SCOPE_SUPERSEDED') && no(s1, 'SCOPE_VERSION_UNKNOWN'), show(s3, staleScope, s1));
  /** Needs a delegation signed by a live key, so it registers a second principal. */
  async function agentScopeSuperseded() {
    const rivalOwner = createAcme({ principalId: P.rival });
    await principalCliFor('rival', '--reinstate');
    await run(RES, ['scripts/trusted-fi-key.js', '--add', '--fi', FI.partyId, '--key-id', `${rivalOwner.keys.fi.keyId}-r`, `--public-x=${rivalOwner.keys.fi.jwk.x}`, '--environment', 'synthetic', '--label', 'anr006-e2e-2'], resEnv);
    rivalOwner.keys.fi.keyId += '-r';
    const pr = await reg('principal', rivalOwner.principalRequest(), 'rival');
    const ar = await reg('agents', rivalOwner.agentRequest(), 'rival');
    if (pr.status !== 201 || ar.status !== 201) throw new Error(`second principal: ${show(pr, ar)}`);
    await call('POST', `${RES_URL}/v1/publish/node-request`, { node_id: ar.body.record.nodeId, publisher: 'synthetic-rival-publisher', domain: 'rival.invalid' }, PK.rival);
    const b1 = rivalOwner.publication(ar.body.record);
    const b2 = rivalOwner.publication(ar.body.record, { previous: b1.capsule.data });
    const e1 = rivalOwner.executionCapsule(b1.capsule.data, undefined, { ledgerId });
    for (const [p, b] of [['capsule', b1], ['capsule-version', b2]]) { const r = await call('POST', `${RES_URL}/v1/publish/${p}`, b, PK.rival); if (r.status !== 201) throw new Error(`second scope: ${show(r)}`); }
    return verify(e1, e1.transaction, 'rival');
  }
  function principalCliFor(slug, ...args) { return run(REG, ['scripts/principal.js', ...args, '--owner-slug', slug, '--reason-code', 'synthetic_review', '--operator', 'e2e-operator'], regEnv); }
  const rv = await call('POST', `${REG_URL}/nodes/${two.a.nodeId}/state`, { state: 'Revoked', reason_code: 'agent_compromised' }, K.acme);
  const [dn, nodeMs] = await until(() => verify(capsule(two)), 'LIFECYCLE_REVOKED');
  results.measurements.node_revocation_to_denial_ms = nodeMs;
  check('refused', 'revoked agent and Node', rv.status === 200 && no(dn, 'LIFECYCLE_REVOKED'), `${show(dn)} ${nodeMs} ms`);

  // ── Registrar unreachable ──
  const open = capsule(); const openId = uuid();
  await sleep(1100);
  await reserve(open, openId);
  link.set('refuse');
  await stop('registrar');
  const offline = await verify(capsule());
  check('stale', 'with the Registrar gone, verification still answers from local state', yes(offline), show(offline));
  const [st, staleMs] = await until(() => verify(capsule()), 'LIFECYCLE_STALE');
  const stCommit = await commit(open, openId);
  check('stale', 'once lifecycle evidence is stale: verification and commit fail closed', no(st, 'LIFECYCLE_STALE') && no(stCommit, 'LIFECYCLE_STALE'), `${show(st, stCommit)} after ${staleMs} ms`);
  start('registrar', REG, 'src/server.js', regEnv);
  await up(REG_URL);
  link.set('open');
  const [, backMs] = await until(() => verify(capsule()), null);
  check('stale', 'and work again when the feed is current', yes(await verify(capsule())), `${backMs} ms`);

  const [[left]] = await resPool.query("SELECT COUNT(*) n FROM execution_authorizations a WHERE a.state = 'committed' AND (SELECT COUNT(*) FROM execution_events e WHERE e.eac_id = a.eac_id AND e.new_state = 'committed') <> 1");
  check('evidence', 'every committed authorization has exactly one commit event', Number(left.n) === 0);
  const logs = ['registrar', 'resolver'].map((n) => fs.readFileSync(path.join(OUT, `${n}.log`), 'utf8')).join('');
  check('evidence', 'no credential, secret or signature reached a log', ![SECRET, ...Object.values(K), ...Object.values(PK), eac.agentSignature.value].some((s) => logs.includes(s)));
}

for (const n of ['registrar', 'resolver']) fs.rmSync(path.join(OUT, `${n}.log`), { force: true });
main()
  .catch((e) => { console.error('HARNESS ERROR', e.stack || e.message); results.error = e.message; })
  .finally(async () => {
    await stopAll();
    if (link) await link.close();
    for (const p of [regPool, resPool]) if (p) await p.end().catch(() => {});
    if (admin) { for (const d of [REG_DB, RES_DB]) await admin.query(`DROP DATABASE IF EXISTS \`${d}\``); await admin.end(); }
    const failed = results.checks.filter((c) => !c.ok).length;
    console.log(`\n${results.checks.length - failed}/${results.checks.length} checks passed\n${JSON.stringify(results.measurements, null, 2)}`);
    fs.writeFileSync(path.join(OUT, 'execution-e2e-results.json'), `${JSON.stringify(results, null, 2)}\n`);
    process.exit(failed || results.error ? 1 : 0);
  });
