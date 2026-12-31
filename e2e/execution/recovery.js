// ANR-REC-001: how soon lifecycle evidence is current again after an outage.
// Run alone: node e2e/execution/recovery.js   (~2 min: outages must outlast the
// 15 s pull interval, or the resolver never notices them)
//
// One real Registrar on a scratch database and many instances of the
// resolver's own sync module, each with its own mirror tables and its own
// network path. Pull only: pushes are off, so this is the slow case.
//
//   refuse   connections are refused, then accepted again
//   drop     packets vanish; connections made meanwhile stay dead
//   restart  the Registrar process is killed and started
//
// ANR_BASELINE_RESOLVER_DIR=<checkout of an older resolver> also measures it.
'use strict';

const fs = require('fs');
const path = require('path');
const { REG, RES, OUT, DB, mysql, crypto, sleep, stats, env, resolverEnv, run, up, start, stop, stopAll, proxy } = require('./lib');

const REG_DB = 'anr006_rec_registrar_test';
const RES_DB = 'anr006_rec_resolver_test';
const REG_PORT = 46702;
const SECRET = crypto.randomBytes(32).toString('hex');
const STALE_MS = 10000;
const ROUNDS = 4;
const BASELINE = process.env.ANR_BASELINE_RESOLVER_DIR;
const TABLES = ['registrar_lifecycle_sync', 'registrar_node_lifecycle'];
const regEnv = env(REG_DB, { PORT: String(REG_PORT), LIFECYCLE_SECRET_E2E: SECRET, LIFECYCLE_PUSH_ENABLED: 'false' });

const out = { objective: 'p95 < 2000 ms', pull_only: true, recovery_ms: {}, violations: [] };
let admin; let regPool; const instances = []; let restarted = [];

async function instance(kind, mode, n) {
  const name = `rec-${kind}-${mode}-${n}`;
  const db = `anr006_rec_${kind}_${mode}_${n}_test`;
  await admin.query(`DROP DATABASE IF EXISTS \`${db}\`; CREATE DATABASE \`${db}\``);
  for (const t of TABLES) await admin.query(`CREATE TABLE \`${db}\`.${t} LIKE \`${RES_DB}\`.${t}`);
  await admin.query(`INSERT INTO \`${db}\`.registrar_lifecycle_sync SELECT * FROM \`${RES_DB}\`.registrar_lifecycle_sync`);
  await regPool.query('INSERT INTO lifecycle_subscriptions (name, endpoint_url, secret_ref) VALUES (?, ?, ?)', [name, 'http://127.0.0.1:1/', 'LIFECYCLE_SECRET_E2E']);
  const port = 46710 + instances.length;
  const i = { kind, mode, db, link: null, pool: mysql.createPool({ ...DB, database: db, connectionLimit: 2 }) };
  instances.push(i);
  i.link = await proxy(port, REG_PORT);
  const { createLifecycleSync } = require(path.join(kind === 'old' ? BASELINE : RES, 'src/services/lifecycleSync.js'));
  i.create = () => createLifecycleSync({ getPool: () => i.pool, config: () => ({ baseUrl: `http://127.0.0.1:${port}`, subscription: name, secret: SECRET, pullIntervalMs: 15000, maxStalenessMs: STALE_MS, timeoutMs: 5000 }) });
  i.sync = i.create();
  i.sync.start();
  return i;
}
const confirmedAt = async (i) => Date.parse((await i.sync.health()).lastConfirmedAt || 0);
async function untilConfirmed(i, since) { for (;;) { const at = await confirmedAt(i); if (at >= since) return at - since; await sleep(15); } }
const principal = async (pool, sql, p) => { const [[r]] = await pool.query(sql, p); return r ? { state: r.s, version: Number(r.v) } : { version: 0 }; };
const FACT = 'SELECT lifecycle_state s, lifecycle_version v FROM registrar_node_lifecycle WHERE node_id = ?';
const TRUTH = "SELECT status s, principal_version v FROM owners WHERE owner_principal_id = ?";

async function outages(i, id, record) {
  for (let r = 0; r < ROUNDS; r += 1) {
    i.link.set(i.mode);
    await sleep(15500 + Math.random() * 2500);
    if ((await i.sync.health()).status === 'current') out.violations.push(`${i.db}: stale evidence reported as current`);
    const truth = await principal(regPool, TRUTH, [id]); // changed during the outage
    const restored = Date.now();
    i.link.set('open');
    record(await untilConfirmed(i, restored));
    // The instant evidence is "current" it must include what was missed.
    if ((await principal(i.pool, FACT, [id])).version < truth.version) out.violations.push(`${i.db}: current without the missed event`);
  }
}

async function main() {
  admin = await mysql.createConnection({ ...DB, multipleStatements: true });
  for (const d of [REG_DB, RES_DB]) await admin.query(`DROP DATABASE IF EXISTS \`${d}\`; CREATE DATABASE \`${d}\``);
  await Promise.all([run(REG, ['scripts/migrate.js'], regEnv), run(RES, ['scripts/initDb.js'], resolverEnv(RES_DB, { port: 1, registrarUrl: 'http://127.0.0.1:1', subscription: 'x', secret: SECRET }))]);
  regPool = mysql.createPool({ ...DB, database: REG_DB, connectionLimit: 4 });
  const [[{ id }]] = await regPool.query('SELECT owner_principal_id id FROM owners LIMIT 1');
  start('rec-registrar', REG, 'src/server.js', regEnv);
  await up(`http://127.0.0.1:${REG_PORT}`);
  for (const [kind, n] of [['new', 14], ...(BASELINE ? [['old', 6]] : [])]) for (const mode of ['refuse', 'drop']) for (let k = 0; k < n; k += 1) await instance(kind, mode, k);
  await Promise.all(instances.map((i) => untilConfirmed(i, 1)));

  // The principal keeps changing, so every outage hides something.
  let changing = true;
  const churn = (async () => {
    require(`${REG}/src/db`).setPool(regPool);
    process.env.LIFECYCLE_PUSH_ENABLED = 'false';
    const { setPrincipalStatus } = require(`${REG}/src/services/principalService`);
    const [[{ owner_id: ownerId }]] = await regPool.query('SELECT owner_id FROM owners LIMIT 1');
    for (let s = 'suspended'; changing; s = s === 'active' ? 'suspended' : 'active') { await setPrincipalStatus({ ownerId, status: s, actor: { method: 'operator_cli', keyId: 'recovery' }, reasonCode: 'synthetic_change' }); await sleep(3000); }
  })();

  const samples = {};
  await Promise.all(instances.map(async (i) => { await sleep(Math.random() * 3000); await outages(i, id, (ms) => (samples[`${i.kind}_${i.mode}`] ||= []).push(ms)); }));

  await stop('rec-registrar');
  await sleep(16000);
  start('rec-registrar', REG, 'src/server.js', regEnv);
  await up(`http://127.0.0.1:${REG_PORT}`);
  const back = Date.now();
  await Promise.all(instances.map(async (i) => { (samples[`${i.kind}_registrar_restart`] ||= []).push(Math.max(0, await untilConfirmed(i, back))); }));

  // Resolver restart: a new instance resumes from the stored cursor.
  restarted = instances.filter((i) => i.kind === 'new');
  await Promise.all(restarted.map(async (i) => { await i.sync.stop(); i.sync = i.create(); const t = Date.now(); i.sync.start(); (samples.new_resolver_restart ||= []).push(await untilConfirmed(i, t)); }));
  changing = false;
  await churn;
  for (const [k, a] of Object.entries(samples).sort()) out.recovery_ms[k] = stats(a);
  const all = [...samples.new_refuse, ...samples.new_drop];
  out.recovery_ms.new_all_outages = stats(all);
  out.met = out.recovery_ms.new_all_outages.p95 < 2000 && out.recovery_ms.new_drop.p95 < 2000;
}

fs.rmSync(path.join(OUT, 'rec-registrar.log'), { force: true });
main()
  .catch((e) => { console.error('RECOVERY ERROR', e.stack || e.message); out.error = e.message; })
  .finally(async () => {
    await Promise.all(instances.map(async (i) => { await i.sync.stop().catch(() => {}); if (i.link) await i.link.close(); await i.pool.end().catch(() => {}); }));
    await stopAll();
    if (regPool) await regPool.end().catch(() => {});
    if (admin) { for (const d of [REG_DB, RES_DB, ...instances.map((i) => i.db)]) await admin.query(`DROP DATABASE IF EXISTS \`${d}\``); await admin.end(); }
    console.log(JSON.stringify(out, null, 2));
    fs.writeFileSync(path.join(OUT, 'recovery-results.json'), `${JSON.stringify(out, null, 2)}\n`);
    process.exit(out.error || out.violations.length || !out.met ? 1 : 0);
  });
