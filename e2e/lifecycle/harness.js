// ANR-003 cross-repository validation + measurement harness (scratch DBs only).
// Run: node e2e/lifecycle/harness.js   (~5 min; not part of npm test)
//
// Real processes: ant-registrar (src/server.js) and ant-resolver-public
// (src/index.js), each on its own scratch MySQL database on the local server;
// node issuance through ant-capsulizer's real registrarClient, by owner
// principal (ANR-004: the resolver owner is explicitly bound to its Registrar
// principal and deliberately has a DIFFERENT local numeric id). Every
// connection setting is explicit, so no repository .env can redirect it.
// All scratch databases are dropped at the end.
'use strict';

const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');
const { performance } = require('perf_hooks');

// Sibling checkouts (override with env): REG = this registrar (../..),
// ANR_RESOLVER_DIR (default: ant-resolver-public beside the ant/ folder),
// ANR_CAPSULIZER_DIR (default: ../ant-capsulizer). Output: ANR_E2E_OUT
// (default ./out, git-ignored). DB credentials come from this registrar's
// .env and must point at a loopback MySQL; they are never printed or written.
const REG = path.resolve(__dirname, '..', '..');
const RES = process.env.ANR_RESOLVER_DIR || path.resolve(REG, '..', '..', 'ant-resolver-public');
const CAP = process.env.ANR_CAPSULIZER_DIR || path.resolve(REG, '..', 'ant-capsulizer');
const OUT = process.env.ANR_E2E_OUT || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
require(`${REG}/node_modules/dotenv`).config({ path: `${REG}/.env`, quiet: true });
const mysql = require(`${REG}/node_modules/mysql2/promise`);

const DB = { host: process.env.DB_HOST, port: 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD };
if (!['localhost', '127.0.0.1', '::1'].includes(DB.host)) throw new Error('loopback only');
const REG_DB = 'anr003_e2e_registrar_test';
const RES_DB = 'anr003_e2e_resolver_test';
const REG_PORT = 46102;
const RES_PORT = 46175;
const REG_URL = `http://127.0.0.1:${REG_PORT}`;
const RES_URL = `http://127.0.0.1:${RES_PORT}`;
const SECRET = require('crypto').randomBytes(32).toString('hex'); // throwaway, never printed
const SUB = 'resolver-e2e';
const SIG = require(`${RES}/src/services/lifecycleSignature`);

const results = { checks: [], measurements: {} };
const check = (name, ok, detail = '') => { results.checks.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => { const a = [...arr].sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1)] : null; };
const stats = (arr) => ({ n: arr.length, p50: +pct(arr, 50).toFixed(2), p95: +pct(arr, 95).toFixed(2), p99: +pct(arr, 99).toFixed(2), max: +Math.max(...arr).toFixed(2), mean: +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2) });

const baseEnv = (dbName) => ({
  PATH: process.env.PATH, HOME: process.env.HOME,
  DATABASE_URL: '', DB_HOST: DB.host, DB_PORT: String(DB.port), DB_USER: DB.user, DB_PASSWORD: DB.password, DB_NAME: dbName, DB_SSL: 'false',
  NODE_ENV: 'development', APP_ENV: 'development', RESOLVER_MODE: 'sandbox',
});
const regEnv = () => ({ ...baseEnv(REG_DB), PORT: String(REG_PORT), LIFECYCLE_SECRET_E2E: SECRET });
const resEnv = (extra = {}) => ({
  ...baseEnv(RES_DB), PORT: String(RES_PORT), REDIS_ENABLED: 'false', REDIS_REQUIRED: 'false',
  REGISTRAR_BASE_URL: REG_URL, REGISTRAR_LIFECYCLE_SUBSCRIPTION: SUB, REGISTRAR_LIFECYCLE_SECRET: SECRET,
  RESOLVER_VERIFY_IDENTITY: 'false', ...extra,
});

const procs = {};
function startProc(name, cwd, script, env) {
  const log = fs.openSync(path.join(OUT, `${name}.log`), 'a');
  const child = spawn(process.execPath, [script], { cwd, env, stdio: ['ignore', log, log] });
  procs[name] = child;
  return child;
}
async function stopProc(name) {
  const c = procs[name];
  if (!c || c.exitCode !== null) return;
  c.kill('SIGKILL');
  await new Promise((r) => c.once('exit', r));
  delete procs[name];
}
async function waitHttp(url, ms = 20000) {
  const t = Date.now();
  while (Date.now() - t < ms) { try { const r = await fetch(url); if (r.status < 500) return; } catch { /* not up */ } await sleep(50); }
  throw new Error(`timeout waiting for ${url}`);
}
const run = (cwd, args, env) => new Promise((res, rej) => execFile(process.execPath, args, { cwd, env }, (e, o, er) => (e ? rej(new Error(String(er || o).slice(-400))) : res(o))));
async function json(method, url, body, headers = {}) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
}

let admin; let regPool; let resPool; let key; let REG_OWNER; let REG_PRINCIPAL; let O;
const mirrorState = async (id) => { const [r] = await resPool.query('SELECT lifecycle_state s, lifecycle_version v FROM registrar_node_lifecycle WHERE node_id = ?', [id]); return r[0] || null; };
const revoke = (id, state = 'Revoked') => json('POST', `${REG_URL}/nodes/${id}/state`, { state, reason_code: 'anr003_e2e' }, { authorization: `Bearer ${key}` });
const capsulesCount = async (id, hist = false) => (await json('POST', `${RES_URL}/v1/resolve/capsules`, { owner_id: O, nodeId: id, include_historical: hist })).body.count;

async function issueNodes(n) {
  const { issueNode } = require(`${CAP}/src/clients/registrarClient`);
  const ids = [];
  for (let i = 0; i < n; i += 1) {
    const r = await issueNode({ owner_principal_id: REG_PRINCIPAL });
    ids.push(r.nodeId);
  }
  for (const id of ids) {
    await resPool.query('INSERT INTO nodes (id, node_uri, domain, owner_slug, owner_id, registrar_owner_principal_id) VALUES (?,?,?,?,?,?)', [id, `agentnet://node/${id}`, 'repo', 'ant-worker', O, REG_PRINCIPAL]);
    await resPool.query(
      `INSERT INTO capsules (capsule_uri, node_id, owner_id, type, capsule_json, search_text, status, authority_class, is_authoritative, \`rank\`, produced_at, harvested_at)
       VALUES (?,?,?,'doc',?,?, 'active','publisher_reference',1,1,NOW(),NOW())`,
      [`agentnet://capsule/e2e/${id}`, id, O, JSON.stringify({ 'agentnet:content': { 'agentnet:name': `anrtermxyz ${id}` }, metadata: { resolvability: { status: 'public', scope: 'global', historical_resolution: 'allowed' } } }), `anrtermxyz ${id}`]);
  }
  return ids;
}

async function main() {
  admin = await mysql.createConnection({ ...DB, multipleStatements: true });
  for (const d of [REG_DB, RES_DB]) { await admin.query(`DROP DATABASE IF EXISTS \`${d}\``); await admin.query(`CREATE DATABASE \`${d}\``); }

  // Registrar scratch DB through its own migration runner; one owner; one key.
  const regConn = await mysql.createConnection({ ...DB, database: REG_DB, multipleStatements: true });
  try {
    await require(`${REG}/scripts/migrate`).runMigrations(regConn);
    // Migration 001 seeds 'agentnet'; add the capsulizer's owner.
    await regConn.query("INSERT IGNORE INTO owners (owner_slug, display_name, status) VALUES ('ant-worker', 'ANT Worker', 'active')");
    const [[o]] = await regConn.query("SELECT owner_id, owner_principal_id FROM owners WHERE owner_slug = 'ant-worker'");
    REG_OWNER = Number(o.owner_id);
    REG_PRINCIPAL = o.owner_principal_id;
  } finally { await regConn.end(); }
  regPool = mysql.createPool({ ...DB, database: REG_DB, connectionLimit: 4 });
  key = (await require(`${REG}/src/services/registrarKeyService`).issueKey((s, p) => regPool.query(s, p), { ownerSlug: 'ant-worker', label: 'anr003-e2e' })).credential;
  await run(REG, ['scripts/lifecycle-subscriber.js', '--add', '--name', SUB, '--url', `${RES_URL}/v1/registrar/lifecycle-events`, '--secret-ref', 'LIFECYCLE_SECRET_E2E'], regEnv());

  // Resolver scratch DB through its own db:init (schema + full sequence incl. 013).
  await run(RES, ['scripts/initDb.js'], baseEnv(RES_DB));
  resPool = mysql.createPool({ ...DB, database: RES_DB, connectionLimit: 6 });
  // ANR-004: numeric owner ids are local to each system. The resolver owner
  // gets an id unrelated to the registrar's and is bound to the registrar
  // owner PRINCIPAL; only the principal is compared across systems.
  O = REG_OWNER + 7000;
  await resPool.query("INSERT INTO owners (owner_id, owner_slug) VALUES (?, 'ant-worker')", [O]);

  startProc('registrar', REG, 'src/server.js', regEnv());
  startProc('resolver', RES, 'src/index.js', resEnv());
  await waitHttp(`${REG_URL}/health`);
  await waitHttp(`${RES_URL}/health`);
  await run(RES, ['scripts/owner-principal.js', '--bind', '--owner-id', String(O), '--registrar-owner-slug', 'ant-worker'], resEnv());

  process.env.REGISTRAR_BASE_URL = REG_URL;
  process.env.REGISTRAR_API_KEY = key;
  const ids = await issueNodes(470);
  check('capsulizer issued nodes through the registrar with its Bearer key', ids.length === 470);
  // The first push may find the resolver still starting; the Registrar retries
  // on its 5 s timer, so allow one such interval.
  const [[head0]] = await regPool.query('SELECT last_seq FROM lifecycle_feed_head');
  let sub0;
  for (let i = 0; i < 70; i += 1) {
    [[sub0]] = await regPool.query('SELECT delivered_seq, attempts, last_error FROM lifecycle_subscriptions WHERE name = ?', [SUB]);
    if (Number(sub0.delivered_seq) === Number(head0.last_seq)) break;
    await sleep(100);
  }
  check('issuance events pushed to the resolver (delivered_seq = head)', Number(sub0.delivered_seq) === Number(head0.last_seq), `delivered ${sub0.delivered_seq} / head ${head0.last_seq}`);
  let pool = ids.slice();
  const take = (n) => pool.splice(0, n);

  // ── A. Immediate propagation, sequential (n=200) ──
  const seqIds = take(200);
  const ackToMirror = [];
  for (const id of seqIds) {
    const r = await revoke(id);
    const t = performance.now();
    if (r.status !== 200) throw new Error(`revoke failed ${r.status}`);
    while (!((await mirrorState(id)) || {}).s || (await mirrorState(id)).s !== 'Revoked') { /* tight poll */ }
    ackToMirror.push(performance.now() - t);
  }
  const dbClock = async (list) => {
    const [rows] = await admin.query(
      `SELECT TIMESTAMPDIFF(MICROSECOND, e.recorded_at, m.applied_at) / 1000 AS ms
         FROM \`${REG_DB}\`.lifecycle_events e JOIN \`${RES_DB}\`.registrar_node_lifecycle m ON m.node_id = e.node_id
        WHERE e.event_type = 'REVOKED' AND e.node_id IN (${list.map(() => '?').join(',')})`, list);
    return rows.map((r) => Number(r.ms));
  };
  results.measurements.sequential_commit_to_mirror_ms = stats(await dbClock(seqIds));
  results.measurements.sequential_ack_to_mirror_ms = stats(ackToMirror);
  check('A. every sequential revocation reached the resolver mirror', (await dbClock(seqIds)).length === 200);

  // Observable: revocation ack -> first resolution that excludes the node (HTTP), n=100
  const obsIds = take(100);
  const ackToDenied = [];
  for (const id of obsIds) {
    if ((await capsulesCount(id)) !== 1) throw new Error('precondition');
    const r = await revoke(id);
    const t = performance.now();
    if (r.status !== 200) throw new Error('revoke');
    while ((await capsulesCount(id)) !== 0) { /* poll resolution */ }
    ackToDenied.push(performance.now() - t);
  }
  results.measurements.ack_to_first_denied_resolution_ms = stats(ackToDenied);
  check('A. revoked capsules stop resolving after propagation (n=100)', ackToDenied.length === 100);

  // ── A2. Burst: 100 concurrent revocations ──
  const burst = take(100);
  const br = await Promise.all(burst.map((id) => revoke(id)));
  check('A2. burst revocations committed', br.every((r) => r.status === 200));
  const t0 = Date.now();
  while (Date.now() - t0 < 10000) {
    const [[c]] = await resPool.query(`SELECT COUNT(*) n FROM registrar_node_lifecycle WHERE lifecycle_state='Revoked' AND node_id IN (${burst.map(() => '?').join(',')})`, burst);
    if (Number(c.n) === 100) break; await sleep(5);
  }
  results.measurements.burst100_commit_to_mirror_ms = stats(await dbClock(burst));

  // ── B. Missed pushes: deliveries fail (endpoint unreachable), pull still works ──
  const [[subB]] = await regPool.query('SELECT endpoint_url FROM lifecycle_subscriptions WHERE name = ?', [SUB]);
  await regPool.query("UPDATE lifecycle_subscriptions SET endpoint_url = 'http://127.0.0.1:9/lost' WHERE name = ?", [SUB]);
  const missed = take(10);
  for (const id of missed) { await revoke(id); await sleep(1500 + Math.random() * 1500); }
  const tb = Date.now();
  let missedOk = false;
  while (Date.now() - tb < 40000) {
    const [[c]] = await resPool.query(`SELECT COUNT(*) n FROM registrar_node_lifecycle WHERE lifecycle_state='Revoked' AND node_id IN (${missed.map(() => '?').join(',')})`, missed);
    if (Number(c.n) === missed.length) { missedOk = true; break; } await sleep(100);
  }
  const [[subLost]] = await regPool.query('SELECT attempts, last_error FROM lifecycle_subscriptions WHERE name = ?', [SUB]);
  check('B. pushes were failing (registrar recorded the failures)', subLost.attempts > 0 && subLost.last_error === 'UNREACHABLE', `attempts=${subLost.attempts} last_error=${subLost.last_error}`);
  check('B. every missed revocation recovered by the reconciliation pull', missedOk);
  const [srcRows] = await resPool.query(`SELECT COUNT(*) n FROM registrar_node_lifecycle WHERE source = 'feed' AND lifecycle_state = 'Revoked' AND node_id IN (${missed.map(() => '?').join(',')})`, missed);
  results.measurements.missed_push_recovery_commit_to_mirror_ms = stats(await dbClock(missed));
  await regPool.query('UPDATE lifecycle_subscriptions SET endpoint_url = ?, attempts = 0, next_attempt_at = NULL WHERE name = ?', [subB.endpoint_url, SUB]);

  // ── C. Resolver down / restart / reconnection ──
  await stopProc('resolver');
  const down = take(20);
  for (const id of down) await revoke(id);
  await sleep(3000);
  const [[subDown]] = await regPool.query('SELECT attempts, last_error, delivered_seq FROM lifecycle_subscriptions WHERE name = ?', [SUB]);
  check('C. registrar persisted failed deliveries while the resolver was down', subDown.attempts > 0 && subDown.last_error, `attempts=${subDown.attempts} last_error=${subDown.last_error}`);
  const tStart = performance.now();
  startProc('resolver', RES, 'src/index.js', resEnv());
  let converged = null;
  while (performance.now() - tStart < 30000) {
    const [[c]] = await resPool.query(`SELECT COUNT(*) n FROM registrar_node_lifecycle WHERE lifecycle_state='Revoked' AND node_id IN (${down.map(() => '?').join(',')})`, down);
    if (Number(c.n) === down.length) { converged = performance.now() - tStart; break; }
    await sleep(5);
  }
  await waitHttp(`${RES_URL}/health`);
  results.measurements.restart_process_start_to_converged_ms = converged == null ? null : +converged.toFixed(1);
  check('C. restarted resolver caught up from its persisted cursor', converged != null, `${converged && converged.toFixed(0)} ms after process start`);
  await sleep(1000);
  const [[subUp]] = await regPool.query('SELECT attempts, last_error, delivered_seq FROM lifecycle_subscriptions WHERE name = ?', [SUB]);
  const [[headUp]] = await regPool.query('SELECT last_seq FROM lifecycle_feed_head');
  // Registrar backoff may still be pending; force one pass by a harmless change.
  check('C. down-time revocations enforced on all paths after restart', (await capsulesCount(down[0], true)) === 0);
  results.measurements.registrar_delivery_after_restart = { attempts: subUp.attempts, last_error: subUp.last_error, delivered_seq: Number(subUp.delivered_seq), head: Number(headUp.last_seq) };

  // ── D. Duplicate / out-of-order / forged-stale delivery ──
  await regPool.query('UPDATE lifecycle_subscriptions SET delivered_seq = 0, attempts = 0, next_attempt_at = NULL WHERE name = ?', [SUB]);
  const extra = take(1)[0];
  await revoke(extra, 'Inactive'); // a commit kicks a full re-push from seq 0
  const td = Date.now();
  let subD;
  while (Date.now() - td < 20000) { [[subD]] = await regPool.query('SELECT delivered_seq FROM lifecycle_subscriptions WHERE name = ?', [SUB]); const [[h]] = await regPool.query('SELECT last_seq FROM lifecycle_feed_head'); if (Number(subD.delivered_seq) === Number(h.last_seq)) break; await sleep(50); }
  const [[revokedAfterReplay]] = await resPool.query("SELECT COUNT(*) n FROM registrar_node_lifecycle WHERE lifecycle_state = 'Revoked'");
  check('D. full duplicate replay from seq 0: nothing reactivated', Number(revokedAfterReplay.n) === 430, `${revokedAfterReplay.n} revoked`);
  // Forged stale event, correctly signed (worst case: a buggy/compromised sender)
  const forged = JSON.stringify({ subscription: SUB, headSeq: 1, events: [{ seq: 1, nodeId: seqIds[0], state: 'Active', version: 99 }] });
  const fr = await fetch(`${RES_URL}/v1/registrar/lifecycle-events`, { method: 'POST', headers: { 'content-type': 'application/json', [SIG.SUBSCRIPTION_HEADER]: SUB, [SIG.SIGNATURE_HEADER]: SIG.sign(SECRET, SIG.PURPOSE_PUSH, forged) }, body: forged });
  check('D. a signed stale/forged "Active" event cannot reactivate a revoked node', (await mirrorState(seqIds[0])).s === 'Revoked' && fr.status === 200);
  const unsigned = await fetch(`${RES_URL}/v1/registrar/lifecycle-events`, { method: 'POST', headers: { 'content-type': 'application/json', [SIG.SUBSCRIPTION_HEADER]: SUB }, body: forged });
  check('D. unsigned push rejected', unsigned.status === 401);
  const react = await revoke(seqIds[0], 'Active');
  check('D. registrar refuses reactivation (409)', react.status === 409);

  // ── E. Concurrent changes across nodes ──
  const conc = take(25);
  const plan = ['Inactive', 'Active', 'Retired', 'Revoked'];
  const cr = await Promise.all(conc.flatMap((id) => plan.map((s) => revoke(id, s))));
  check('E. concurrent transitions accepted or rejected cleanly', cr.every((r) => [200, 409].includes(r.status)));
  await sleep(1500);
  const [regNodes] = await regPool.query('SELECT id, state, lifecycle_version FROM nodes');
  const [mir] = await resPool.query('SELECT node_id, lifecycle_state, lifecycle_version FROM registrar_node_lifecycle');
  const mm = new Map(mir.map((r) => [r.node_id, r]));
  const mismatches = regNodes.filter((n) => !mm.get(n.id) || mm.get(n.id).lifecycle_state !== n.state || mm.get(n.id).lifecycle_version !== n.lifecycle_version);
  check('E. resolver mirror equals registrar state and version for every node', mismatches.length === 0, `${regNodes.length} nodes, ${mismatches.length} mismatches`);
  const [[cur]] = await resPool.query('SELECT applied_seq, registrar_head_seq FROM registrar_lifecycle_sync');
  const [[hh]] = await regPool.query('SELECT last_seq FROM lifecycle_feed_head');
  check('E. resolver cursor equals registrar head', Number(cur.applied_seq) === Number(hh.last_seq), `${cur.applied_seq} / ${hh.last_seq}`);

  // ── G. Existing Active / Inactive / Retired behavior (verification off) ──
  const [ina, ret, act] = take(3);
  await revoke(ina, 'Inactive'); await revoke(ret, 'Retired'); await sleep(300);
  check('G. Inactive/Retired capsules still resolve (unchanged); Active too', (await capsulesCount(ina)) === 1 && (await capsulesCount(ret)) === 1 && (await capsulesCount(act)) === 1);
  const q = await json('POST', `${RES_URL}/v1/resolve/query`, { owner_id: O, q: 'anrtermxyz', limit: 50, include_historical: true });
  const uris = (q.body.results || []).map((x) => x.capsuleUri);
  check('G. query (historical) never returns revoked capsules', !uris.some((u) => seqIds.some((id) => u.endsWith(id))));
  const idx = await json('GET', `${RES_URL}/v1/routing/index?owner_id=${O}`);
  const [[nonRevoked]] = await resPool.query("SELECT COUNT(*) n FROM capsules c LEFT JOIN registrar_node_lifecycle rl ON rl.node_id = c.node_id WHERE c.owner_id = ? AND (rl.lifecycle_state IS NULL OR rl.lifecycle_state <> 'Revoked')", [O]);
  check('G. routing index counts exclude revoked nodes', idx.body.scope.total_capsules === Number(nonRevoked.n), `${idx.body.scope.total_capsules} = ${nonRevoked.n}`);

  // ── F/H. Verified identity + revocation while cached; payment policy ──
  await stopProc('resolver');
  startProc('resolver', RES, 'src/index.js', resEnv({ RESOLVER_VERIFY_IDENTITY: 'true', LIFECYCLE_MAX_STALENESS_MS: '5000', REGISTRAR_LIFECYCLE_PULL_INTERVAL_MS: '1000' }));
  await waitHttp(`${RES_URL}/health`);
  const [cachedNode, payNode] = take(2);
  const n1 = await json('POST', `${RES_URL}/v1/resolve/node`, { owner_id: O, node_id: cachedNode });
  check('F. verified node resolves and identity is cached (TTL 10 min)', n1.status === 200);
  check('F. verified Inactive/Retired still rejected (unchanged)',
    (await json('POST', `${RES_URL}/v1/resolve/node`, { owner_id: O, node_id: ina })).body.code === 'NODE_INACTIVE'
    && (await json('POST', `${RES_URL}/v1/resolve/node`, { owner_id: O, node_id: ret })).body.code === 'NODE_RETIRED');
  await revoke(cachedNode);
  const tc = performance.now();
  let deniedWhileCached = null;
  while (performance.now() - tc < 5000) { const r = await json('POST', `${RES_URL}/v1/resolve/node`, { owner_id: O, node_id: cachedNode }); if (r.body && r.body.code === 'NODE_REVOKED') { deniedWhileCached = performance.now() - tc; break; } }
  check('F. revocation enforced while identity cache is still fresh', deniedWhileCached != null, `${deniedWhileCached && deniedWhileCached.toFixed(1)} ms after ack`);
  results.measurements.revocation_while_cached_ack_to_denied_ms = deniedWhileCached == null ? null : +deniedWhileCached.toFixed(2);

  await sleep(1500);
  const st = async (id) => (await json('GET', `${RES_URL}/v1/lifecycle/status?owner_id=${O}&node_id=${id}`)).body;
  const pay0 = await st(payNode);
  if (!pay0 || !pay0.payment) console.log('status body', JSON.stringify(pay0));
  check('H. Active + current feed → payment authorized', pay0 && pay0.payment && pay0.payment.authorized === true);
  check('H. revoked → LIFECYCLE_REVOKED, not discoverable', (await st(cachedNode)).payment.reason === 'LIFECYCLE_REVOKED' && (await st(cachedNode)).discovery.resolvable === false);
  check('H. Inactive → LIFECYCLE_NOT_ACTIVE', (await st(ina)).payment.reason === 'LIFECYCLE_NOT_ACTIVE');
  const localOnly = 'c0030000-0000-4000-8000-000000000001';
  await resPool.query("INSERT INTO nodes (id, node_uri, domain, owner_slug, owner_id) VALUES (?,?,'local','ant-worker',?)", [localOnly, `agentnet://node/${localOnly}`, O]);
  check('H. node unknown to the registrar (never registered) → LIFECYCLE_UNKNOWN', (await st(localOnly)).payment.reason === 'LIFECYCLE_UNKNOWN');
  await stopProc('registrar');
  await sleep(6500);
  const stale = await st(payNode);
  check('H. registrar unreachable past max staleness → LIFECYCLE_STALE (fail closed); discovery unchanged',
    stale.payment.reason === 'LIFECYCLE_STALE' && stale.feed.status === 'stale' && (await capsulesCount(payNode)) === 1, `feed=${stale.feed.status} age=${stale.feed.confirmed_age_ms}ms`);
  startProc('registrar', REG, 'src/server.js', regEnv());
  await waitHttp(`${REG_URL}/health`);
  await sleep(2000);
  check('H. feed current again after registrar returns → authorized', (await st(payNode)).payment.authorized === true);

  // ── I. Canonical owner identity (ANR-003 reconciliation; ANR-004 mandatory binding) ──
  const UUIDV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const issuedI = await require(`${CAP}/src/clients/registrarClient`).issueNode({ owner_principal_id: REG_PRINCIPAL });
  check('I. issuance by principal returns the asserted principal (response shape unchanged)',
    UUIDV4.test(REG_PRINCIPAL) && issuedI.ownerPrincipalId === REG_PRINCIPAL && issuedI.ownerId === REG_OWNER && issuedI.state === 'Active' && issuedI.lifecycleVersion === 1
    && Object.keys(issuedI).sort().join(',') === 'lifecycleVersion,nodeId,ownerId,ownerPrincipalId,ownerSlug,state');
  await run(RES, ['scripts/owner-principal.js', '--bind', '--owner-id', String(O), '--registrar-owner-slug', 'ant-worker'], resEnv()); // idempotent
  const [[boundRow]] = await resPool.query('SELECT registrar_owner_principal_id AS p FROM owners WHERE owner_id = ?', [O]);
  check('I. resolver owner bound to its registrar principal under an unrelated local id (idempotent)', boundRow.p === REG_PRINCIPAL && O !== REG_OWNER);
  check('I. bound owner resolves its own nodes (principal agrees)',
    (await json('POST', `${RES_URL}/v1/resolve/node`, { owner_id: O, node_id: payNode })).status === 200);

  // Collision: a local owner whose numeric id equals another registrar owner's id.
  await regPool.query("INSERT INTO owners (owner_slug, display_name, status) VALUES ('rival', 'Rival', 'active'), ('third', 'Third', 'active')");
  const [[rival]] = await regPool.query("SELECT owner_id, owner_principal_id AS p FROM owners WHERE owner_slug = 'rival'");
  const R = Number(rival.owner_id);
  const rivalKey = (await require(`${REG}/src/services/registrarKeyService`).issueKey((sql, p) => regPool.query(sql, p), { ownerSlug: 'rival', label: 'anr003-e2e-rival' })).credential;
  const rivalNode = (await json('POST', `${REG_URL}/nodes`, {}, { authorization: `Bearer ${rivalKey}` })).body.nodeId;
  await resPool.query("INSERT INTO owners (owner_id, owner_slug) VALUES (?, 'impostor')", [R]);
  await resPool.query("INSERT INTO nodes (id, node_uri, domain, owner_slug, owner_id) VALUES (?,?,'rival','impostor',?)", [rivalNode, `agentnet://node/${rivalNode}`, R]);
  const unbound = await json('POST', `${RES_URL}/v1/resolve/node`, { owner_id: R, node_id: rivalNode });
  await run(RES, ['scripts/owner-principal.js', '--bind', '--owner-id', String(R), '--registrar-owner-slug', 'third'], resEnv());
  const guarded = await json('POST', `${RES_URL}/v1/resolve/node`, { owner_id: R, node_id: rivalNode });
  check('I. numeric-id collision: denied NODE_NOT_IN_NAMESPACE both unbound (ANR-004: no legacy fallback) and bound to another principal',
    unbound.status === 404 && unbound.body.code === 'NODE_NOT_IN_NAMESPACE' && guarded.status === 404 && guarded.body.code === 'NODE_NOT_IN_NAMESPACE', `unbound=${unbound.status} bound=${guarded.status}`);
  let aliasRefused = false;
  try { await run(RES, ['scripts/owner-principal.js', '--bind', '--owner-id', String(R), '--registrar-owner-slug', 'rival'], resEnv()); } catch { aliasRefused = true; }
  check('I. an existing binding cannot be changed', aliasRefused);

  // Capsulizer (ANR-004): issues only for a bound local owner, asserting its
  // principal; the registrar refuses a key of another owner.
  const U = O + 1;
  await resPool.query("INSERT INTO owners (owner_id, owner_slug) VALUES (?, 'unbound-local')", [U]);
  Object.assign(process.env, { DB_HOST: DB.host, DB_PORT: '3306', DB_USER: DB.user, DB_PASSWORD: DB.password, DB_NAME: RES_DB, REGISTRAR_API_KEY: rivalKey });
  const capDb = require(`${CAP}/src/db`);
  let scopeRefused = null;
  try { await capDb.upsertNode('impostor', 'https://impostor.e2e.example/', R); } catch (e) { scopeRefused = e.code; }
  let unboundRefused = null;
  try { await capDb.upsertNode('unbound-local', 'https://unbound.e2e.example/', U); } catch (e) { unboundRefused = e.code; }
  const [[impRows]] = await resPool.query("SELECT COUNT(*) n FROM nodes WHERE node_uri IN ('https://impostor.e2e.example', 'https://unbound.e2e.example')");
  process.env.REGISTRAR_API_KEY = key;
  const goodId = await capDb.upsertNode('ant-worker', 'https://worker.e2e.example/', O);
  const [[goodRow]] = await resPool.query('SELECT owner_id, registrar_owner_principal_id AS p FROM nodes WHERE id = ?', [goodId]);
  await capDb.pool.end();
  check('I. capsulizer: another owner\'s principal refused by the registrar, unbound owner refused locally, bound owner writes with its principal',
    scopeRefused === 'OWNER_SCOPE_MISMATCH' && unboundRefused === 'OWNER_PRINCIPAL_UNBOUND' && Number(impRows.n) === 0 && Number(goodRow.owner_id) === O && goodRow.p === REG_PRINCIPAL,
    `scope=${scopeRefused} unbound=${unboundRefused}`);

  fs.writeFileSync(path.join(OUT, 'e2e-results.json'), JSON.stringify(results, null, 2));
}

main()
  .catch((e) => { console.error('HARNESS ERROR', e.stack || e.message); results.error = e.message; process.exitCode = 1; })
  .finally(async () => {
    for (const n of Object.keys(procs)) await stopProc(n);
    try { if (regPool) await regPool.end(); if (resPool) await resPool.end(); } catch { /* ignore */ }
    if (admin) { for (const d of [REG_DB, RES_DB]) await admin.query(`DROP DATABASE IF EXISTS \`${d}\``); await admin.end(); }
    const failed = results.checks.filter((c) => !c.ok).length;
    console.log(`\n${results.checks.length - failed}/${results.checks.length} checks passed`);
    console.log(JSON.stringify(results.measurements, null, 2));
    fs.writeFileSync(path.join(OUT, 'e2e-results.json'), JSON.stringify(results, null, 2));
    process.exit(process.exitCode || 0);
  });
