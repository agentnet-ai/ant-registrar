// ANR-005 closeout verification against the REAL local dev databases
// (ant_registrar / ant_resolver on loopback), after migrations 008 and 016.
//
// SYNTHETIC; no payment is initiated. Registrations and scopes are append-only,
// so every run leaves permanent rows. They all belong to one new owner per run,
// synthetic-acme-anr005-<tag>, never to an existing one. At the end its keys,
// its FI key and its agents' Nodes are revoked and the owner is suspended.
// Existing rows are not modified. Secrets come from the git-ignored .env files
// and are never printed.
//
// Run: node e2e/registration/dev-closeout-verify.js   (dev servers stopped)
'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const REG = path.resolve(__dirname, '..', '..');
const RES = process.env.ANR_RESOLVER_DIR || path.resolve(REG, '..', '..', 'ant-resolver-public');
const OUT = process.env.ANR_E2E_OUT || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const E = require(`${REG}/node_modules/dotenv`).parse(fs.readFileSync(`${REG}/.env`));
if (!['localhost', '127.0.0.1', '::1'].includes(E.DB_HOST) || E.DB_NAME !== 'ant_registrar') throw new Error('loopback dev database only');
const mysql = require(`${REG}/node_modules/mysql2/promise`);
const { createAcme, newKey, usd, FI } = require(`${REG}/src/mvrs/syntheticAcme`);
const REG_URL = 'http://127.0.0.1:4002';
const RES_URL = 'http://127.0.0.1:5175';
const SLUG = `synthetic-acme-anr005-${crypto.randomBytes(3).toString('hex')}`;
const LABEL = 'SYNTHETIC anr005 closeout (revoked after verification)';

const regEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
const resEnv = {
  ...regEnv, DATABASE_URL: '', DB_HOST: '127.0.0.1', DB_PORT: '3306', DB_USER: E.DB_USER, DB_PASSWORD: E.DB_PASSWORD, DB_NAME: 'ant_resolver', DB_SSL: 'false',
  NODE_ENV: 'development', APP_ENV: 'development', REDIS_ENABLED: 'false', REDIS_REQUIRED: 'false', RESOLVER_VERIFY_IDENTITY: 'true',
};
const results = { synthetic: true, payment_initiated: false, owner_slug: SLUG, checks: [], observations: {}, added: {} };
const check = (name, ok, detail = '') => { results.checks.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = {};
function start(name, cwd, entry, env) { const log = fs.openSync(path.join(OUT, `dev-${name}.log`), 'w'); procs[name] = spawn(process.execPath, [entry], { cwd, env, stdio: ['ignore', log, log] }); }
async function stop(n) { const p = procs[n]; delete procs[n]; if (p.exitCode !== null) return; p.kill('SIGTERM'); await Promise.race([new Promise((r) => p.once('exit', r)), sleep(3000)]); }
async function up(url) { for (let i = 0; i < 200; i += 1) { try { if ((await fetch(`${url}/health`)).status < 500) return; } catch { /* not yet */ } await sleep(50); } throw new Error(`no answer: ${url}`); }
const cli = (args) => new Promise((ok, no) => execFile(process.execPath, args, { cwd: RES, env: resEnv }, (x, o, er) => (x ? no(new Error(String(er || o).slice(-300))) : ok(o))));
async function call(method, url, body, key) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, text, body: JSON.parse(text) };
}
const codeOf = (r) => (r.body.error && r.body.error.code) || r.body.code || null;
const show = (...rs) => rs.map((r) => `${r.status}${codeOf(r) ? `:${codeOf(r)}` : ''}`).join(' ');
async function until(fn, ms = 5000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(20); } return false; }

async function main() {
  const pool = (database) => mysql.createPool({ host: '127.0.0.1', port: 3306, user: E.DB_USER, password: E.DB_PASSWORD, database, connectionLimit: 3 });
  const reg = pool('ant_registrar'); const res = pool('ant_resolver');
  const regKeys = require(`${REG}/src/services/registrarKeyService`);
  const pubKeys = require(`${RES}/src/services/publisherKeyService`);
  const rq = (s, p) => reg.query(s, p); const pq = (s, p) => res.query(s, p);
  // ANR-005 evidence, kept as it was. It suspends by SQL, which migration 009 refuses.
  if ((await rq("SHOW COLUMNS FROM owners LIKE 'principal_version'"))[0].length) { console.error('Not for databases at migration 009 or later: use e2e/execution/harness.js'); process.exit(2); }
  let rk; let pk; let acme; const nodes = [];
  try {
    for (const [n, u] of [['registrar', REG_URL], ['resolver', RES_URL]]) {
      let busy = true; try { await fetch(`${u}/health`); } catch { busy = false; }
      if (busy) throw new Error(`${n} port is in use; stop the dev servers first`);
    }
    // Operator setup for the synthetic owner.
    await rq("INSERT INTO owners (owner_slug, display_name) VALUES (?, 'SYNTHETIC Acme Purchasing LLC (ANR-005 closeout)')", [SLUG]);
    const [[owner]] = await rq('SELECT owner_id, owner_principal_id p FROM owners WHERE owner_slug = ?', [SLUG]);
    const [ins] = await pq('INSERT INTO owners (owner_slug) VALUES (?)', [SLUG]);
    rk = await regKeys.issueKey(rq, { ownerSlug: SLUG, label: LABEL });
    pk = await pubKeys.issueKey(pq, { ownerId: ins.insertId, label: LABEL });
    start('registrar', REG, 'src/server.js', regEnv); start('resolver', RES, 'src/index.js', resEnv);
    await Promise.all([up(REG_URL), up(RES_URL)]);
    await cli(['scripts/owner-principal.js', '--bind', '--owner-id', String(ins.insertId), '--registrar-owner-slug', SLUG]);

    acme = createAcme({ principalId: owner.p });
    await cli(['scripts/trusted-fi-key.js', '--add', '--fi', FI.partyId, '--key-id', acme.keys.fi.keyId, `--public-x=${acme.keys.fi.jwk.x}`, '--environment', 'synthetic', '--label', LABEL]);
    const P = (p, b) => call('POST', REG_URL + p, b, rk.credential);
    const V = (p, b, key = pk.credential) => call('POST', RES_URL + p, b, key);
    const resolve = (a, key) => V('/v1/resolve/scope', { agent_id: a.agentId }, key);
    const verify = (a, s, tx) => V('/v1/resolve/scope/verify', { agent_id: a.agentId, version: s.version, content_digest: s.contentDigest.value, transaction: acme.transaction(tx) });

    const pr = await P('/v1/registrations/principal', acme.principalRequest());
    check('principal registered', pr.status === 201 && pr.body.record.environment === 'synthetic', show(pr));
    const newAgent = async (n) => {
      const r = await P('/v1/registrations/agents', acme.agentRequest({ displayName: `Acme Purchasing Agent ${n} (SYNTHETIC)` }, { agentKey: newKey(`agent-key-${n}-${SLUG.slice(-6)}`) }));
      if (r.status !== 201) throw new Error(`agent ${n}: ${show(r)}`);
      const a = r.body.record; nodes.push(a.nodeId);
      const nr = await V('/v1/publish/node-request', { node_id: a.nodeId, publisher: SLUG, domain: `${SLUG}-${n}.invalid` });
      if (nr.status !== 201) throw new Error(`node ${n}: ${show(nr)}`);
      return a;
    };
    const publish = (b) => V(b.supersedes ? '/v1/publish/capsule-version' : '/v1/publish/capsule', b);
    const a1 = await newAgent('01');
    check('agent registered; its Registrar-issued Node is verified and registered by the resolver', a1.nodeId);
    check('lifecycle push reached the dev resolver', await until(async () => (await pq('SELECT 1 FROM registrar_node_lifecycle WHERE node_id = ?', [a1.nodeId]))[0].length === 1));

    const forged = acme.publication(a1);
    forged.evidence.fiPermission = acme.signed(forged.evidence.fiPermission.record, { ...newKey('x-key-00001'), keyId: acme.keys.fi.keyId });
    const [bad1, bad2] = [await publish(forged), await publish(acme.publication(a1, { edit: (s) => { s.limits.perTransaction = usd(750); } }))];
    check('NEGATIVE forged FI evidence and an enlarged limit refused', codeOf(bad1) === 'FI_EVIDENCE_UNTRUSTED' && codeOf(bad2) === 'SCOPE_EXCEEDS_FI_PERMISSION', show(bad1, bad2));
    const b1 = acme.publication(a1); const s1 = b1.capsule.data;
    const p1 = await publish(b1);
    const again = await publish(b1);
    check('scope published; NEGATIVE replay refused', p1.status === 201 && codeOf(again) === 'SCOPE_ALREADY_PUBLISHED', show(p1, again));
    const own = await resolve(a1);
    const [ok, over] = [await verify(a1, s1), await verify(a1, s1, { amount: usd(525) })];
    check('owner resolves the scope; $475 fixture within, $525 outside, neither authorizes payment', own.status === 200 && own.body.scope.limits.perTransaction.amountMinor === 50000 && ok.body.within_scope === true && over.body.reason === 'AMOUNT_EXCEEDS_SCOPE' && ok.body.authorizes_payment === false && over.body.authorizes_payment === false);

    // Privacy: every unauthenticated read that could touch these records.
    const PRIVATE = /amountMinor|perTransaction|synthetic-vendor|synthetic-fi-|synthetic-permission|synthetic-instrument|Pat Synthetic|Purchasing Director|kyb|"signature"|Acme Purchasing Agent/i;
    const get = (u) => call('GET', u);
    const open = {
      'resolve/scope': await resolve(a1, null),
      'resolve/scope/verify': await V('/v1/resolve/scope/verify', { agent_id: a1.agentId, version: 1, content_digest: s1.contentDigest.value, transaction: acme.transaction() }, null),
      'resolve/capsules': await V('/v1/resolve/capsules?envelope=true', { owner_id: ins.insertId, nodeId: a1.nodeId, include_historical: true }, null),
      'resolve/query': await V('/v1/resolve/query?envelope=true', { owner_id: ins.insertId, q: 'vendor', include_historical: true }, null),
      'resolve/node': await V('/v1/resolve/node', { owner_id: ins.insertId, node_id: a1.nodeId }, null),
      'lifecycle/status': await get(`${RES_URL}/v1/lifecycle/status?owner_id=${ins.insertId}&node_id=${a1.nodeId}`),
      'registrar node': await get(`${REG_URL}/v1/nodes/${a1.nodeId}`),
      'registrar audit': await get(`${REG_URL}/nodes/${a1.nodeId}/audit`),
      'registrar agent': await get(`${REG_URL}/v1/registrations/agents/${a1.agentId}`),
      'registrar principal': await get(`${REG_URL}/v1/registrations/principal`),
      'registrar binding': await get(`${REG_URL}/v1/registrations/agents/${a1.agentId}/binding`),
      'registrar owner': await get(`${REG_URL}/v1/owners/principal/${owner.p}`),
    };
    const leaks = Object.entries(open).filter(([, r]) => PRIVATE.test(r.text)).map(([k]) => k);
    check(`no private term in ${Object.keys(open).length} unauthenticated answers`, leaks.length === 0, leaks.join(', ') || Object.entries(open).map(([k, r]) => `${k} ${r.status}`).join(', '));
    check('verify, agent, principal and binding require a credential', ['resolve/scope/verify', 'registrar agent', 'registrar principal', 'registrar binding'].every((k) => open[k].status === 401));

    // Versioning and the three revocation paths, one agent each.
    const b2 = acme.publication(a1, { previous: s1 });
    const p2 = await publish(b2); const old = await verify(a1, s1);
    check('v2 published; NEGATIVE v1 superseded', p2.status === 201 && codeOf(old) === 'SCOPE_SUPERSEDED', show(p2, old));
    const [a2, a3] = [await newAgent('02'), await newAgent('03')];
    const [c2, c3] = [acme.publication(a2), acme.publication(a3)];
    if ((await publish(c2)).status !== 201 || (await publish(c3)).status !== 201) throw new Error('setup of agents 02/03');
    await V('/v1/publish/revoke-capsule', { capsule_uri: c2.capsule.capsule_uri, reason: 'SYNTHETIC principal withdrawal' });
    const r2 = await resolve(a2);
    check('revocation by the principal', codeOf(r2) === 'SCOPE_REVOKED', show(r2));
    await V('/v1/publish/fi-permission-revocation', acme.signed({ ...c3.evidence.fiPermission.record, status: 'revoked' }, acme.keys.fi), null);
    const r3 = await resolve(a3);
    check('withdrawal by the FI', codeOf(r3) === 'FI_PERMISSION_REVOKED', show(r3));
    const anon = await resolve(a3, null);
    check('the public is not told why a scope is unusable', codeOf(anon) === 'SCOPE_NOT_USABLE', show(anon));

    // ANR-006 entry controls: record today's behavior, do not judge it.
    const a4 = await newAgent('04'); const c4 = acme.publication(a4);
    if ((await publish(c4)).status !== 201) throw new Error('setup of agent 04');
    await rq("UPDATE owners SET status = 'suspended' WHERE owner_id = ? AND owner_slug = ?", [owner.owner_id, SLUG]);
    await sleep(500);
    const susp = await verify(a4, c4.capsule.data);
    const suspPub = await publish(acme.publication(a4, { previous: c4.capsule.data }));
    const suspRevoke = await P(`/nodes/${a4.nodeId}/state`, { state: 'Revoked', reason_code: 'synthetic_closeout' });
    await rq("UPDATE owners SET status = 'active' WHERE owner_id = ? AND owner_slug = ?", [owner.owner_id, SLUG]);
    await rq("UPDATE registration_keys SET status = 'revoked' WHERE principal_id = ? AND holder_type = 'representative'", [owner.p]);
    const keyAgent = await P('/v1/registrations/agents', acme.agentRequest({}, { agentKey: newKey(`agent-key-05-${SLUG.slice(-6)}`) }));
    results.observations = {
      principal_suspended: { published_scope_still_verifies: susp.body.within_scope === true, new_publication: show(suspPub), node_revocation_with_owner_key: show(suspRevoke) },
      approval_key_revoked_by_sql: { new_agent: show(keyAgent) }, // publication: see harness.js
    };
    console.log(`OBSERVED ${JSON.stringify(results.observations, null, 2)}`);

    const rv = await P(`/nodes/${a1.nodeId}/state`, { state: 'Revoked', reason_code: 'synthetic_closeout' });
    check('agent/Node revocation reaches the scope through the feed', rv.status === 200 && await until(async () => codeOf(await verify(a1, b2.capsule.data)) === 'LIFECYCLE_REVOKED'), show(rv));
    for (const n of nodes.slice(1)) await P(`/nodes/${n}/state`, { state: 'Revoked', reason_code: 'synthetic_closeout' });
    const settled = await until(async () => {
      const [[f]] = await rq(`SELECT (SELECT last_seq FROM ant_registrar.lifecycle_feed_head WHERE id = 1) h, (SELECT delivered_seq FROM ant_registrar.lifecycle_subscriptions WHERE name = 'resolver-public-dev') d,
        (SELECT applied_seq FROM ant_resolver.registrar_lifecycle_sync WHERE id = 1) a`);
      results.cursors = f; return Number(f.h) === Number(f.d) && Number(f.h) === Number(f.a);
    }, 20000);
    check('subscription settled: head = delivered = applied', settled, JSON.stringify(results.cursors));
    const logs = ['registrar', 'resolver'].map((n) => fs.readFileSync(path.join(OUT, `dev-${n}.log`), 'utf8')).join('');
    check('no credential or private term in the logs', ![rk.credential, pk.credential, ...Object.values(E).filter((v) => v.length >= 16)].some((s) => logs.includes(s)) && !/amountMinor|Pat Synthetic|"signature"/.test(logs));
  } finally {
    // Retire everything this run created.
    const done = [];
    const attempt = async (n, f) => { try { await f(); done.push(n); } catch (e) { console.error(`CLEANUP FAILED ${n}: ${e.code || e.message}`); results.cleanup_failed = true; } };
    for (const n of Object.keys(procs)) await stop(n);
    if (rk) await attempt('registrar key', () => regKeys.revokeKey(rq, rk.keyId));
    if (pk) await attempt('publisher key', () => pubKeys.revokeKey(pq, pk.keyId));
    if (acme) await attempt('FI key', () => pq("UPDATE trusted_fi_keys SET status = 'revoked' WHERE key_id = ?", [acme.keys.fi.keyId]));
    if (rk) await attempt('owner suspended', () => rq("UPDATE owners SET status = 'suspended' WHERE owner_slug = ?", [SLUG]));
    results.added = { nodes, retired: done };
    await Promise.all([reg.end(), res.end()]);
    const failed = results.checks.filter((c) => !c.ok).length;
    fs.writeFileSync(path.join(OUT, 'dev-closeout-results.json'), `${JSON.stringify(results, null, 2)}\n`);
    console.log(`${results.checks.length - failed}/${results.checks.length} checks passed; owner ${SLUG}; ${nodes.length} Nodes; retired: ${done.join(', ')}`);
    if (failed || results.cleanup_failed) process.exitCode = 1;
  }
}
main().then(() => process.exit()).catch((e) => { console.error('DEV CLOSEOUT ERROR', e.stack || e.message); process.exit(1); });
