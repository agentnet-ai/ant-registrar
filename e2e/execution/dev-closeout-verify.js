// ANR-006 closeout verification against the REAL local dev databases
// (ant_registrar / ant_resolver on loopback), after migrations 009 and 017.
//
// SYNTHETIC; no FI is contacted and no payment is initiated. Registrations,
// scopes and execution history are append-only, so every run leaves permanent
// rows. They all belong to one new owner per run, synthetic-acme-anr006-<tag>,
// whose keys, FI key and Nodes are revoked and which is retired at the end.
// Existing owners, agents and scopes are given nothing and are not republished.
// Secrets come from the git-ignored .env files and are never printed.
//
// Run: node e2e/execution/dev-closeout-verify.js   (dev servers stopped)
'use strict';

const fs = require('fs');
const path = require('path');
const { REG, RES, OUT, DB, mysql, crypto, sleep, run, call, up, start, stop, stopAll } = require('./lib');
const { createAcme, newKey, usd, FI, VENDOR_A } = require(`${REG}/src/mvrs/syntheticAcme`);
const ex = require(`${REG}/src/mvrs/executionAuthority`);
const mvrs = require(`${REG}/src/mvrs`);

if (process.env.DB_NAME !== 'ant_registrar') throw new Error('dev database only');
const REG_URL = 'http://127.0.0.1:4002';
const RES_URL = 'http://127.0.0.1:5175';
const SLUG = `synthetic-acme-anr006-${crypto.randomBytes(3).toString('hex')}`;
const LABEL = 'SYNTHETIC anr006 closeout (revoked after verification)';
const regEnv = { PATH: process.env.PATH, HOME: process.env.HOME }; // the servers read their own .env
const resEnv = {
  ...regEnv, DATABASE_URL: '', DB_HOST: DB.host, DB_PORT: String(DB.port), DB_USER: DB.user, DB_PASSWORD: DB.password, DB_NAME: 'ant_resolver', DB_SSL: 'false',
  NODE_ENV: 'development', APP_ENV: 'development', REDIS_ENABLED: 'false', REDIS_REQUIRED: 'false', RESOLVER_VERIFY_IDENTITY: 'true',
};

const results = { synthetic: true, payment_initiated: false, fi_decision_obtained: false, owner_slug: SLUG, checks: [], added: {} };
const check = (name, ok, detail = '') => { results.checks.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`); };
const uuid = () => crypto.randomUUID();
const reasonOf = (r) => (r.body.error ? r.body.error.code : r.body.agentnet_verification ? r.body.agentnet_verification.reason : r.body.code) || null;
const show = (...rs) => rs.map((r) => `${r.status}${reasonOf(r) ? `:${reasonOf(r)}` : ''}`).join(' ');
const undecided = (r) => r.body.authorizes_payment === false && r.body.fi_decision.status === 'not_obtained';
const yes = (r) => r.status === 200 && r.body.agentnet_verification.result === 'eligible' && undecided(r);
const no = (r, code) => reasonOf(r) === code && undecided(r);
async function until(fn, ms = 20000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(20); } return false; }

async function main() {
  for (const u of [REG_URL, RES_URL]) {
    let busy = true; try { await fetch(`${u}/health`); } catch { busy = false; }
    if (busy) throw new Error(`${u} is in use; stop the dev servers first`);
  }
  const reg = mysql.createPool({ ...DB, database: 'ant_registrar', connectionLimit: 3 });
  const res = mysql.createPool({ ...DB, database: 'ant_resolver', connectionLimit: 3 });
  const rq = (s, p) => reg.query(s, p); const pq = (s, p) => res.query(s, p);
  const regKeys = require(`${REG}/src/services/registrarKeyService`);
  const pubKeys = require(`${RES}/src/services/publisherKeyService`);
  const principalCli = (mode) => run(REG, ['scripts/principal.js', mode, '--owner-slug', SLUG, '--reason-code', 'synthetic_closeout', '--operator', 'anr006-closeout'], regEnv);
  const settled = () => until(async () => {
    const [[f]] = await rq(`SELECT (SELECT last_seq FROM ant_registrar.lifecycle_feed_head WHERE id = 1) head,
      (SELECT delivered_seq FROM ant_registrar.lifecycle_subscriptions WHERE name = 'resolver-public-dev') delivered,
      (SELECT applied_seq FROM ant_resolver.registrar_lifecycle_sync WHERE id = 1) applied`);
    results.cursors = f; return Number(f.head) === Number(f.delivered) && Number(f.head) === Number(f.applied);
  });
  const startResolver = async () => { start('dev-resolver', RES, 'src/index.js', resEnv); await up(RES_URL); };

  let rk; let pk; let acme; let retired = false; const nodes = [];
  try {
    // ── Synchronization of what was already there ──
    const [older] = await rq('SELECT owner_principal_id p, status FROM owners');
    const [olderScopes] = await pq('SELECT id, agent_id, scope_capsule_id, version, content_digest FROM scope_publications ORDER BY id');
    start('dev-registrar', REG, 'src/server.js', regEnv); await up(REG_URL);
    await startResolver();
    check('sync: head = delivered = applied after the migrations', await settled(), JSON.stringify(results.cursors));
    const [mirror] = await pq("SELECT node_id, lifecycle_state FROM registrar_node_lifecycle WHERE node_id IN (?)", [older.map((o) => o.p)]);
    const want = { active: 'Active', suspended: 'Inactive', retired: 'Retired' };
    check('sync: every existing principal is mirrored with its own status', older.every((o) => mirror.some((m) => m.node_id === o.p && m.lifecycle_state === want[o.status])), older.map((o) => o.status).join(' '));

    // ── A new synthetic owner ──
    await rq("INSERT INTO owners (owner_slug, display_name) VALUES (?, 'SYNTHETIC Acme Purchasing LLC (ANR-006 closeout)')", [SLUG]);
    const [[owner]] = await rq('SELECT owner_id, owner_principal_id p FROM owners WHERE owner_slug = ?', [SLUG]);
    const [ins] = await pq('INSERT INTO owners (owner_slug) VALUES (?)', [SLUG]);
    rk = await regKeys.issueKey(rq, { ownerSlug: SLUG, label: LABEL });
    pk = await pubKeys.issueKey(pq, { ownerId: ins.insertId, label: LABEL });
    await run(RES, ['scripts/owner-principal.js', '--bind', '--owner-id', String(ins.insertId), '--registrar-owner-slug', SLUG], resEnv);
    acme = createAcme({ principalId: owner.p });
    await run(RES, ['scripts/trusted-fi-key.js', '--add', '--fi', FI.partyId, '--key-id', acme.keys.fi.keyId, `--public-x=${acme.keys.fi.jwk.x}`, '--environment', 'synthetic', '--label', LABEL], resEnv);
    const P = (p, b) => call('POST', `${REG_URL}${p}`, b, rk.credential);
    const V = (p, b) => call('POST', `${RES_URL}${p}`, b, pk.credential);
    const publish = (b) => V(`/v1/publish/${b.supersedes ? 'capsule-version' : 'capsule'}`, b);
    const verify = (eac, transaction = eac.transaction) => V('/v1/execution/verify', { execution_capsule: eac, transaction });
    const reserve = (eac, id) => V('/v1/execution/reserve', { execution_capsule: eac, transaction: eac.transaction, reservation_id: id });
    const commit = (eac, id) => V('/v1/execution/commit', { eac_id: eac.eacId, reservation_id: id, transaction: eac.transaction });
    const refused = async (make, code) => { let r; const ok = await until(async () => { r = await verify(make()); return no(r, code); }, 8000); return [ok, r]; };

    const pr = await P('/v1/registrations/principal', acme.principalRequest());
    if (pr.status !== 201) throw new Error(`principal: ${show(pr)}`);
    const agent = async (n) => {
      const key = newKey(`agent-key-${n}-${SLUG.slice(-6)}`);
      const r = await P('/v1/registrations/agents', acme.agentRequest({ displayName: `Acme Purchasing Agent ${n} (SYNTHETIC)` }, { agentKey: key }));
      if (r.status !== 201) throw new Error(`agent ${n}: ${show(r)}`);
      const a = r.body.record; nodes.push(a.nodeId);
      const nr = await V('/v1/publish/node-request', { node_id: a.nodeId, publisher: SLUG, domain: `${SLUG}-${n}.invalid` });
      const b = acme.publication(a); const p = await publish(b);
      if (nr.status !== 201 || p.status !== 201) throw new Error(`scope ${n}: ${show(nr, p)}`);
      return { a, b, key, scope: b.capsule.data };
    };
    const [one, two, three] = [await agent('01'), await agent('02'), await agent('03')];
    const ledgerId = (await call('GET', `${RES_URL}/v1/execution/ledger`, null, pk.credential)).body.ledger_id;
    const capsule = (x = one, tx = acme.instruction(), o = {}) => ex.issueExecutionCapsule({ ledgerId, scope: x.scope, transaction: tx, agentKey: x.key, ...o });
    const oversized = () => { const { agentSignature, ...e } = JSON.parse(JSON.stringify(capsule())); e.transaction.amount = usd(525); e.transactionDigest = mvrs.transactionDigest(e.transaction); return ex.signExecutionCapsule(e, one.key); };

    // ── Eligibility for one transaction ──
    const eac = capsule(); const id = uuid();
    const flow = [await verify(eac), await reserve(eac, id), await commit(eac, id)];
    check('eligible: $475 to Synthetic Vendor B verified, reserved and consumed; the FI has decided nothing', flow.every(yes) && !flow[2].body.execution.repeated, show(...flow));
    const [big, swapped, late] = [await verify(oversized()), await verify(capsule(), { ...eac.transaction, counterparty: VENDOR_A }), await verify(capsule(one, acme.instruction(), { now: Date.now() - 60001 }))];
    check('refused: $525, a changed beneficiary, an expired capsule', no(big, 'AMOUNT_EXCEEDS_SCOPE') && no(swapped, 'TRANSACTION_MISMATCH') && no(late, 'EXECUTION_EXPIRED'), show(big, swapped, late));

    // ── Replay ──
    const shared = capsule(); const ids = Array.from({ length: 20 }, uuid);
    const won = [await Promise.all(ids.map((i) => reserve(shared, i))), await Promise.all(ids.map((i) => commit(shared, i)))].map((a) => a.filter((r) => r.status === 200).length);
    check('replay: 20 concurrent attempts, one reservation and one commit', won.join() === '1,1', won.join(' and '));
    await stop('dev-resolver'); await startResolver();
    const replays = [await verify(eac), await reserve(eac, uuid()), await reserve(capsule(one, eac.transaction), uuid())];
    check('replay: still refused after a resolver restart, also by a new capsule for the same payment', no(replays[0], 'EXECUTION_ALREADY_COMMITTED') && no(replays[1], 'EXECUTION_ALREADY_COMMITTED') && no(replays[2], 'TRANSACTION_ALREADY_COMMITTED'), show(...replays));

    // ── Scope validity ──
    const old = capsule(two); const b2 = acme.publication(two.a, { previous: two.scope });
    const p2 = await publish(b2); two.scope = b2.capsule.data;
    const [superseded, current] = [await verify(old), await verify(capsule(two))];
    await V('/v1/publish/revoke-capsule', { capsule_uri: three.b.capsule.capsule_uri, reason: 'SYNTHETIC closeout' });
    const gone = await verify(capsule(three));
    check('scope: the current version works; superseded and revoked versions are refused', p2.status === 201 && yes(current) && no(superseded, 'SCOPE_SUPERSEDED') && no(gone, 'SCOPE_REVOKED'), show(current, superseded, gone));

    // ── Principal suspension ──
    const held = capsule(); const heldId = uuid(); await reserve(held, heldId);
    const susp = await P('/v1/registrations/principal/suspension', { reason_code: 'synthetic_closeout' });
    const [d1] = await refused(() => capsule(one), 'PRINCIPAL_NOT_ACTIVE');
    const denied = [await verify(capsule(two)), await commit(held, heldId)];
    check('suspension: every scope and the open reservation are refused; no Node changed', susp.status === 200 && d1 && denied.every((r) => no(r, 'PRINCIPAL_NOT_ACTIVE'))
      && (await rq('SELECT DISTINCT state FROM nodes WHERE owner_id = ?', [owner.owner_id]))[0].map((n) => n.state).join() === 'Active', show(...denied));
    await principalCli('--reinstate');
    const back = await until(async () => yes(await verify(capsule(one))), 8000); const stale = await commit(held, heldId);
    check('reinstatement by the operator: scopes work again, the earlier capsule does not', back && no(stale, 'AUTHORITY_CHANGED_SINCE_ISSUE'), show(stale));
    await stop('dev-resolver');
    await principalCli('--suspend'); await startResolver();
    const [caught] = await refused(() => capsule(one), 'PRINCIPAL_NOT_ACTIVE');
    check('sync: a suspension made while the resolver was down is applied when it returns', caught && await settled());
    await principalCli('--reinstate'); await until(async () => yes(await verify(capsule(one))), 8000);

    // ── Representative credential ──
    const rep = acme.keys.rep.keyId;
    const badRevoke = await P(`/v1/registrations/principal/keys/${rep}/revoke`, acme.keyRevocation(rep, { signer: acme.keys.agent }));
    const revoke = await P(`/v1/registrations/principal/keys/${rep}/revoke`, acme.keyRevocation(rep));
    const newScope = await publish(acme.publication(one.a, { previous: one.scope }));
    const newAgent = await P('/v1/registrations/agents', acme.agentRequest({}, { agentKey: newKey(`agent-key-04-${SLUG.slice(-6)}`) }));
    const stands = await verify(capsule(one));
    check('representative key: revoked only with an approval signature; approves nothing new; earlier scopes stand', badRevoke.status === 403 && revoke.status === 200 && newScope.status >= 400 && newAgent.status === 403 && yes(stands), show(badRevoke, revoke, newScope, newAgent, stands));

    // ── Existing records got nothing ──
    const [nowScopes] = await pq('SELECT id, agent_id, scope_capsule_id, version, content_digest FROM scope_publications WHERE id <= ? ORDER BY id', [olderScopes.length ? olderScopes.at(-1).id : 0]);
    const oldAgents = [...new Set(olderScopes.map((s) => s.agent_id))];
    const [[given]] = await pq('SELECT COUNT(*) n FROM agent_execution_keys WHERE agent_id IN (?)', [oldAgents.length ? oldAgents : ['-']]);
    const [[fresh]] = await pq('SELECT COUNT(*) n FROM scope_publications WHERE agent_id IN (?)', [oldAgents.length ? oldAgents : ['-']]);
    const open = await Promise.all(oldAgents.map((a) => call('POST', `${RES_URL}/v1/resolve/scope`, { agent_id: a })));
    check('existing scopes: unchanged, not republished, no execution key, not usable', JSON.stringify(nowScopes) === JSON.stringify(olderScopes) && Number(fresh.n) === olderScopes.length && Number(given.n) === 0 && open.every((r) => r.status >= 400), `${olderScopes.length} scopes, ${oldAgents.length} agents: ${show(...open)}`);

    // ── Withdraw everything this run created, then settle ──
    const rv = []; for (const n of nodes) rv.push(await P(`/nodes/${n}/state`, { state: 'Revoked', reason_code: 'synthetic_closeout' }));
    await principalCli('--retire'); retired = true;
    const end = await until(async () => { const r = await verify(capsule(one)); return ['LIFECYCLE_REVOKED', 'PRINCIPAL_NOT_ACTIVE'].includes(reasonOf(r)); }, 8000);
    check('withdrawn: Nodes revoked, principal retired, nothing verifies', rv.every((r) => r.status === 200) && end, show(...rv));
    check('sync: settled at the end', await settled(), JSON.stringify(results.cursors));
    const [[odd]] = await pq("SELECT COUNT(*) n FROM execution_authorizations a WHERE a.state = 'committed' AND (SELECT COUNT(*) FROM execution_events e WHERE e.eac_id = a.eac_id AND e.new_state = 'committed') <> 1");
    const logs = ['dev-registrar', 'dev-resolver'].map((n) => fs.readFileSync(path.join(OUT, `${n}.log`), 'utf8')).join('');
    const secrets = [rk.credential, pk.credential, eac.agentSignature.value, DB.password, process.env.LIFECYCLE_SECRET_RESOLVER_PUBLIC_DEV].filter((s) => s && s.length >= 8);
    check('evidence: one commit event per commit; no credential or signature in the logs', Number(odd.n) === 0 && !secrets.some((s) => logs.includes(s)));
  } finally {
    const done = [];
    const attempt = async (n, f) => { try { await f(); done.push(n); } catch (e) { console.error(`CLEANUP FAILED ${n}: ${e.code || e.message}`); results.cleanup_failed = true; } };
    if (rk && !retired) await attempt('principal retired', () => principalCli('--retire'));
    else if (retired) done.push('principal retired');
    await stopAll();
    if (rk) await attempt('registrar key', () => regKeys.revokeKey(rq, rk.keyId));
    if (pk) await attempt('publisher key', () => pubKeys.revokeKey(pq, pk.keyId));
    if (acme) await attempt('FI key', () => pq("UPDATE trusted_fi_keys SET status = 'revoked' WHERE key_id = ?", [acme.keys.fi.keyId]));
    results.added = { nodes, withdrawn: done };
    await Promise.all([reg.end(), res.end()]);
    const failed = results.checks.filter((c) => !c.ok).length;
    fs.writeFileSync(path.join(OUT, 'dev-closeout-results.json'), `${JSON.stringify(results, null, 2)}\n`);
    console.log(`${results.checks.length - failed}/${results.checks.length} checks passed; owner ${SLUG}; ${nodes.length} Nodes; withdrawn: ${done.join(', ')}`);
    if (failed || results.cleanup_failed) process.exitCode = 1;
  }
}
for (const n of ['dev-registrar', 'dev-resolver']) fs.rmSync(path.join(OUT, `${n}.log`), { force: true });
main().then(() => process.exit()).catch((e) => { console.error('DEV CLOSEOUT ERROR', e.stack || e.message); process.exit(1); });
