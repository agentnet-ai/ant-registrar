// ANR-004 cross-repository validation: canonical owner principal identity
// and Registrar-only Node issuance (scratch DBs only).
// Run: node e2e/identity/harness.js   (~30 s; not part of npm test)
//
// Real processes: ant-registrar (src/server.js) and ant-resolver-public
// (src/index.js, RESOLVER_VERIFY_IDENTITY=true), each on its own scratch MySQL
// database on the local server; node issuance through the Registrar API, the
// capsulizer's db layer and the resolver's issueAndRegisterNode (the path the
// publication scripts use). Every connection setting is explicit, so no
// repository .env can redirect it. The scratch databases are dropped at the
// end.
//
// Numeric owner ids are deliberately CROSSED between the systems: the
// resolver's "acme" owner has the registrar's "rival" numeric id and vice
// versa, so any residual numeric comparison would show up as a failure.
'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { performance } = require('perf_hooks');

const REG = path.resolve(__dirname, '..', '..');
const RES = process.env.ANR_RESOLVER_DIR || path.resolve(REG, '..', '..', 'ant-resolver-public');
const CAP = process.env.ANR_CAPSULIZER_DIR || path.resolve(REG, '..', 'ant-capsulizer');
const OUT = process.env.ANR_E2E_OUT || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
require(`${REG}/node_modules/dotenv`).config({ path: `${REG}/.env`, quiet: true });
const mysql = require(`${REG}/node_modules/mysql2/promise`);

const DB = { host: process.env.DB_HOST, port: 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD };
if (!['localhost', '127.0.0.1', '::1'].includes(DB.host)) throw new Error('loopback only');
const REG_DB = 'anr004_e2e_registrar_test';
const RES_DB = 'anr004_e2e_resolver_test';
const REG_PORT = 46402;
const RES_PORT = 46475;
const REG_URL = `http://127.0.0.1:${REG_PORT}`;
const RES_URL = `http://127.0.0.1:${RES_PORT}`;
const SECRET = crypto.randomBytes(32).toString('hex'); // throwaway, never printed
const SUB = 'resolver-anr004-e2e';

// In-process modules from the resolver and capsulizer read their settings at
// load time: point them at the scratch databases and this registrar first.
Object.assign(process.env, {
  DATABASE_URL: '', DB_HOST: DB.host, DB_PORT: '3306', DB_USER: DB.user, DB_PASSWORD: DB.password, DB_NAME: RES_DB, DB_SSL: 'false',
  REGISTRAR_BASE_URL: REG_URL, NODE_ENV: 'development', APP_ENV: 'development',
});
const SIG = require(`${RES}/src/services/lifecycleSignature`);

const results = { checks: [], measurements: {} };
const check = (name, ok, detail = '') => { results.checks.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => { const a = [...arr].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1)]; };
const stats = (arr) => ({ n: arr.length, p50: +pct(arr, 50).toFixed(2), p95: +pct(arr, 95).toFixed(2), max: +Math.max(...arr).toFixed(2) });

const baseEnv = (dbName) => ({
  PATH: process.env.PATH, HOME: process.env.HOME,
  DATABASE_URL: '', DB_HOST: DB.host, DB_PORT: '3306', DB_USER: DB.user, DB_PASSWORD: DB.password, DB_NAME: dbName, DB_SSL: 'false',
  NODE_ENV: 'development', APP_ENV: 'development', RESOLVER_MODE: 'sandbox',
});
const regEnv = () => ({ ...baseEnv(REG_DB), PORT: String(REG_PORT), LIFECYCLE_SECRET_E2E: SECRET });
const resEnv = () => ({
  ...baseEnv(RES_DB), PORT: String(RES_PORT), REDIS_ENABLED: 'false', REDIS_REQUIRED: 'false',
  REGISTRAR_BASE_URL: REG_URL, REGISTRAR_LIFECYCLE_SUBSCRIPTION: SUB, REGISTRAR_LIFECYCLE_SECRET: SECRET,
  RESOLVER_VERIFY_IDENTITY: 'true',
});

const procs = {};
function startProc(name, cwd, script, env) {
  const log = fs.openSync(path.join(OUT, `${name}.log`), 'a');
  procs[name] = spawn(process.execPath, [script], { cwd, env, stdio: ['ignore', log, log] });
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
  while (Date.now() - t < ms) { try { if ((await fetch(url)).status < 500) return; } catch { /* not up */ } await sleep(50); }
  throw new Error(`timeout waiting for ${url}`);
}
const run = (cwd, args, env) => new Promise((res, rej) => execFile(process.execPath, args, { cwd, env }, (e, o, er) => (e ? rej(new Error(String(er || o).slice(-400))) : res(o))));
async function json(method, url, body, headers = {}) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
}

let admin; let regPool; let resPool;
const P = {}; // registrar principals by slug
const K = {}; // registrar keys by slug (never printed)
const L = {}; // resolver local owner ids by slug
const PK = {}; // resolver publisher keys by local slug (never printed)

const issue = async (slug, body = {}) => json('POST', `${REG_URL}/nodes`, body, { authorization: `Bearer ${K[slug]}` });
const transition = (slug, id, state) => json('POST', `${REG_URL}/nodes/${id}/state`, { state, reason_code: 'anr004_e2e' }, { authorization: `Bearer ${K[slug]}` });
const register = (local, nodeId, extra = {}) => json('POST', `${RES_URL}/v1/publish/node-request`, { node_id: nodeId, publisher: `${local}-e2e`, domain: `${local}.e2e.example`, ...extra }, { authorization: `Bearer ${PK[local]}` });
const nodeRows = async (id) => (await resPool.query('SELECT owner_id, registrar_owner_principal_id p, identity_source FROM nodes WHERE id = ?', [id]))[0];
const mirror = async (id) => (await resPool.query('SELECT lifecycle_state s, owner_principal_id p FROM registrar_node_lifecycle WHERE node_id = ?', [id]))[0][0] || null;
const status = async (local, id) => (await json('GET', `${RES_URL}/v1/lifecycle/status?owner_id=${L[local]}&node_id=${id}`)).body;
const resolveNode = (local, id) => json('POST', `${RES_URL}/v1/resolve/node`, { owner_id: L[local], node_id: id });
async function waitFor(fn, ms = 5000) { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(20); } return false; }

async function main() {
  admin = await mysql.createConnection({ ...DB, multipleStatements: true });
  for (const d of [REG_DB, RES_DB]) { await admin.query(`DROP DATABASE IF EXISTS \`${d}\``); await admin.query(`CREATE DATABASE \`${d}\``); }

  // Registrar: owners acme and rival, a key each, a lifecycle subscription.
  const regConn = await mysql.createConnection({ ...DB, database: REG_DB, multipleStatements: true });
  try { await require(`${REG}/scripts/migrate`).runMigrations(regConn); } finally { await regConn.end(); }
  regPool = mysql.createPool({ ...DB, database: REG_DB, connectionLimit: 4 });
  await regPool.query("INSERT INTO owners (owner_slug, display_name, status) VALUES ('acme', 'Acme Purchasing LLC (synthetic)', 'active'), ('rival', 'Rival (synthetic)', 'active')");
  const [regOwners] = await regPool.query("SELECT owner_id, owner_slug, owner_principal_id FROM owners WHERE owner_slug IN ('acme', 'rival')");
  const RID = {};
  for (const o of regOwners) { P[o.owner_slug] = o.owner_principal_id; RID[o.owner_slug] = Number(o.owner_id); }
  const keySvc = require(`${REG}/src/services/registrarKeyService`);
  for (const slug of ['acme', 'rival']) K[slug] = (await keySvc.issueKey((s, p) => regPool.query(s, p), { ownerSlug: slug, label: 'anr004-e2e' })).credential;
  await run(REG, ['scripts/lifecycle-subscriber.js', '--add', '--name', SUB, '--url', `${RES_URL}/v1/registrar/lifecycle-events`, '--secret-ref', 'LIFECYCLE_SECRET_E2E'], regEnv());

  // Resolver: full schema (incl. 014 and 015); local owners with CROSSED ids.
  await run(RES, ['scripts/initDb.js'], baseEnv(RES_DB));
  resPool = mysql.createPool({ ...DB, database: RES_DB, connectionLimit: 6 });
  L['acme-local'] = RID.rival; // collides with the registrar's rival id
  L['rival-local'] = RID.acme; // collides with the registrar's acme id
  L['unbound-local'] = 9001;
  for (const [slug, id] of Object.entries(L)) await resPool.query('INSERT INTO owners (owner_id, owner_slug) VALUES (?, ?)', [id, slug]);
  const pkSvc = require(`${RES}/src/services/publisherKeyService`);
  for (const slug of Object.keys(L)) PK[slug] = (await pkSvc.issueKey((s, p) => resPool.query(s, p), { ownerId: L[slug], label: 'anr004-e2e' })).credential;

  startProc('registrar', REG, 'src/server.js', regEnv());
  startProc('resolver', RES, 'src/index.js', resEnv());
  await waitHttp(`${REG_URL}/health`);
  await waitHttp(`${RES_URL}/health`);

  // ── 1. Canonical principal identity and binding ──
  await run(RES, ['scripts/owner-principal.js', '--bind', '--owner-id', String(L['acme-local']), '--registrar-owner-principal-id', P.acme], resEnv());
  await run(RES, ['scripts/owner-principal.js', '--bind', '--owner-id', String(L['rival-local']), '--registrar-owner-slug', 'rival'], resEnv());
  const [bound] = await resPool.query('SELECT owner_slug, owner_id, registrar_owner_principal_id p FROM owners ORDER BY owner_id');
  const b = Object.fromEntries(bound.map((r) => [r.owner_slug, r.p]));
  check('1. resolver owners bound to registrar principals (by principal and by slug), numeric ids crossed',
    b['acme-local'] === P.acme && b['rival-local'] === P.rival && !b['unbound-local'] && L['acme-local'] === RID.rival && L['rival-local'] === RID.acme);
  const byP = await json('GET', `${REG_URL}/v1/owners/principal/${P.acme.toUpperCase()}`);
  const badP = await json('GET', `${REG_URL}/v1/owners/principal/42`);
  check('1. registrar resolves an owner by principal (case-insensitive); a numeric id is not a principal',
    byP.status === 200 && byP.body.ownerSlug === 'acme' && byP.body.ownerPrincipalId === P.acme && badP.status === 400 && badP.body.code === 'OWNER_PRINCIPAL_INVALID',
    `${byP.status}/${badP.status}`);

  // ── 2. Registrar-only issuance with a principal assertion ──
  const before = Number((await regPool.query('SELECT COUNT(*) n FROM nodes'))[0][0].n);
  const own = await issue('acme', { owner_principal_id: P.acme });
  const foreign = await issue('acme', { owner_principal_id: P.rival });
  const notUuid = await issue('acme', { owner_principal_id: String(RID.acme) });
  const after = Number((await regPool.query('SELECT COUNT(*) n FROM nodes'))[0][0].n);
  check('2. registrar issues for the key owner\'s own principal; refuses another principal or a numeric id (nothing issued)',
    own.status === 201 && own.body.ownerPrincipalId === P.acme && foreign.status === 403 && foreign.body.code === 'OWNER_SCOPE_MISMATCH'
      && notUuid.status === 403 && after === before + 1, `${own.status}/${foreign.status}/${notUuid.status}`);

  // ── 3. Resolver registration of Registrar-issued nodes ──
  const acmeNode = own.body.nodeId;
  const lat = [];
  let t = performance.now();
  const reg1 = await register('acme-local', acmeNode);
  lat.push(performance.now() - t);
  const rows1 = await nodeRows(acmeNode);
  check('3. a Registrar-issued node is verified and registered (201), carrying the canonical principal',
    reg1.status === 201 && reg1.body.node_issued === false && reg1.body.issuer === 'ant-registrar' && reg1.body.owner.owner_principal_id === P.acme
      && rows1.length === 1 && Number(rows1[0].owner_id) === L['acme-local'] && rows1[0].p === P.acme && rows1[0].identity_source === 'ant-registrar',
    `${reg1.status}`);
  const reg2 = await register('acme-local', acmeNode);
  check('3. re-registration is idempotent (200, one row)', reg2.status === 200 && reg2.body.already_registered === true && (await nodeRows(acmeNode)).length === 1);

  const forgedId = crypto.randomUUID();
  const forged = await register('acme-local', forgedId);
  const rivalNode = (await issue('rival')).body.nodeId;
  const foreignReg = await register('acme-local', rivalNode);
  const revokedNode = (await issue('acme')).body.nodeId;
  await transition('acme', revokedNode, 'Revoked');
  const revokedReg = await register('acme-local', revokedNode);
  const inactiveNode = (await issue('acme')).body.nodeId;
  await transition('acme', inactiveNode, 'Inactive');
  const inactiveReg = await register('acme-local', inactiveNode);
  const unboundReg = await register('unbound-local', (await issue('acme')).body.nodeId);
  const noId = await register('acme-local', undefined);
  const badId = await register('acme-local', 'node-1');
  const scopeLie = await register('acme-local', (await issue('acme')).body.nodeId, { owner_id: L['rival-local'] });
  const noKey = await json('POST', `${RES_URL}/v1/publish/node-request`, { node_id: acmeNode, publisher: 'x' });
  const code = (r) => r.body?.error?.code || r.body?.code;
  const refusals = {
    forged: [forged, 422, 'NODE_NOT_REGISTERED'],
    foreign: [foreignReg, 403, 'NODE_OWNER_MISMATCH'],
    revoked: [revokedReg, 409, 'NODE_REVOKED'],
    inactive: [inactiveReg, 409, 'NODE_NOT_ACTIVE'],
    unbound_owner: [unboundReg, 403, 'OWNER_PRINCIPAL_UNBOUND'],
    no_node_id: [noId, 400, 'NODE_ID_REQUIRED'],
    malformed_id: [badId, 400, 'NODE_ID_INVALID'],
    body_owner_scope_lie: [scopeLie, 403, null],
    no_publisher_key: [noKey, 401, 'PUBLISHER_AUTH_REQUIRED'],
  };
  const bad = Object.entries(refusals).filter(([, [r, s, c]]) => r.status !== s || (c && code(r) !== c)).map(([k, [r]]) => `${k}=${r.status}:${code(r)}`);
  const [[written]] = await resPool.query('SELECT COUNT(*) n FROM nodes WHERE id IN (?,?,?,?)', [forgedId, rivalNode, revokedNode, inactiveNode]);
  check('3. forged, foreign, revoked, inactive, unbound-owner, malformed and unauthenticated registrations refused; nothing written',
    bad.length === 0 && Number(written.n) === 0, bad.join(' ') || `${Object.keys(refusals).length} refusals`);

  // Registration latency (one Registrar identity call per registration).
  for (let i = 0; i < 40; i += 1) {
    const id = (await issue('acme', { owner_principal_id: P.acme })).body.nodeId;
    t = performance.now();
    const r = await register('acme-local', id);
    lat.push(performance.now() - t);
    if (r.status !== 201) throw new Error(`registration ${r.status}`);
  }
  results.measurements.registration_ms = stats(lat);

  // Publication-script path: issue at the Registrar with the owner's key, then register.
  const { issueAndRegisterNode } = require(`${RES}/src/services/nodeRegistrationService`);
  const viaScript = await issueAndRegisterNode({ queryFn: (s, p) => resPool.query(s, p), ownerSlug: 'acme-local', publisher: 'acme-script', domain: 'acme-script.e2e.example', registrarKey: K.acme });
  let wrongKey = null;
  try { await issueAndRegisterNode({ queryFn: (s, p) => resPool.query(s, p), ownerSlug: 'acme-local', publisher: 'x', registrarKey: K.rival }); } catch (e) { wrongKey = e.code; }
  check('3. publication-script path: issue with the owner\'s registrar key and register; another owner\'s key is refused by the registrar',
    viaScript.ownerPrincipalId === P.acme && !viaScript.alreadyRegistered && wrongKey === 'OWNER_SCOPE_MISMATCH', `wrong key=${wrongKey}`);

  // ── 4. Feed carries the principal into the mirror (write-once) ──
  await waitFor(async () => ((await mirror(rivalNode)) || {}).p === P.rival);
  const [[sub]] = await regPool.query('SELECT delivered_seq FROM lifecycle_subscriptions WHERE name = ?', [SUB]);
  const [feedRows] = await regPool.query('SELECT e.node_id, o.owner_principal_id p FROM lifecycle_events e JOIN owners o ON o.owner_id = e.owner_id');
  const [mirrorRows] = await resPool.query('SELECT node_id, owner_principal_id p FROM registrar_node_lifecycle');
  const mp = new Map(mirrorRows.map((r) => [r.node_id, r.p]));
  const missing = feedRows.filter((r) => mp.get(r.node_id) !== r.p);
  check('4. every registrar node reaches the resolver mirror with its owner principal (including nodes never registered locally)',
    missing.length === 0 && mirrorRows.length === new Set(feedRows.map((r) => r.node_id)).size, `${mirrorRows.length} mirror rows, ${missing.length} wrong, delivered_seq=${sub.delivered_seq}`);
  const f = await fetch(`${REG_URL}/v1/lifecycle/events?after=0&limit=50`, { headers: { [SIG.SUBSCRIPTION_HEADER]: SUB, [SIG.SIGNATURE_HEADER]: SIG.sign(SECRET, SIG.PURPOSE_FEED, SIG.feedMessage(SUB, '0', '50')) } });
  const fb = await f.json();
  check('4. signed feed pull: every event carries its owner principal',
    f.status === 200 && fb.events.length > 0 && fb.events.every((e) => feedRows.some((r) => r.node_id === e.nodeId && r.p === e.ownerPrincipalId)), `${fb.events.length} events`);
  let immutable = false;
  try { await resPool.query('UPDATE registrar_node_lifecycle SET owner_principal_id = ? WHERE node_id = ?', [P.rival, acmeNode]); } catch (e) { immutable = /immutable/i.test(e.message); }
  const forgedEvent = JSON.stringify({ subscription: SUB, headSeq: 1, events: [{ seq: 1, nodeId: acmeNode, state: 'Active', version: 1, ownerPrincipalId: P.rival }] });
  await fetch(`${RES_URL}/v1/registrar/lifecycle-events`, { method: 'POST', headers: { 'content-type': 'application/json', [SIG.SUBSCRIPTION_HEADER]: SUB, [SIG.SIGNATURE_HEADER]: SIG.sign(SECRET, SIG.PURPOSE_PUSH, forgedEvent) }, body: forgedEvent });
  check('4. mirrored principal is write-once: SQL update refused by trigger; a signed event naming another principal changes nothing',
    immutable && (await mirror(acmeNode)).p === P.acme);

  // ── 5. Payment requires a consistent identity (local state only) ──
  const okStatus = await status('acme-local', acmeNode);
  check('5. consistent identity + Active + current feed → payment authorized',
    okStatus.identity?.status === 'consistent' && okStatus.identity?.owner_principal_id === P.acme && okStatus.payment?.authorized === true, JSON.stringify(okStatus.payment));
  // Corrupted rows (bypassing registration): a rival-issued node under acme's
  // local owner, and an acme-issued node under the unbound owner.
  const strayUnbound = (await issue('acme')).body.nodeId;
  await resPool.query("INSERT INTO nodes (id, node_uri, domain, owner_slug, owner_id) VALUES (?,?,'stray','acme-local',?), (?,?,'stray','unbound-local',?)",
    [rivalNode, `agentnet://node/${rivalNode}`, L['acme-local'], strayUnbound, `agentnet://node/${strayUnbound}`, L['unbound-local']]);
  await waitFor(async () => ((await mirror(strayUnbound)) || {}).p === P.acme);
  const mm = await status('acme-local', rivalNode);
  const ub = await status('unbound-local', strayUnbound);
  const rvMis = await resolveNode('acme-local', rivalNode);
  const rvUnb = await resolveNode('unbound-local', strayUnbound);
  check('5. identity mismatch → IDENTITY_MISMATCH; unbound owner → IDENTITY_OWNER_UNBOUND (payment fails closed)',
    mm.payment?.reason === 'IDENTITY_MISMATCH' && mm.identity?.status === 'mismatch' && ub.payment?.reason === 'IDENTITY_OWNER_UNBOUND',
    `${mm.payment?.reason}/${ub.payment?.reason}`);
  check('5. verified resolution denies both NODE_NOT_IN_NAMESPACE', rvMis.status === 404 && rvMis.body.code === 'NODE_NOT_IN_NAMESPACE' && rvUnb.status === 404 && rvUnb.body.code === 'NODE_NOT_IN_NAMESPACE');
  const disc = await json('POST', `${RES_URL}/v1/resolve/capsules`, { owner_id: L['acme-local'], nodeId: acmeNode });
  check('5. nonpayment discovery for the consistent node is unaffected', disc.status === 200);

  // ── 6. Numeric-collision: the crossed ids never grant access ──
  // rival-local's numeric id equals the registrar's acme id.
  // Worst case: a stray row places an acme-issued node under rival-local.
  const collReg = await register('rival-local', (await issue('acme')).body.nodeId);
  const strayColl = (await issue('acme')).body.nodeId;
  await resPool.query("INSERT INTO nodes (id, node_uri, domain, owner_slug, owner_id) VALUES (?,?,'collide','rival-local',?)", [strayColl, `agentnet://node/${strayColl}`, L['rival-local']]);
  await waitFor(async () => ((await mirror(strayColl)) || {}).p === P.acme);
  const collRes = await resolveNode('rival-local', strayColl);
  const collPay = await status('rival-local', strayColl);
  check('6. numeric-id collision: an owner whose local id equals the registrar\'s acme id cannot register, resolve or pay for acme\'s nodes',
    collReg.status === 403 && code(collReg) === 'NODE_OWNER_MISMATCH' && collRes.status === 404 && collRes.body.code === 'NODE_NOT_IN_NAMESPACE' && collPay.payment?.reason === 'IDENTITY_MISMATCH',
    `register=${collReg.status} resolve=${collRes.status} pay=${collPay.payment?.reason}`);

  // ── 7. Revocation enforcement on registered nodes ──
  await transition('acme', acmeNode, 'Revoked');
  await waitFor(async () => ((await mirror(acmeNode)) || {}).s === 'Revoked');
  const rvRes = await resolveNode('acme-local', acmeNode);
  const rvPay = await status('acme-local', acmeNode);
  const rvRereg = await register('acme-local', acmeNode);
  check('7. revoked registered node: verified resolution NODE_REVOKED, payment LIFECYCLE_REVOKED, re-registration refused, mirror stays Revoked',
    rvRes.body.code === 'NODE_REVOKED' && rvPay.payment?.reason === 'LIFECYCLE_REVOKED' && rvRereg.status === 409 && code(rvRereg) === 'NODE_REVOKED' && (await mirror(acmeNode)).s === 'Revoked',
    `${rvRes.body.code}/${rvPay.payment?.reason}/rereg=${rvRereg.status}`);

  // ── 8. Capsulizer issues by principal only ──
  Object.assign(process.env, { REGISTRAR_API_KEY: K.acme, ANT_WORKER_OWNER_PRINCIPAL_ID: '' });
  const capDb = require(`${CAP}/src/db`);
  const capId = await capDb.upsertNode('acme-local', 'https://acme-capsulizer.e2e.example/', L['acme-local']);
  const capEnsure = await capDb.ensureNode('agentnet://e2e/acme-ensure', { owner_id: L['acme-local'], owner_slug: 'acme-local', domain: 'acme-ensure.e2e.example' });
  process.env.ANT_WORKER_OWNER_PRINCIPAL_ID = P.rival;
  let cfg = null;
  try { await capDb.upsertNode('acme-local', 'https://acme-cfg.e2e.example/', L['acme-local']); } catch (e) { cfg = e.code; }
  process.env.ANT_WORKER_OWNER_PRINCIPAL_ID = '';
  let unb = null;
  try { await capDb.upsertNode('unbound-local', 'https://unbound.e2e.example/', L['unbound-local']); } catch (e) { unb = e.code; }
  await capDb.pool.end();
  const capRows = await nodeRows(capId);
  const ensureRows = await nodeRows(capEnsure);
  check('8. capsulizer upsertNode and ensureNode issue by principal and record it; config mismatch and unbound owner refused',
    capRows[0]?.p === P.acme && ensureRows[0]?.p === P.acme && cfg === 'OWNER_PRINCIPAL_CONFIG_MISMATCH' && unb === 'OWNER_PRINCIPAL_UNBOUND', `cfg=${cfg} unbound=${unb}`);

  // ── 9. Registrar-only issuance: every resolver node is a registrar node ──
  const [orphans] = await admin.query(`SELECT r.id FROM \`${RES_DB}\`.nodes r LEFT JOIN \`${REG_DB}\`.nodes g ON g.id = r.id WHERE g.id IS NULL`);
  const [[total]] = await resPool.query('SELECT COUNT(*) n FROM nodes');
  check('9. every node row in the resolver was issued by the registrar (no local issuance)', orphans.length === 0 && Number(total.n) > 40, `${total.n} rows, ${orphans.length} not registrar-issued`);

  // ── 10. Registrar unavailable: registration fails closed; cached paths do not call it ──
  const pending = (await issue('acme')).body.nodeId;
  const cachedLive = viaScript.nodeId;
  await resolveNode('acme-local', cachedLive); // warm
  await stopProc('registrar');
  const down = await register('acme-local', pending);
  t = performance.now();
  const cachedRes = await resolveNode('acme-local', cachedLive);
  const cachedMs = performance.now() - t;
  const cachedPay = await status('acme-local', cachedLive);
  check('10. registrar down: registration refused 503 REGISTRAR_UNAVAILABLE, nothing written',
    down.status === 503 && code(down) === 'REGISTRAR_UNAVAILABLE' && (await nodeRows(pending)).length === 0);
  check('10. registrar down: verified resolution and the payment identity decision still answer from cached state',
    cachedRes.status === 200 && cachedPay.identity?.status === 'consistent', `resolve ${cachedMs.toFixed(1)} ms; payment ${cachedPay.payment?.reason || 'authorized'}`);

  fs.writeFileSync(path.join(OUT, 'identity-e2e-results.json'), JSON.stringify(results, null, 2));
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
    fs.writeFileSync(path.join(OUT, 'identity-e2e-results.json'), JSON.stringify(results, null, 2));
    process.exit(failed || process.exitCode ? 1 : 0);
  });
