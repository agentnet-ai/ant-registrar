// Resolution overhead: a baseline resolver commit vs the current working
// tree, same scratch DB, interleaved rounds. Scratch only.
// Run: node e2e/lifecycle/bench.js  (BASELINE_REF overrides the baseline commit)
//
// ANR-003 measured against 3727594 (pre-lifecycle). ANR-004 measures against
// 490971a (pre-ANR-004) with BASELINE_REF=490971a and adds:
//   node_verified    – POST /v1/resolve/node with RESOLVER_VERIFY_IDENTITY=true
//                      on a warm identity cache (principal-bound owner)
//   lifecycle_status – GET /v1/lifecycle/status (the payment decision)
// For both, REGISTRAR_BASE_URL points at a closed port: any synchronous
// Registrar call on these paths would fail the request, so a clean run shows
// the normal path never calls the Registrar.
'use strict';
const path = require('path');
const fs = require('fs');
const { spawn, execFile, execSync } = require('child_process');
const { performance } = require('perf_hooks');

// Sibling checkouts (override with env): REG = this registrar (../..),
// ANR_RESOLVER_DIR (default: ant-resolver-public beside the ant/ folder),
// ANR_CAPSULIZER_DIR (default: ../ant-capsulizer). Output: ANR_E2E_OUT
// (default ./out, git-ignored). DB credentials come from this registrar's
// .env and must point at a loopback MySQL; they are never printed or written.
const REG = path.resolve(__dirname, '..', '..');
const RES = process.env.ANR_RESOLVER_DIR || path.resolve(REG, '..', '..', 'ant-resolver-public');
const OUT = process.env.ANR_E2E_OUT || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const BASELINE_REF = process.env.BASELINE_REF || '3727594';
const OLD = path.join(OUT, `resolver-${BASELINE_REF}`);
require(`${REG}/node_modules/dotenv`).config({ path: `${REG}/.env`, quiet: true });
const mysql = require(`${REG}/node_modules/mysql2/promise`);
const DB = { host: process.env.DB_HOST, port: 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD };
if (!['localhost', '127.0.0.1', '::1'].includes(DB.host)) throw new Error('loopback only');
const NAME = 'anr004_bench_resolver_test';
const PRINCIPAL = 'b0040000-0000-4000-8000-000000000007'; // synthetic owner principal
const NODES = 5000;
const PER = 4;

const env = (port, extra = {}) => ({
  PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: '', DB_HOST: DB.host, DB_PORT: '3306', DB_USER: DB.user,
  DB_PASSWORD: DB.password, DB_NAME: NAME, DB_SSL: 'false', NODE_ENV: 'development', APP_ENV: 'development', RESOLVER_MODE: 'sandbox',
  PORT: String(port), REDIS_ENABLED: 'false', REDIS_REQUIRED: 'false', RESOLVER_VERIFY_IDENTITY: 'false',
  REGISTRAR_BASE_URL: 'http://127.0.0.1:9', ...extra,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const st = (a) => ({ n: a.length, p50: +pct(a, 50).toFixed(2), p95: +pct(a, 95).toFixed(2), p99: +pct(a, 99).toFixed(2) });

const procs = [];
async function up(cwd, port, extra) {
  const log = fs.openSync(path.join(OUT, `bench-${port}.log`), 'w');
  const c = spawn(process.execPath, ['src/index.js'], { cwd, env: env(port, extra), stdio: ['ignore', log, log] });
  procs.push(c);
  for (let i = 0; i < 200; i += 1) { try { if ((await fetch(`http://127.0.0.1:${port}/health`)).status < 500) return; } catch { /* */ } await sleep(50); }
  throw new Error(`no server on ${port}`);
}

async function main() {
  const admin = await mysql.createConnection(DB);
  await admin.query(`DROP DATABASE IF EXISTS \`${NAME}\``);
  await admin.query(`CREATE DATABASE \`${NAME}\``);
  try {
    await new Promise((r, j) => execFile(process.execPath, ['scripts/initDb.js'], { cwd: RES, env: env(0) }, (e, o, er) => (e ? j(new Error(er)) : r())));
    const pool = mysql.createPool({ ...DB, database: NAME, connectionLimit: 4 });
    await pool.query("INSERT INTO owners (owner_id, owner_slug, registrar_owner_principal_id) VALUES (7, 'bench', ?)", [PRINCIPAL]);
    const ids = Array.from({ length: NODES }, (_, i) => `d0030000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const words = ['alpha', 'beta', 'gamma', 'delta', 'resolver', 'capsule', 'lifecycle', 'registrar', 'policy', 'audit'];
    for (let b = 0; b < NODES; b += 500) {
      const chunk = ids.slice(b, b + 500);
      // Warm identity cache (verified now, principal-bound): the normal path.
      await pool.query('INSERT INTO nodes (id, node_uri, domain, owner_slug, owner_id, registrar_owner_slug, registrar_owner_principal_id, lifecycle_state, identity_verified_at, identity_source) VALUES ?',
        [chunk.map((id, i) => [id, `agentnet://node/${id}`, `n${id.slice(-6)}.bench`, 'bench', 7, 'bench', PRINCIPAL, (b + i) % 20 === 0 ? 'Revoked' : 'Active', new Date(Date.now() + 3600e3), 'ant-registrar'])]);
      const caps = [];
      for (const id of chunk) for (let k = 0; k < PER; k += 1) {
        const w = `${words[(k + id.charCodeAt(30)) % 10]} ${words[(k * 3 + id.charCodeAt(31)) % 10]} benchterm`;
        caps.push([`agentnet://capsule/bench/${id}/${k}`, id, 7, 'doc', JSON.stringify({ 'agentnet:content': { 'agentnet:name': w }, metadata: { resolvability: { status: 'public', scope: 'global' } } }), w, 'active', 'publisher_reference', 1, 1]);
      }
      await pool.query('INSERT INTO capsules (capsule_uri, node_id, owner_id, type, capsule_json, search_text, status, authority_class, is_authoritative, `rank`) VALUES ?', [caps]);
      // Every node has a mirror row (worst case for the join); 5% revoked.
      await pool.query('INSERT INTO registrar_node_lifecycle (node_id, lifecycle_state, lifecycle_version, feed_seq, source, owner_principal_id) VALUES ?',
        [chunk.map((id, i) => [id, (b + i) % 20 === 0 ? 'Revoked' : 'Active', 1, b + i + 1, 'feed', PRINCIPAL])]);
    }
    await pool.query('ANALYZE TABLE nodes, capsules, registrar_node_lifecycle');
    const [ex] = await pool.query(`EXPLAIN SELECT c.id FROM capsules c JOIN nodes n ON n.id = c.node_id LEFT JOIN registrar_node_lifecycle rl ON rl.node_id = n.id WHERE c.node_id = ? LIMIT 50`, [ids[1]]);
    const plan = ex.map((r) => `${r.table}:${r.type}:${r.key}`).join(' ');

    if (!fs.existsSync(OLD)) {
      fs.mkdirSync(OLD);
      execSync(`git -C ${RES} archive ${BASELINE_REF} | tar -x -C ${OLD}`);
      fs.symlinkSync(path.join(RES, 'node_modules'), path.join(OLD, 'node_modules'));
    }
    await up(OLD, 46301);
    await up(RES, 46302);
    const VERIFY = { RESOLVER_VERIFY_IDENTITY: 'true', IDENTITY_TTL_MS: String(24 * 3600e3) };
    await up(OLD, 46303, VERIFY);
    await up(RES, 46304, VERIFY);
    const PORTS = { off: [46301, 46302], verify: [46303, 46304] };
    const live = ids.filter((_, i) => i % 20 !== 0);
    const reqs = {
      node: ['off', (i) => ['/v1/resolve/node', { owner_id: 7, node_id: live[i % live.length] }]],
      capsules: ['off', (i) => ['/v1/resolve/capsules', { owner_id: 7, nodeId: live[(i * 7) % live.length] }]],
      query: ['off', (i) => ['/v1/resolve/query', { owner_id: 7, q: `${words[i % 10]} benchterm`, limit: 10 }]],
      node_verified: ['verify', (i) => ['/v1/resolve/node', { owner_id: 7, node_id: live[(i * 11) % live.length] }]],
      lifecycle_status: ['verify', (i) => [`/v1/lifecycle/status?owner_id=7&node_id=${live[(i * 13) % live.length]}`]],
    };
    const call = async (port, [p, body]) => {
      const t = performance.now();
      const r = await fetch(`http://127.0.0.1:${port}${p}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
      await r.arrayBuffer();
      if (r.status !== 200) throw new Error(`${p} ${r.status}`);
      return performance.now() - t;
    };
    const out = { dataset: { nodes: NODES, capsules: NODES * PER, mirror_rows: NODES, revoked: NODES / 20 }, explain_capsules_path: plan, endpoints: {} };
    for (const [name, [mode, mk]] of Object.entries(reqs)) {
      const [OLDP, NEWP] = PORTS[mode];
      const lat = { old: [], new: [] };
      for (let i = 0; i < 100; i += 1) { await call(OLDP, mk(i)); await call(NEWP, mk(i)); } // warm-up
      for (let round = 0; round < 6; round += 1) {
        const order = round % 2 ? [['new', NEWP], ['old', OLDP]] : [['old', OLDP], ['new', NEWP]];
        for (const [label, port] of order) for (let i = 0; i < 200; i += 1) lat[label].push(await call(port, mk(round * 200 + i)));
      }
      const o = st(lat.old); const n = st(lat.new);
      out.endpoints[name] = { [`baseline_${BASELINE_REF}`]: o, current: n, delta_p50_ms: +(n.p50 - o.p50).toFixed(2), delta_p95_ms: +(n.p95 - o.p95).toFixed(2), delta_p99_ms: +(n.p99 - o.p99).toFixed(2) };
      console.log(name, JSON.stringify(out.endpoints[name]));
    }
    // Correctness under load: the new resolver never returns a revoked node's capsules.
    const revokedId = ids[0];
    const c = await (await fetch('http://127.0.0.1:46302/v1/resolve/capsules', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ owner_id: 7, nodeId: revokedId }) })).json();
    out.revoked_node_capsules_new = c.count;
    const regCalls = fs.readFileSync(path.join(OUT, 'bench-46304.log'), 'utf8').split('\n').filter((l) => /registrar/i.test(l) && /unavailable|ECONNREFUSED|fetch failed/i.test(l)).length;
    out.current_verify_server_registrar_call_failures = regCalls;
    // Payment decision on the current resolver: consistent identity authorizes;
    // a revoked node is denied; all from local state (registrar unreachable).
    // Simulate a current feed (no registrar runs in the bench).
    await pool.query('UPDATE registrar_lifecycle_sync SET last_confirmed_at = NOW(3), registrar_head_seq = applied_seq WHERE id = 1');
    const stat = async (id) => (await fetch(`http://127.0.0.1:46304/v1/lifecycle/status?owner_id=7&node_id=${id}`)).json();
    const ok = await stat(live[0]);
    const rv = await stat(revokedId);
    out.current_status_sample = { identity: ok.identity, payment_live: ok.payment, payment_revoked: rv.payment };
    fs.writeFileSync(path.join(OUT, 'bench-results.json'), JSON.stringify(out, null, 2));
    console.log(JSON.stringify({ plan, revoked_node_capsules_new: c.count }));
    await pool.end();
  } finally {
    for (const p of procs) p.kill('SIGKILL');
    await admin.query(`DROP DATABASE IF EXISTS \`${NAME}\``);
    await admin.end();
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error('BENCH ERROR', e.stack || e.message); process.exit(1); });
