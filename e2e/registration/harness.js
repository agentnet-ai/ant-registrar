// ANR-005 end-to-end demonstration: principal/agent registration and Scope
// Capsule publication for the synthetic Acme POC (scratch DBs only).
// Run: node e2e/registration/harness.js   (~30 s; not part of npm test)
//
// SYNTHETIC THROUGHOUT. No payment is initiated: the $475 transaction is only
// compared with the scope. The FI and the representative are key pairs
// generated in this process and discarded with it.
//
// Real processes, as in e2e/identity: ant-registrar and ant-resolver-public,
// each on its own scratch MySQL database on the local server, connected by the
// signed lifecycle feed and the signed agent binding. Operator steps use the
// repositories' own CLIs. Every connection setting is explicit, so no .env can
// redirect it. The scratch databases are dropped at the end.
'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { performance } = require('perf_hooks');

const REG = path.resolve(__dirname, '..', '..');
const RES = process.env.ANR_RESOLVER_DIR || path.resolve(REG, '..', '..', 'ant-resolver-public');
const OUT = process.env.ANR_E2E_OUT || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
require(`${REG}/node_modules/dotenv`).config({ path: `${REG}/.env`, quiet: true });
const mysql = require(`${REG}/node_modules/mysql2/promise`);
const mvrs = require(`${REG}/src/mvrs`);
const authority = require(`${REG}/src/mvrs/scopeAuthority`);
const { createAcme, newKey, usd, FI } = require(`${REG}/src/mvrs/syntheticAcme`);

const DB = { host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD };
if (!['localhost', '127.0.0.1', '::1'].includes(DB.host)) throw new Error('loopback only');
const REG_DB = 'anr005_e2e_registrar_test';
const RES_DB = 'anr005_e2e_resolver_test';
const REG_URL = 'http://127.0.0.1:46502';
const RES_URL = 'http://127.0.0.1:46575';
const SUB = 'resolver-anr005-e2e';
const SECRET = crypto.randomBytes(32).toString('hex'); // throwaway, never printed
const STALENESS_MS = 4000; // short, so the fail-closed case is quick to reach

const env = (db, extra) => ({
  PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: '', DB_HOST: DB.host, DB_PORT: String(DB.port), DB_USER: DB.user, DB_PASSWORD: DB.password,
  DB_NAME: db, DB_SSL: 'false', NODE_ENV: 'development', APP_ENV: 'development', RESOLVER_MODE: 'sandbox', ...extra,
});
const regEnv = env(REG_DB, { PORT: '46502', LIFECYCLE_SECRET_E2E: SECRET });
const resEnv = env(RES_DB, {
  PORT: '46575', REDIS_ENABLED: 'false', REDIS_REQUIRED: 'false', REGISTRAR_BASE_URL: REG_URL, RESOLVER_VERIFY_IDENTITY: 'true',
  REGISTRAR_LIFECYCLE_SUBSCRIPTION: SUB, REGISTRAR_LIFECYCLE_SECRET: SECRET, REGISTRAR_LIFECYCLE_PULL_INTERVAL_MS: '1000', LIFECYCLE_MAX_STALENESS_MS: String(STALENESS_MS),
});

const results = { synthetic: true, payment_initiated: false, checks: [], measurements: {} };
const check = (step, name, ok, detail = '') => { results.checks.push({ step, name, ok: Boolean(ok), detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${step}. ${name}${detail ? `  [${detail}]` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = (a) => { const s = [...a].sort((x, y) => x - y); const p = (q) => +s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)].toFixed(3); return { n: s.length, p50: p(0.5), p95: p(0.95), p99: p(0.99) }; };

const procs = {};
function start(name, cwd, script, e) {
  const log = fs.openSync(path.join(OUT, `${name}.log`), 'a');
  procs[name] = spawn(process.execPath, [script], { cwd, env: e, stdio: ['ignore', log, log] });
}
async function stop(name) { const c = procs[name]; delete procs[name]; if (!c || c.exitCode !== null) return; c.kill('SIGKILL'); await new Promise((r) => c.once('exit', r)); }
async function up(url) { for (let i = 0; i < 400; i += 1) { try { if ((await fetch(`${url}/health`)).status < 500) return; } catch { /* not yet */ } await sleep(50); } throw new Error(`timeout: ${url}`); }
const run = (cwd, args, e) => new Promise((ok, no) => execFile(process.execPath, args, { cwd, env: e }, (x, o, er) => (x ? no(new Error(String(er || o).slice(-400))) : ok(o))));
async function call(method, url, body, key) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, text, body: JSON.parse(text) };
}
const codeOf = (r) => (r.body.error && r.body.error.code) || r.body.code || null;
const is = (r, status, code) => r.status === status && codeOf(r) === code;
const show = (...rs) => rs.map((r) => `${r.status}${codeOf(r) ? `:${codeOf(r)}` : ''}`).join(' ');

let admin; let regPool; let resPool;

async function main() {
  admin = await mysql.createConnection({ ...DB, multipleStatements: true });
  for (const d of [REG_DB, RES_DB]) await admin.query(`DROP DATABASE IF EXISTS \`${d}\`; CREATE DATABASE \`${d}\``);
  await Promise.all([run(REG, ['scripts/migrate.js'], regEnv), run(RES, ['scripts/initDb.js'], resEnv)]);
  regPool = mysql.createPool({ ...DB, database: REG_DB, connectionLimit: 3 });
  resPool = mysql.createPool({ ...DB, database: RES_DB, connectionLimit: 3 });

  // Operator setup: owners, keys, subscription. No HTTP route can do these.
  await regPool.query("INSERT INTO owners (owner_slug, display_name) VALUES ('acme', 'Acme Purchasing LLC (synthetic)'), ('rival', 'Rival (synthetic)')");
  const P = Object.fromEntries((await regPool.query('SELECT owner_slug s, owner_principal_id p FROM owners'))[0].map((r) => [r.s, r.p]));
  const regKeys = require(`${REG}/src/services/registrarKeyService`);
  const K = {};
  for (const s of ['acme', 'rival']) K[s] = (await regKeys.issueKey((a, b) => regPool.query(a, b), { ownerSlug: s, label: 'anr005-e2e' })).credential;
  await run(REG, ['scripts/lifecycle-subscriber.js', '--add', '--name', SUB, '--url', `${RES_URL}/v1/registrar/lifecycle-events`, '--secret-ref', 'LIFECYCLE_SECRET_E2E'], regEnv);
  await resPool.query("INSERT INTO owners (owner_id, owner_slug) VALUES (501, 'acme-local'), (502, 'rival-local')");
  Object.assign(process.env, { DATABASE_URL: '' });
  const pubKeys = require(`${RES}/src/services/publisherKeyService`);
  const PK = {};
  for (const [s, id] of [['acme', 501], ['rival', 502]]) PK[s] = (await pubKeys.issueKey((a, b) => resPool.query(a, b), { ownerId: id, label: 'anr005-e2e' })).credential;

  start('registrar', REG, 'src/server.js', regEnv);
  start('resolver', RES, 'src/index.js', resEnv);
  await Promise.all([up(REG_URL), up(RES_URL)]);
  for (const [s, id] of [['acme', '501'], ['rival', '502']]) await run(RES, ['scripts/owner-principal.js', '--bind', '--owner-id', id, '--registrar-owner-slug', s], resEnv);

  const acme = createAcme({ principalId: P.acme });
  const reg = (kind, body, who = 'acme') => call('POST', `${REG_URL}/v1/registrations/${kind}`, body, K[who]);
  const publish = (b, who = 'acme') => call('POST', `${RES_URL}/v1/publish/${b.supersedes ? 'capsule-version' : 'capsule'}`, b, PK[who]);
  const resolve = (a, extra = {}, who = 'acme') => call('POST', `${RES_URL}/v1/resolve/scope`, { agent_id: a.agentId, ...extra }, PK[who]);
  const verify = (a, s, tx = {}) => call('POST', `${RES_URL}/v1/resolve/scope/verify`, { agent_id: a.agentId, version: s.version, content_digest: s.contentDigest.value, transaction: acme.transaction(tx) }, PK.acme);
  const count = async (pool, table) => Number((await pool.query(`SELECT COUNT(*) n FROM ${table}`))[0][0].n);

  // ── 1. Principal ──
  const mismatch = await reg('principal', acme.principalRequest(), 'rival');
  const pr = await reg('principal', acme.principalRequest());
  check(1, 'Acme Purchasing LLC registered under its Registrar-issued principal id; synthetic KYB and authority references', pr.status === 201 && pr.body.record.principalId === P.acme && mvrs.validateRecord(pr.body.record).valid, show(pr));
  check(1, 'NEGATIVE principal mismatch: another owner\'s key cannot register this principal', is(mismatch, 403, 'OWNER_SCOPE_MISMATCH'), show(mismatch));

  // ── 2. Agent + Node ──
  const nodes0 = await count(regPool, 'nodes');
  const unapproved = await reg('agents', acme.agentRequest({}, { approver: newKey('stranger-key-1') }));
  const request = acme.agentRequest();
  const ar = await reg('agents', request);
  const agent = ar.body.record;
  const replay = await reg('agents', request);
  check(2, 'Acme Purchasing Agent 01 registered for vendor purchasing; Registrar issued its Node in the same transaction', ar.status === 201 && agent.declaredPurpose.purposeCodes[0] === 'procurement' && (await count(regPool, 'nodes')) === nodes0 + 1, show(ar));
  check(2, 'NEGATIVE unapproved agent refused, no Node issued', is(unapproved, 403, 'REPRESENTATIVE_APPROVAL_INVALID'), show(unapproved));
  check(2, 'NEGATIVE replayed registration returns the same agent and Node', replay.status === 200 && replay.body.record.nodeId === agent.nodeId, show(replay));
  const nr = await call('POST', `${RES_URL}/v1/publish/node-request`, { node_id: agent.nodeId, publisher: 'synthetic-acme-publisher', domain: 'acme.invalid' }, PK.acme);
  check(2, 'the resolver verified and registered the Registrar-issued Node (existing node-request path)', nr.status === 201 && nr.body.owner.owner_principal_id === P.acme, show(nr));

  // ── 3 + 4. Delegation and FI permission ──
  const del = acme.delegation(agent);
  const perm = acme.fiPermission(agent, del.record);
  check(3, 'the authorized representative signed the delegation: $750 / $2,000, card + ACH + stablecoin + wire, Vendors A and B', authority.verifyRecordSignature(del.record, del.signature, acme.keys.rep.jwk) && /SYNTHETIC APPROVAL/.test(del.record.statement));
  const scope = authority.buildScopeCapsule({ delegation: del.record, permission: perm.record });
  const pub = acme.envelope(scope, { delegation: del, fiPermission: perm });
  const beforeTrust = await publish(pub);
  await run(RES, ['scripts/trusted-fi-key.js', '--add', '--fi', FI.partyId, '--key-id', acme.keys.fi.keyId, `--public-x=${acme.keys.fi.jwk.x}`, '--environment', 'synthetic', '--label', 'anr005-e2e'], resEnv);
  const badSig = (r) => ({ ...pub, evidence: { delegation: del, fiPermission: r } });
  const forgedKey = await publish(badSig(acme.signed(perm.record, { ...newKey('x-key-00001'), keyId: acme.keys.fi.keyId })));
  const raised = await publish(badSig({ record: { ...perm.record, restrictions: { ...perm.record.restrictions, perTransactionMax: usd(5000) } }, signature: perm.signature }));
  check(4, 'NEGATIVE forged FI evidence: unknown FI key, wrong key, and an altered limit are all refused', [beforeTrust, forgedKey, raised].every((r) => is(r, 403, 'FI_EVIDENCE_UNTRUSTED')), show(beforeTrust, forgedKey, raised));

  // ── 5. Construction ──
  check(5, 'scope = intersection: $500 per transaction, $2,000 daily, card / ACH / stablecoin, Vendors A and B', authority.checkScopeAuthority({ scope, delegation: del.record, permission: perm.record }).length === 0
    && scope.limits.perTransaction.amountMinor === 50000 && scope.limits.dailyAggregate.amountMinor === 200000 && scope.paymentRails.join() === 'card,ach,stablecoin' && scope.allowedCounterparties.length === 2);
  const expand = async (edit) => publish(acme.publication(agent, { edit }));
  const ex = await Promise.all([
    expand((s) => { s.limits.perTransaction = usd(750); }), expand((s) => { s.limits.dailyAggregate = usd(5000); }), expand((s) => { s.paymentRails.push('wire'); }),
    expand((s) => { delete s.allowedCounterparties; }), expand((s) => { s.validUntil = new Date(Date.parse(s.validUntil) + 86400000).toISOString(); }),
  ]);
  check(5, 'NEGATIVE privilege expansion by the publisher refused: limit, daily limit, rail, beneficiaries, validity', ex.every((r) => r.status === 403 && /^SCOPE_EXCEEDS_/.test(codeOf(r))), show(...ex));

  // ── 6. Publication ──
  const unauthorizedAgent = await publish(acme.publication({ agentId: crypto.randomUUID(), nodeId: agent.nodeId }));
  const wrongOwner = await publish(pub, 'rival');
  check(6, 'NEGATIVE unregistered agent, and a publisher bound to another principal', is(unauthorizedAgent, 403, 'AGENT_NOT_REGISTERED') && is(wrongOwner, 403, 'SCOPE_PRINCIPAL_MISMATCH'), show(unauthorizedAgent, wrongOwner));
  let t = performance.now();
  const p1 = await publish(pub);
  results.measurements.publication_ms = +(performance.now() - t).toFixed(2);
  const again = await publish(pub);
  check(6, 'scope v1 published through /v1/publish/capsule with evidence retained', p1.status === 201 && (await count(resPool, 'scope_publications')) === 1, `${show(p1)} ${results.measurements.publication_ms} ms`);
  check(6, 'NEGATIVE repeated publication refused', is(again, 409, 'SCOPE_ALREADY_PUBLISHED'), show(again));

  // ── 7. Resolution ──
  const own = await resolve(agent);
  const anon = await resolve(agent, {}, 'nobody');
  check(7, 'the owner resolves the full scope by agent identity', own.status === 200 && own.body.scope.contentDigest.value === scope.contentDigest.value && own.body.visibility === 'owner', show(own));
  check(7, 'a public caller learns only that a usable scope exists', anon.status === 200 && anon.body.visibility === 'public' && !/limits|vendor|amountMinor|bank|Pat|Acme/i.test(anon.text), show(anon));
  const caps = await call('POST', `${RES_URL}/v1/resolve/capsules?envelope=true`, { nodeId: agent.nodeId });
  check(7, 'generic capsule resolution never returns it', caps.status === 200 && caps.body.count === 0 && !/amountMinor/.test(caps.text));
  const ok475 = await verify(agent, scope);
  const over = await verify(agent, scope, { amount: usd(525) });
  const vendor = await verify(agent, scope, { counterpartyId: 'synthetic-vendor-x' });
  const wire = await verify(agent, scope, { paymentRail: 'wire' });
  check(7, '$475 to Synthetic Vendor B is within scope; the answer authorizes no payment', ok475.body.within_scope === true && ok475.body.authorizes_payment === false && ok475.body.not_checked.includes('fi_authorization_decision'));
  check(7, 'NEGATIVE $525, an unlisted vendor and wire are outside the scope', [over, vendor, wire].map((r) => r.body.reason).join() === 'AMOUNT_EXCEEDS_SCOPE,COUNTERPARTY_NOT_IN_SCOPE,PAYMENT_RAIL_NOT_IN_SCOPE', [over, vendor, wire].map((r) => r.body.reason).join(' '));

  // ── Versioning and expiry ──
  const b2 = acme.publication(agent, { previous: scope, d: { limits: { perTransaction: usd(490), dailyAggregate: usd(1500) } }, p: { expiresAt: new Date(Date.now() + 9000).toISOString() } });
  const s2 = b2.capsule.data;
  const p2 = await publish(b2);
  const old = await verify(agent, scope);
  check(8, 'v2 supersedes v1; NEGATIVE the superseded v1 is refused', p2.status === 201 && is(old, 409, 'SCOPE_SUPERSEDED') && (await verify(agent, s2)).body.within_scope === true, show(p2, old));

  // ── Performance (while v2 is replaced by a long-lived v3) ──
  const b3 = acme.publication(agent, { previous: s2 });
  const s3 = b3.capsule.data;
  await sleep(Math.max(0, Date.parse(s2.validUntil) - Date.now() + 20));
  const expired = await verify(agent, s2);
  check(8, 'NEGATIVE expired scope refused', is(expired, 403, 'SCOPE_EXPIRED'), show(expired));
  await publish(b3);
  const lat = { lifecycle_status_baseline: [], resolve_scope_public: [], resolve_scope_owner: [], verify_transaction: [] };
  const N = 400;
  for (let i = -40; i < N; i += 1) {
    for (const [k, fn] of [
      ['lifecycle_status_baseline', () => call('GET', `${RES_URL}/v1/lifecycle/status?owner_id=501&node_id=${agent.nodeId}`)],
      ['resolve_scope_public', () => resolve(agent, {}, 'nobody')], ['resolve_scope_owner', () => resolve(agent)], ['verify_transaction', () => verify(agent, s3)],
    ]) {
      t = performance.now();
      const r = await fn();
      if (r.status !== 200) throw new Error(`bench ${k}: ${show(r)}`);
      if (i >= 0) lat[k].push(performance.now() - t); // the first 40 rounds warm up
    }
  }
  results.measurements.http_ms = Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, stats(v)]));
  const tx = acme.transaction();
  t = performance.now();
  for (let i = 0; i < 20000; i += 1) { mvrs.scopeContentDigest(s3); authority.scopeWindowDenial(s3, Date.now()); authority.checkTransaction(s3, tx); }
  results.measurements.pure_scope_check_us = +(((performance.now() - t) / 20000) * 1000).toFixed(1);

  // ── Registrar unavailable: no synchronous dependency, then fail closed ──
  await sleep(1100); // let the feed confirm once more
  await stop('registrar');
  const during = await verify(agent, s3);
  check(9, 'with the Registrar stopped, verification still answers from local state (no synchronous lookup)', during.status === 200 && during.body.within_scope === true, show(during));
  const pubDown = await publish(acme.publication(agent, { previous: s3 }));
  check(9, 'with the Registrar stopped, publication is refused', is(pubDown, 503, 'REGISTRAR_UNAVAILABLE'), show(pubDown));
  await sleep(STALENESS_MS + 300);
  const stale = await verify(agent, s3);
  check(9, 'once lifecycle state is stale, verification fails closed', is(stale, 403, 'LIFECYCLE_STALE'), show(stale));
  start('registrar', REG, 'src/server.js', regEnv);
  await up(REG_URL);
  for (let i = 0; i < 100 && (await verify(agent, s3)).status !== 200; i += 1) await sleep(50);
  check(9, 'it recovers when the feed is current again', (await verify(agent, s3)).body.within_scope === true);

  // ── 10. Revocation, on three agents ──
  const second = async (label) => {
    const key = newKey(`agent-key-${label}`);
    const a = (await reg('agents', acme.agentRequest({ displayName: `Acme Purchasing Agent ${label} (synthetic)` }, { agentKey: key }))).body.record;
    await call('POST', `${RES_URL}/v1/publish/node-request`, { node_id: a.nodeId, publisher: 'synthetic-acme-publisher', domain: `acme-${label}.invalid` }, PK.acme);
    const b = acme.publication(a);
    const r = await publish(b);
    if (r.status !== 201) throw new Error(`setup ${label}: ${show(r)}`);
    return { a, b };
  };
  const [byPrincipal, byFi] = [await second('02'), await second('03')];
  await call('POST', `${RES_URL}/v1/publish/revoke-capsule`, { capsule_uri: byPrincipal.b.capsule.capsule_uri, reason: 'synthetic principal withdrawal' }, PK.acme);
  const r1 = await resolve(byPrincipal.a);
  check(10, 'NEGATIVE scope revoked by the principal', is(r1, 403, 'SCOPE_REVOKED'), show(r1));
  const withdraw = acme.signed({ ...byFi.b.evidence.fiPermission.record, status: 'revoked' }, acme.keys.fi);
  const w = await call('POST', `${RES_URL}/v1/publish/fi-permission-revocation`, withdraw);
  const r2 = await resolve(byFi.a);
  check(10, 'NEGATIVE permission withdrawn by the FI itself, without the principal', w.status === 200 && is(r2, 403, 'FI_PERMISSION_REVOKED'), show(w, r2));

  t = performance.now();
  const rv = await call('POST', `${REG_URL}/nodes/${agent.nodeId}/state`, { state: 'Revoked', reason_code: 'agent_compromised' }, K.acme);
  let r3;
  do { r3 = await verify(agent, s3); } while (r3.status === 200 && performance.now() - t < 5000);
  results.measurements.agent_revocation_to_denial_ms = +(performance.now() - t).toFixed(1);
  check(10, 'NEGATIVE revoked agent/Node: denied through the existing lifecycle feed', rv.status === 200 && is(r3, 403, 'LIFECYCLE_REVOKED'), `${show(r3)} ${results.measurements.agent_revocation_to_denial_ms} ms`);
  const after = await publish(acme.publication(agent, { previous: s3 }));
  const agentView = await call('GET', `${REG_URL}/v1/registrations/agents/${agent.agentId}`, null, K.acme);
  check(10, 'a revoked agent cannot receive a new scope and is shown as revoked', is(after, 409, 'AGENT_NOT_ACTIVE') && agentView.body.record.status === 'revoked', show(after));

  // ── 12. ANR-006 entry controls: record today's behavior on published scopes ──
  // (docs/ANR-006_ENTRY_CONTROLS.md). Operator SQL, because no API exists.
  const held = await second('04');
  const heldScope = held.b.capsule.data;
  const next = () => publish(acme.publication(held.a, { previous: heldScope }));
  await regPool.query("UPDATE owners SET status = 'suspended' WHERE owner_slug = 'acme'");
  await sleep(1500); // longer than the feed pull interval
  const suspended = { published_scope_still_verifies: (await verify(held.a, heldScope)).body.within_scope === true };
  const pubSuspended = await next();
  await regPool.query("UPDATE owners SET status = 'active' WHERE owner_slug = 'acme'");
  check(12, 'a suspended principal cannot publish a new scope', is(pubSuspended, 409, 'AGENT_NOT_ACTIVE'), show(pubSuspended));
  await regPool.query("UPDATE registration_keys SET status = 'revoked' WHERE holder_type = 'representative'");
  await sleep(1500);
  const keyRevoked = { published_scope_still_verifies: (await verify(held.a, heldScope)).body.within_scope === true };
  const pubRevoked = await next();
  const regRevoked = await reg('agents', acme.agentRequest({}, { agentKey: newKey('agent-key-05') }));
  check(12, 'a revoked approval key can approve no new scope and no new agent', is(pubRevoked, 403, 'DELEGATION_UNAUTHORIZED') && is(regRevoked, 403, 'REPRESENTATIVE_APPROVAL_INVALID'), show(pubRevoked, regRevoked));
  results.observations = { principal_suspended: suspended, approval_key_revoked: keyRevoked };
  console.log(`OBSERVED ${JSON.stringify(results.observations)}`);

  // ── Evidence and secrets ──
  const [ev] = await resPool.query('SELECT version, evidence_json e FROM scope_publications WHERE agent_id = ? ORDER BY version', [agent.agentId]);
  const intact = ev.every(({ e }) => authority.verifyRecordSignature(e.delegation.record, e.delegation.signature, acme.keys.rep.jwk) && authority.verifyRecordSignature(e.fiPermission.record, e.fiPermission.signature, acme.keys.fi.jwk));
  check(11, 'retained evidence for every version still verifies against its signers', ev.length === 3 && intact);
  const logs = ['registrar', 'resolver'].map((n) => fs.readFileSync(path.join(OUT, `${n}.log`), 'utf8')).join('');
  check(11, 'no credential, secret or registration detail reached a log', ![SECRET, ...Object.values(K), ...Object.values(PK)].some((s) => logs.includes(s)) && !/Pat Synthetic|synthetic-instrument|"signature"/.test(logs));
}

for (const n of ['registrar', 'resolver']) fs.rmSync(path.join(OUT, `${n}.log`), { force: true });
main()
  .catch((e) => { console.error('HARNESS ERROR', e.stack || e.message); results.error = e.message; })
  .finally(async () => {
    for (const n of Object.keys(procs)) await stop(n);
    for (const p of [regPool, resPool]) if (p) await p.end().catch(() => {});
    if (admin) { for (const d of [REG_DB, RES_DB]) await admin.query(`DROP DATABASE IF EXISTS \`${d}\``); await admin.end(); }
    const failed = results.checks.filter((c) => !c.ok).length;
    console.log(`\n${results.checks.length - failed}/${results.checks.length} checks passed\n${JSON.stringify(results.measurements, null, 2)}`);
    fs.writeFileSync(path.join(OUT, 'registration-e2e-results.json'), `${JSON.stringify(results, null, 2)}\n`);
    process.exit(failed || results.error ? 1 : 0);
  });
