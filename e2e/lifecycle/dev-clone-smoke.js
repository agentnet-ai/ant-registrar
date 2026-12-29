// Regression smoke on migrated CLONES of the dev databases (never dev itself).
// Prerequisites: restore the dev dumps into anr003_rehearse_{registrar,resolver}_test,
// run both repos' db:migrate against them, and run bench.js once (builds the
// baseline resolver checkout). Run: node e2e/lifecycle/dev-clone-smoke.js
// pre-ANR-003 resolver (3727594) vs current resolver on identical data,
// before and after the registrar lifecycle feed syncs in.
'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

// Sibling checkouts (override with env): REG = this registrar (../..),
// ANR_RESOLVER_DIR (default: ant-resolver-public beside the ant/ folder),
// ANR_CAPSULIZER_DIR (default: ../ant-capsulizer). Output: ANR_E2E_OUT
// (default ./out, git-ignored). DB credentials come from this registrar's
// .env and must point at a loopback MySQL; they are never printed or written.
const REG = path.resolve(__dirname, '..', '..');
const RES = process.env.ANR_RESOLVER_DIR || path.resolve(REG, '..', '..', 'ant-resolver-public');
const OUT = process.env.ANR_E2E_OUT || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const OLD = path.join(OUT, `resolver-${process.env.BASELINE_REF || '3727594'}`);
require(`${REG}/node_modules/dotenv`).config({ path: `${REG}/.env`, quiet: true });
const mysql = require(`${REG}/node_modules/mysql2/promise`);
const REG_DB = 'anr003_rehearse_registrar_test';
const RES_DB = 'anr003_rehearse_resolver_test';
const SECRET = crypto.randomBytes(32).toString('hex');
const SUB = `resolver-smoke-${Date.now()}`;
const [REG_PORT, OLD_PORT, NEW_PORT] = [47100, 47201, 47202];

const base = (db, port) => ({
  PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: '', DB_HOST: 'localhost', DB_PORT: '3306',
  DB_USER: process.env.DB_USER, DB_PASSWORD: process.env.DB_PASSWORD, DB_NAME: db, DB_SSL: 'false',
  NODE_ENV: 'development', APP_ENV: 'development', RESOLVER_MODE: 'sandbox', PORT: String(port),
  REDIS_ENABLED: 'false', REDIS_REQUIRED: 'false', RESOLVER_VERIFY_IDENTITY: 'false',
});
const regEnv = { ...base(REG_DB, REG_PORT), LIFECYCLE_SECRET_SMOKE: SECRET };
const newEnv = { ...base(RES_DB, NEW_PORT), REGISTRAR_BASE_URL: `http://127.0.0.1:${REG_PORT}`, REGISTRAR_LIFECYCLE_SUBSCRIPTION: SUB, REGISTRAR_LIFECYCLE_SECRET: SECRET, REGISTRAR_LIFECYCLE_PULL_INTERVAL_MS: '2000' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); };

function start(name, cwd, env, port) {
  const log = fs.openSync(path.join(OUT, `smoke-${name}.log`), 'w');
  const c = spawn(process.execPath, ['src/' + (name === 'registrar' ? 'server.js' : 'index.js')], { cwd, env, stdio: ['ignore', log, log] });
  procs.push(c);
  return (async () => { for (let i = 0; i < 200; i += 1) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).status < 500) return; } catch { /* */ } await sleep(50); } throw new Error(`${name} did not start`); })();
}
const post = async (port, p, body) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const get = async (port, p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return { status: r.status, body: await r.json().catch(() => null) }; };

// Stable projection of a response (drops timings / trace ids).
const proj = (r) => {
  const b = r.body || {};
  const caps = (b.capsules || b.results || []).map((c) => c.capsule_uri || c.capsuleUri || c.uri || c.id).sort();
  return JSON.stringify({ s: r.status, ok: b.ok, code: b.code, id: b.node && (b.node.id || b.node.node_id), caps, n: b.count });
};

async function compareAll(nodes, owner, label) {
  let same = 0; const diffs = [];
  for (const id of nodes) {
    for (const [p, body] of [['/v1/resolve/node', { owner_id: owner, node_id: id }], ['/v1/resolve/capsules', { owner_id: owner, nodeId: id }]]) {
      const [a, b] = [proj(await post(OLD_PORT, p, body)), proj(await post(NEW_PORT, p, body))];
      if (a === b) same += 1; else if (diffs.length < 3) diffs.push({ p, id, old: a, new: b });
    }
  }
  for (const q of ['agentnet', 'node', 'capsule', 'policy', 'the']) {
    const body = { owner_id: owner, q, limit: 25 };
    const [a, b] = [proj(await post(OLD_PORT, '/v1/resolve/query', body)), proj(await post(NEW_PORT, '/v1/resolve/query', body))];
    if (a === b) same += 1; else if (diffs.length < 3) diffs.push({ q, old: a, new: b });
  }
  const [ra, rb] = [await get(OLD_PORT, `/v1/routing/index?owner_id=${owner}`), await get(NEW_PORT, `/v1/routing/index?owner_id=${owner}`)];
  const strip = (x) => JSON.stringify((x.body && (x.body.nodes || x.body.entries || x.body.index)) || x.status);
  const routingSame = strip(ra) === strip(rb);
  const total = nodes.length * 2 + 5;
  check(`${label}: old and new resolver return identical node/capsule/query results`, same === total, `${same}/${total}${diffs.length ? ' ' + JSON.stringify(diffs) : ''}`);
  check(`${label}: routing index identical`, routingSame);
}

async function main() {
  const pool = mysql.createPool({ host: '127.0.0.1', port: 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD, connectionLimit: 2 });
  try {
    const [nodes] = await pool.query(`SELECT id, owner_id FROM \`${RES_DB}\`.nodes ORDER BY id`);
    const owner = Number(nodes[0].owner_id);
    const [[known]] = await pool.query(`SELECT COUNT(*) n FROM \`${RES_DB}\`.nodes n JOIN \`${REG_DB}\`.nodes r ON r.id = n.id`);
    await new Promise((r, j) => execFile(process.execPath, ['scripts/lifecycle-subscriber.js', '--add', '--name', SUB, '--url', `http://127.0.0.1:${NEW_PORT}/v1/registrar/lifecycle-events`, '--secret-ref', 'LIFECYCLE_SECRET_SMOKE'], { cwd: REG, env: regEnv }, (e, o, er) => (e ? j(new Error(er)) : r())));

    // Phase 1: no registrar running → new resolver cannot sync (mirror empty).
    await start('old', OLD, base(RES_DB, OLD_PORT), OLD_PORT);
    await start('new', RES, { ...newEnv, REGISTRAR_BASE_URL: 'http://127.0.0.1:9' }, NEW_PORT);
    await compareAll(nodes.map((n) => n.id), owner, 'migrated, mirror empty');
    procs.pop().kill('SIGKILL');

    // Phase 2: registrar up, new resolver syncs the 98-event SNAPSHOT feed.
    await start('registrar', REG, regEnv, REG_PORT);
    await start('new', RES, newEnv, NEW_PORT);
    let sync;
    for (let i = 0; i < 100; i += 1) { [[sync]] = await pool.query(`SELECT applied_seq, registrar_head_seq FROM \`${RES_DB}\`.registrar_lifecycle_sync WHERE id=1`); if (Number(sync.applied_seq) === 98) break; await sleep(100); }
    const [[mir]] = await pool.query(`SELECT COUNT(*) n, SUM(lifecycle_state='Active') active FROM \`${RES_DB}\`.registrar_node_lifecycle`);
    check('feed synced into resolver mirror (cursor = registrar head)', Number(sync.applied_seq) === 98 && Number(mir.n) === 98, `applied_seq=${sync.applied_seq} mirror=${mir.n} active=${mir.active}`);
    await compareAll(nodes.map((n) => n.id), owner, 'migrated, mirror synced');
    const knownId = (await pool.query(`SELECT n.id FROM \`${RES_DB}\`.nodes n JOIN \`${REG_DB}\`.nodes r ON r.id=n.id LIMIT 1`))[0][0].id;
    const unknownId = (await pool.query(`SELECT n.id FROM \`${RES_DB}\`.nodes n LEFT JOIN \`${REG_DB}\`.nodes r ON r.id=n.id WHERE r.id IS NULL LIMIT 1`))[0][0].id;
    const sk = (await get(NEW_PORT, `/v1/lifecycle/status?owner_id=${owner}&node_id=${knownId}`)).body;
    const su = (await get(NEW_PORT, `/v1/lifecycle/status?owner_id=${owner}&node_id=${unknownId}`)).body;
    check('registrar-known dev node: payment authorized', sk && sk.payment && sk.payment.authorized === true);
    check('registrar-unknown dev node: discoverable, payment LIFECYCLE_UNKNOWN', su && su.discovery && su.discovery.resolvable === true && su.payment && su.payment.reason === 'LIFECYCLE_UNKNOWN', `known_to_registrar=${known.n}/${nodes.length}`);
  } finally {
    for (const p of procs) p.kill('SIGKILL');
    await pool.end();
    fs.writeFileSync(path.join(OUT, 'smoke-results.json'), JSON.stringify(results, null, 2));
  }
  console.log(`${results.filter((r) => r.ok).length}/${results.length} checks passed`);
}
main().then(() => process.exit(0)).catch((e) => { console.error('SMOKE ERROR', e.stack || e.message); process.exit(1); });
