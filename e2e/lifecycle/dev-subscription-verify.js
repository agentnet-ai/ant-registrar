// Dev subscription verification against the REAL local dev databases
// (ant_registrar / ant_resolver on loopback). Adds only clearly labeled smoke
// records: one smoke registrar key (revoked at the end), one smoke node
// (ends Revoked) and its resolver node + capsule row. Nothing existing is
// modified. Secrets are read from the git-ignored .env files and never printed.
'use strict';
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');
const { performance } = require('perf_hooks');

// Run: node e2e/lifecycle/dev-subscription-verify.js (after the setup in
// docs/LIFECYCLE_CONTRACT.md "Local development subscription"; dev servers stopped).
const REG = path.resolve(__dirname, '..', '..');
const RES = process.env.ANR_RESOLVER_DIR || path.resolve(REG, '..', '..', 'ant-resolver-public');
const OUT = process.env.ANR_E2E_OUT || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const regEnvFile = require(`${REG}/node_modules/dotenv`).parse(fs.readFileSync(`${REG}/.env`));
const mysql = require(`${REG}/node_modules/mysql2/promise`);
if (!['localhost', '127.0.0.1', '::1'].includes(regEnvFile.DB_HOST)) throw new Error('loopback only');
const REG_URL = 'http://127.0.0.1:4002';
const RES_URL = 'http://127.0.0.1:5175';
const SUB = 'resolver-public-dev';

// Registrar: its own .env only. Resolver: its own .env (lifecycle settings)
// plus an explicit loopback DB environment.
const regEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
const resEnv = {
  PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: '', DB_HOST: 'localhost', DB_PORT: '3306',
  DB_USER: regEnvFile.DB_USER, DB_PASSWORD: regEnvFile.DB_PASSWORD, DB_NAME: 'ant_resolver', DB_SSL: 'false',
  NODE_ENV: 'development', APP_ENV: 'development', REDIS_ENABLED: 'false', REDIS_REQUIRED: 'false',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { checks: [], measurements: {}, added_records: {} };
const check = (name, ok, detail = '') => { results.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); };
const procs = {};
function start(name, cwd, entry, env) {
  const log = fs.openSync(path.join(OUT, `dev-${name}.log`), 'a');
  procs[name] = spawn(process.execPath, [entry], { cwd, env, stdio: ['ignore', log, log] });
}
async function stop(name) { const p = procs[name]; if (!p) return; delete procs[name]; p.kill('SIGTERM'); await new Promise((r) => { p.once('exit', r); setTimeout(r, 3000); }); }
async function waitHttp(url) { for (let i = 0; i < 200; i += 1) { try { if ((await fetch(url)).status < 500) return; } catch { /* */ } await sleep(50); } throw new Error(`no answer from ${url}`); }
async function json(method, url, body, headers = {}) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const run = (cwd, args, env) => new Promise((res, rej) => execFile(process.execPath, args, { cwd, env }, (e, o, er) => (e ? rej(new Error(String(er || o).slice(-300))) : res(o))));
async function until(fn, ms, every = 20) { const t = performance.now(); while (performance.now() - t < ms) { const v = await fn(); if (v) return performance.now() - t; await sleep(every); } return null; }

async function main() {
  const pool = mysql.createPool({ host: '127.0.0.1', port: 3306, user: regEnvFile.DB_USER, password: regEnvFile.DB_PASSWORD, connectionLimit: 4 });
  const one = async (sql, p) => (await pool.query(sql, p))[0][0];
  const keys = require(`${REG}/src/services/registrarKeyService`);
  const regPool = mysql.createPool({ host: '127.0.0.1', port: 3306, user: regEnvFile.DB_USER, password: regEnvFile.DB_PASSWORD, database: 'ant_registrar', connectionLimit: 2 });
  const regQuery = (sql, p) => regPool.query(sql, p);
  let smokeKey = null;
  try {
    // 1. Start both; resolver reconciles from cursor 0 on start, registrar replays by push.
    start('registrar', REG, 'src/server.js', regEnv); await waitHttp(`${REG_URL}/health`);
    start('resolver', RES, 'src/index.js', resEnv); await waitHttp(`${RES_URL}/health`);
    const head = Number((await one('SELECT last_seq FROM ant_registrar.lifecycle_feed_head WHERE id = 1')).last_seq);
    const caught = await until(async () => Number((await one('SELECT applied_seq FROM ant_resolver.registrar_lifecycle_sync WHERE id = 1')).applied_seq) === head, 20000);
    const mirror = await one('SELECT COUNT(*) n FROM ant_resolver.registrar_node_lifecycle');
    check('initial reconciliation: resolver cursor reached registrar head; mirror populated', caught != null && Number(mirror.n) === head, `head=${head} mirror=${mirror.n} in ${caught && caught.toFixed(0)} ms`);
    const delivered = await until(async () => Number((await one('SELECT delivered_seq FROM ant_registrar.lifecycle_subscriptions WHERE name = ?', [SUB])).delivered_seq) === head, 15000);
    check('registrar push delivery acknowledged through head (persisted delivery cursor)', delivered != null);

    // 2. Bind the dev owner to its canonical Registrar principal.
    await run(RES, ['scripts/owner-principal.js', '--bind', '--owner-id', '1'], resEnv);
    const regP = (await one("SELECT owner_principal_id p FROM ant_registrar.owners WHERE owner_slug = 'ant-worker'")).p;
    const resP = (await one('SELECT registrar_owner_principal_id p FROM ant_resolver.owners WHERE owner_id = 1')).p;
    check('dev owner ant-worker bound to its Registrar principal', regP && regP === resP);

    // 3. Smoke node issued through the registrar, delivered by push.
    smokeKey = await keys.issueKey(regQuery, { ownerSlug: 'ant-worker', label: 'anr003-dev-subscription-smoke (revoked after verification)' });
    const auth = { authorization: `Bearer ${smokeKey.credential}` };
    const issued = await json('POST', `${REG_URL}/nodes`, {}, auth);
    const S = issued.body.nodeId;
    results.added_records.smoke_node_id = S;
    const pushIssue = await until(async () => (await one('SELECT lifecycle_state s FROM ant_resolver.registrar_node_lifecycle WHERE node_id = ?', [S]))?.s === 'Active', 5000, 2);
    check('push: issuance reached the resolver mirror', pushIssue != null && issued.body.ownerPrincipalId === regP, `${pushIssue && pushIssue.toFixed(1)} ms`);
    await pool.query("INSERT INTO ant_resolver.nodes (id, node_uri, domain, owner_slug, owner_id) VALUES (?,?,'anr003-dev-smoke.invalid','ant-worker',1)", [S, `agentnet://node/${S}`]);
    await pool.query(
      `INSERT INTO ant_resolver.capsules (capsule_uri, node_id, owner_id, type, capsule_json, search_text, status, authority_class, is_authoritative, \`rank\`, produced_at, harvested_at)
       VALUES (?,?,1,'doc',?,?,'active','publisher_reference',1,1,NOW(),NOW())`,
      [`agentnet://capsule/anr003-dev-smoke/${S}`, S, JSON.stringify({ 'agentnet:content': { 'agentnet:name': 'anr003devsmoke' }, metadata: { resolvability: { status: 'public', scope: 'global' } } }), 'anr003devsmoke subscription smoke']);
    const caps = async () => { const r = await json('POST', `${RES_URL}/v1/resolve/capsules`, { owner_id: 1, nodeId: S }); return r.status === 200 ? r.body.count : -1; };
    check('smoke node capsule resolves while Active', (await caps()) === 1);

    // 4. Reconciliation: change while the resolver is down; recovered on restart.
    await stop('resolver');
    const t1 = await json('POST', `${REG_URL}/nodes/${S}/state`, { state: 'Inactive', reason_code: 'owner_request' }, auth);
    await sleep(1500);
    const subDown = await one('SELECT attempts, last_error FROM ant_registrar.lifecycle_subscriptions WHERE name = ?', [SUB]);
    start('resolver', RES, 'src/index.js', resEnv); await waitHttp(`${RES_URL}/health`);
    const recon = await until(async () => (await one('SELECT lifecycle_state s FROM ant_resolver.registrar_node_lifecycle WHERE node_id = ?', [S]))?.s === 'Inactive', 20000);
    check('reconciliation: change made while resolver was down recovered after restart', t1.status === 200 && Number(subDown.attempts) > 0 && recon != null,
      `push attempts while down=${subDown.attempts} (${subDown.last_error}); recovered ${recon && recon.toFixed(0)} ms after restart`);
    check('Inactive behavior unchanged: capsule still resolves', (await caps()) === 1);

    // 5. Revocation: push + enforcement.
    const tr = performance.now();
    const rv = await json('POST', `${REG_URL}/nodes/${S}/state`, { state: 'Revoked', reason_code: 'compromised' }, auth);
    const ack = performance.now() - tr;
    const denied = await until(async () => (await caps()) === 0, 5000, 1);
    results.measurements.dev_revocation_ack_to_denied_ms = denied == null ? null : +denied.toFixed(2);
    check('revocation pushed and enforced on the capsule path', rv.status === 200 && denied != null, `${denied && denied.toFixed(1)} ms after registrar response (${ack.toFixed(1)} ms request)`);
    const q = await json('POST', `${RES_URL}/v1/resolve/query`, { owner_id: 1, q: 'anr003devsmoke', limit: 10, include_historical: true });
    check('revoked smoke node absent from query (incl. historical)', q.status === 200 && !(q.body.results || []).some((r) => String(r.capsuleUri || '').includes(S)));
    const stS = (await json('GET', `${RES_URL}/v1/lifecycle/status?owner_id=1&node_id=${S}`)).body;
    check('status: revoked → LIFECYCLE_REVOKED, not discoverable', stS.payment.reason === 'LIFECYCLE_REVOKED' && stS.discovery.resolvable === false);
    const reAct = await json('POST', `${REG_URL}/nodes/${S}/state`, { state: 'Active', reason_code: 'owner_request' }, auth);
    check('registrar refuses reactivation of the revoked node', reAct.status === 409);

    // 6. Payment fail-closed: unknown and stale.
    const known = (await one(`SELECT n.id FROM ant_resolver.nodes n JOIN ant_registrar.nodes r ON r.id = n.id
                              WHERE r.state = 'Active' AND n.owner_id = 1 LIMIT 1`)).id;
    const orphan = (await one('SELECT n.id FROM ant_resolver.nodes n LEFT JOIN ant_registrar.nodes r ON r.id = n.id WHERE r.id IS NULL AND n.owner_id = 1 LIMIT 1')).id;
    const st = async (id) => (await json('GET', `${RES_URL}/v1/lifecycle/status?owner_id=1&node_id=${id}`)).body;
    check('known Active node with current feed → payment authorized', (await st(known)).payment.authorized === true);
    const sO = await st(orphan);
    check('node unknown to the registrar → LIFECYCLE_UNKNOWN (discovery unchanged)', sO.payment.reason === 'LIFECYCLE_UNKNOWN' && sO.discovery.resolvable === true);
    await stop('registrar');
    const ts = performance.now();
    const staled = await until(async () => (await st(known)).payment.reason === 'LIFECYCLE_STALE', 120000, 1000);
    const sK = await st(known);
    check('registrar unreachable past max staleness (60 s) → LIFECYCLE_STALE; discovery unchanged', staled != null && sK.discovery.resolvable === true,
      `stale after ${((performance.now() - ts) / 1000).toFixed(0)} s without registrar`);
    start('registrar', REG, 'src/server.js', regEnv); await waitHttp(`${REG_URL}/health`);
    const back = await until(async () => (await st(known)).payment.authorized === true, 30000, 500);
    check('registrar back → feed current → authorized again', back != null, `${back && (back / 1000).toFixed(1)} s`);

    // 7. Final state.
    const fin = await one(`SELECT (SELECT last_seq FROM ant_registrar.lifecycle_feed_head WHERE id = 1) head,
      (SELECT applied_seq FROM ant_resolver.registrar_lifecycle_sync WHERE id = 1) applied,
      (SELECT delivered_seq FROM ant_registrar.lifecycle_subscriptions WHERE name = ?) delivered`, [SUB]);
    const settled = await until(async () => {
      const f = await one(`SELECT (SELECT last_seq FROM ant_registrar.lifecycle_feed_head WHERE id = 1) head,
        (SELECT delivered_seq FROM ant_registrar.lifecycle_subscriptions WHERE name = ?) delivered,
        (SELECT applied_seq FROM ant_resolver.registrar_lifecycle_sync WHERE id = 1) applied`, [SUB]);
      return Number(f.head) === Number(f.delivered) && Number(f.head) === Number(f.applied);
    }, 40000, 500);
    check('subscription settled: registrar head = delivered = resolver applied', settled != null, JSON.stringify(fin));
  } finally {
    if (smokeKey) { try { await keys.revokeKey(regQuery, smokeKey.keyId); results.added_records.smoke_key = 'revoked'; } catch (e) { results.added_records.smoke_key = `REVOKE FAILED ${e.code || e.message}`; } }
    for (const n of Object.keys(procs)) await stop(n);
    await pool.end(); await regPool.end();
    fs.writeFileSync(path.join(OUT, 'dev-verify-results.json'), JSON.stringify(results, null, 2));
    const failed = results.checks.filter((c) => !c.ok).length;
    console.log(`${results.checks.length - failed}/${results.checks.length} checks passed; smoke key: ${results.added_records.smoke_key}`);
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error('DEV VERIFY ERROR', e.stack || e.message); process.exit(1); });
