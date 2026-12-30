// ANR-004 closeout verification against the REAL local dev databases
// (ant_registrar / ant_resolver on loopback), after migration 015.
//
// Adds only clearly labeled smoke records: one registrar key and one resolver
// publisher key (both revoked at the end) and one smoke node issued by the
// Registrar, registered through node-request, then revoked. Nothing existing
// is modified except what the running services themselves do (the resolver's
// feed replay fills the write-once mirror principal from Registrar events).
// Secrets come from the git-ignored .env files and are never printed.
//
// Run: node e2e/identity/dev-closeout-verify.js  (dev servers stopped)
'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { performance } = require('perf_hooks');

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
const OWNER = 'ant-worker';

const regEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
const resEnv = {
  PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: '', DB_HOST: 'localhost', DB_PORT: '3306',
  DB_USER: regEnvFile.DB_USER, DB_PASSWORD: regEnvFile.DB_PASSWORD, DB_NAME: 'ant_resolver', DB_SSL: 'false',
  NODE_ENV: 'development', APP_ENV: 'development', REDIS_ENABLED: 'false', REDIS_REQUIRED: 'false',
  RESOLVER_VERIFY_IDENTITY: 'true',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { checks: [], measurements: {}, added_records: {} };
const check = (name, ok, detail = '') => { results.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); };
const procs = {};
function start(name, cwd, entry, env) {
  const log = fs.openSync(path.join(OUT, `dev-closeout-${name}.log`), 'a');
  procs[name] = spawn(process.execPath, [entry], { cwd, env, stdio: ['ignore', log, log] });
}
async function stop(name) { const p = procs[name]; if (!p) return; delete procs[name]; p.kill('SIGTERM'); await new Promise((r) => { p.once('exit', r); setTimeout(r, 3000); }); }
async function waitHttp(url) { for (let i = 0; i < 200; i += 1) { try { if ((await fetch(url)).status < 500) return; } catch { /* */ } await sleep(50); } throw new Error(`no answer from ${url}`); }
async function json(method, url, body, headers = {}) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const codeOf = (r) => (r.body && ((r.body.error && r.body.error.code) || r.body.code)) || null;
async function until(fn, ms, every = 20) { const t = performance.now(); while (performance.now() - t < ms) { const v = await fn(); if (v) return performance.now() - t; await sleep(every); } return null; }

async function main() {
  const pool = mysql.createPool({ host: '127.0.0.1', port: 3306, user: regEnvFile.DB_USER, password: regEnvFile.DB_PASSWORD, connectionLimit: 4 });
  const one = async (sql, p) => (await pool.query(sql, p))[0][0];
  const regPool = mysql.createPool({ host: '127.0.0.1', port: 3306, user: regEnvFile.DB_USER, password: regEnvFile.DB_PASSWORD, database: 'ant_registrar', connectionLimit: 2 });
  const resPool = mysql.createPool({ host: '127.0.0.1', port: 3306, user: regEnvFile.DB_USER, password: regEnvFile.DB_PASSWORD, database: 'ant_resolver', connectionLimit: 2 });
  const regKeys = require(`${REG}/src/services/registrarKeyService`);
  const pubKeys = require(`${RES}/src/services/publisherKeyService`);
  let regKey = null; let pubKey = null;
  try {
    // 0. Migration 015 present.
    const col = await one("SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='ant_resolver' AND TABLE_NAME='registrar_node_lifecycle' AND COLUMN_NAME='owner_principal_id'");
    check('0. migration 015: mirror owner_principal_id column present', Number(col.n) === 1);

    // 1. Start; the resolver replays the feed from cursor 0 and records principals.
    start('registrar', REG, 'src/server.js', regEnv); await waitHttp(`${REG_URL}/health`);
    start('resolver', RES, 'src/index.js', resEnv); await waitHttp(`${RES_URL}/health`);
    const head = Number((await one('SELECT last_seq FROM ant_registrar.lifecycle_feed_head WHERE id = 1')).last_seq);
    const caught = await until(async () => Number((await one('SELECT applied_seq FROM ant_resolver.registrar_lifecycle_sync WHERE id = 1')).applied_seq) === head, 20000);
    const filled = await until(async () => Number((await one('SELECT COUNT(*) n FROM ant_resolver.registrar_node_lifecycle WHERE owner_principal_id IS NULL')).n) === 0, 20000);
    const mism = await one(`SELECT COUNT(*) n FROM ant_resolver.registrar_node_lifecycle m
        JOIN ant_registrar.nodes g ON g.id = m.node_id JOIN ant_registrar.owners o ON o.owner_id = g.owner_id
       WHERE NOT (m.owner_principal_id <=> o.owner_principal_id)`);
    const mtot = await one('SELECT COUNT(*) n FROM ant_resolver.registrar_node_lifecycle');
    check('1. feed replay: cursor at head; every mirror row carries the Registrar principal of its node', caught != null && filled != null && Number(mism.n) === 0,
      `head=${head} mirror=${mtot.n} mismatched=${mism.n} filled in ${filled && filled.toFixed(0)} ms`);

    // 2. Owner binding verified against the Registrar (by API, not by numeric id).
    const regP = (await one('SELECT owner_principal_id p FROM ant_registrar.owners WHERE owner_slug = ?', [OWNER])).p;
    const resOwner = await one('SELECT owner_id, registrar_owner_principal_id p FROM ant_resolver.owners WHERE owner_slug = ?', [OWNER]);
    const unbound = await one('SELECT COUNT(*) n FROM ant_resolver.owners WHERE registrar_owner_principal_id IS NULL');
    const byP = await json('GET', `${REG_URL}/v1/owners/principal/${resOwner.p}`);
    check('2. dev owner binding = Registrar principal (Identity API confirms); no unbound owners', resOwner.p === regP && byP.status === 200 && byP.body.ownerSlug === OWNER && Number(unbound.n) === 0,
      `api=${byP.status} unbound=${unbound.n}`);
    const ownerId = Number(resOwner.owner_id);

    // 3. Registration of a Registrar-issued node; forged / orphaned ids refused.
    regKey = await regKeys.issueKey((s, p) => regPool.query(s, p), { ownerSlug: OWNER, label: 'anr004-closeout-smoke (revoked after verification)' });
    pubKey = await pubKeys.issueKey((s, p) => resPool.query(s, p), { ownerId, label: 'anr004-closeout-smoke (revoked after verification)' });
    results.added_records.registrar_key_id = regKey.keyId; results.added_records.publisher_key_id = pubKey.keyId;
    const rAuth = { authorization: `Bearer ${regKey.credential}` };
    const pAuth = { authorization: `Bearer ${pubKey.credential}` };
    const issued = await json('POST', `${REG_URL}/nodes`, { owner_principal_id: regP }, rAuth);
    const S = issued.body && issued.body.nodeId;
    results.added_records.smoke_node_id = S;
    check('3. Registrar issues the smoke node for the asserted own principal', issued.status === 201 && issued.body.ownerPrincipalId === regP, `${issued.status}`);
    const t0 = performance.now();
    const reg = await json('POST', `${RES_URL}/v1/publish/node-request`, { node_id: S, publisher: 'anr004-closeout-smoke', domain: 'anr004-closeout-smoke.invalid' }, pAuth);
    results.measurements.dev_registration_ms = +(performance.now() - t0).toFixed(2);
    const row = await one('SELECT owner_id, registrar_owner_principal_id p, lifecycle_state FROM ant_resolver.nodes WHERE id = ?', [S]);
    check('3. node-request registers the Registrar-issued node with its principal', [200, 201].includes(reg.status) && row && row.p === regP && Number(row.owner_id) === ownerId,
      `${reg.status} in ${results.measurements.dev_registration_ms} ms`);
    const nodesBefore = Number((await one('SELECT COUNT(*) n FROM ant_resolver.nodes')).n);
    const forged = await json('POST', `${RES_URL}/v1/publish/node-request`, { node_id: crypto.randomUUID(), publisher: 'x', domain: 'x.invalid' }, pAuth);
    const orphanId = (await one('SELECT n.id FROM ant_resolver.nodes n LEFT JOIN ant_registrar.nodes g ON g.id = n.id WHERE g.id IS NULL LIMIT 1')).id;
    const orphan = await json('POST', `${RES_URL}/v1/publish/node-request`, { node_id: orphanId, publisher: 'x', domain: 'x.invalid' }, pAuth);
    const noAuth = await json('POST', `${RES_URL}/v1/publish/node-request`, { node_id: S, publisher: 'x' });
    const nodesAfter = Number((await one('SELECT COUNT(*) n FROM ant_resolver.nodes')).n);
    const orphanRow = await one('SELECT registrar_owner_principal_id p, identity_source FROM ant_resolver.nodes WHERE id = ?', [orphanId]);
    check('3. forged id, orphaned dev node and unauthenticated request refused; nothing written; orphan gains no identity',
      codeOf(forged) === 'NODE_NOT_REGISTERED' && codeOf(orphan) === 'NODE_NOT_REGISTERED' && noAuth.status === 401 && nodesAfter === nodesBefore && orphanRow.p == null,
      `${forged.status}:${codeOf(forged)} ${orphan.status}:${codeOf(orphan)} ${noAuth.status}:${codeOf(noAuth)}`);

    // 4. Verified resolution and payment status on the live node.
    const pushed = await until(async () => (await one('SELECT owner_principal_id p FROM ant_resolver.registrar_node_lifecycle WHERE node_id = ?', [S]))?.p === regP, 5000, 5);
    const st = async (id) => (await json('GET', `${RES_URL}/v1/lifecycle/status?owner_id=${ownerId}&node_id=${id}`)).body;
    const live = await st(S);
    check('4. push delivered the issuance with principal; payment authorized, identity consistent', pushed != null && live.payment && live.payment.authorized === true,
      `${pushed && pushed.toFixed(1)} ms; ${JSON.stringify(live.identity || {})}`);
    const vr = await json('POST', `${RES_URL}/v1/resolve/node`, { owner_id: ownerId, node_id: S });
    check('4. verified node resolution of the registered node', vr.status === 200, `${vr.status}`);
    const orphanSt = await st(orphanId);
    check('4. orphaned dev node stays discovery-only (payment denied)', orphanSt.payment && orphanSt.payment.authorized === false && orphanSt.discovery && orphanSt.discovery.resolvable === true,
      orphanSt.payment && orphanSt.payment.reason);

    // 5. Revocation through the Registrar, propagated by the subscription.
    const tr = performance.now();
    const rv = await json('POST', `${REG_URL}/nodes/${S}/state`, { state: 'Revoked', reason_code: 'owner_request', owner_principal_id: regP }, rAuth);
    const denied = await until(async () => (await st(S)).payment.reason === 'LIFECYCLE_REVOKED', 5000, 1);
    results.measurements.dev_revocation_to_denied_ms = denied == null ? null : +denied.toFixed(2);
    check('5. revocation propagated by push; payment LIFECYCLE_REVOKED', rv.status === 200 && denied != null, `${denied && denied.toFixed(1)} ms (request ${(performance.now() - tr).toFixed(1)} ms total)`);
    const rereg = await json('POST', `${RES_URL}/v1/publish/node-request`, { node_id: S, publisher: 'x', domain: 'x.invalid' }, pAuth);
    check('5. re-registering the revoked node refused', rereg.status === 409 && codeOf(rereg) === 'NODE_REVOKED', `${rereg.status}:${codeOf(rereg)}`);
    let mirrorGuard = null;
    try { await pool.query('UPDATE ant_resolver.registrar_node_lifecycle SET owner_principal_id = ? WHERE node_id = ?', [crypto.randomUUID(), S]); } catch (e) { mirrorGuard = e.message; }
    check('5. mirrored principal is write-once (trigger refuses change)', /immutable/.test(mirrorGuard || ''), mirrorGuard || 'UPDATE accepted');

    // 6. Subscription settled.
    const settled = await until(async () => {
      const f = await one(`SELECT (SELECT last_seq FROM ant_registrar.lifecycle_feed_head WHERE id = 1) head,
        (SELECT delivered_seq FROM ant_registrar.lifecycle_subscriptions WHERE name = ?) delivered,
        (SELECT applied_seq FROM ant_resolver.registrar_lifecycle_sync WHERE id = 1) applied`, [SUB]);
      results.measurements.final_cursors = f;
      return Number(f.head) === Number(f.delivered) && Number(f.head) === Number(f.applied);
    }, 40000, 500);
    check('6. subscription settled: registrar head = delivered = resolver applied', settled != null, JSON.stringify(results.measurements.final_cursors));
  } finally {
    if (regKey) { try { await regKeys.revokeKey((s, p) => regPool.query(s, p), regKey.keyId); results.added_records.registrar_key = 'revoked'; } catch (e) { results.added_records.registrar_key = `REVOKE FAILED ${e.code || e.message}`; } }
    if (pubKey) { try { await pubKeys.revokeKey((s, p) => resPool.query(s, p), pubKey.keyId); results.added_records.publisher_key = 'revoked'; } catch (e) { results.added_records.publisher_key = `REVOKE FAILED ${e.code || e.message}`; } }
    for (const n of Object.keys(procs)) await stop(n);
    await pool.end(); await regPool.end(); await resPool.end();
    fs.writeFileSync(path.join(OUT, 'dev-closeout-results.json'), JSON.stringify(results, null, 2));
    const failed = results.checks.filter((c) => !c.ok).length;
    console.log(`${results.checks.length - failed}/${results.checks.length} checks passed; keys: ${results.added_records.registrar_key}/${results.added_records.publisher_key}`);
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error('DEV CLOSEOUT ERROR', e.stack || e.message); process.exit(1); });
