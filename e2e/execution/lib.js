// Shared setup of the ANR-006 harnesses: real ant-registrar and
// ant-resolver-public processes on scratch databases, with a proxy on the
// network path between them. SYNTHETIC THROUGHOUT; no payment is initiated.
'use strict';

const path = require('path');
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const REG = path.resolve(__dirname, '..', '..');
const RES = process.env.ANR_RESOLVER_DIR || path.resolve(REG, '..', '..', 'ant-resolver-public');
const OUT = process.env.ANR_E2E_OUT || path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
require(`${REG}/node_modules/dotenv`).config({ path: `${REG}/.env`, quiet: true });
const mysql = require(`${REG}/node_modules/mysql2/promise`);
const DB = { host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD };
if (!['localhost', '127.0.0.1', '::1'].includes(DB.host)) throw new Error('loopback only');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = (a) => { const s = [...a].sort((x, y) => x - y); const p = (q) => +s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)].toFixed(3); return { n: s.length, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: +s.at(-1).toFixed(3) }; };
const env = (db, extra) => ({
  PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: '', DB_HOST: DB.host, DB_PORT: String(DB.port), DB_USER: DB.user, DB_PASSWORD: DB.password,
  DB_NAME: db, DB_SSL: 'false', NODE_ENV: 'development', APP_ENV: 'development', RESOLVER_MODE: 'sandbox', ...extra,
});
const resolverEnv = (db, { port, registrarUrl, subscription, secret, ...extra }) => env(db, {
  PORT: String(port), REDIS_ENABLED: 'false', REDIS_REQUIRED: 'false', REGISTRAR_BASE_URL: registrarUrl, RESOLVER_VERIFY_IDENTITY: 'true',
  REGISTRAR_LIFECYCLE_SUBSCRIPTION: subscription, REGISTRAR_LIFECYCLE_SECRET: secret, ...extra,
});

const run = (cwd, args, e) => new Promise((ok, no) => execFile(process.execPath, args, { cwd, env: e }, (x, o, er) => (x ? no(new Error(String(er || o).slice(-600))) : ok(o))));
async function call(method, url, body, key) {
  const r = await fetch(url, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, text, body: JSON.parse(text) };
}
async function up(url) { for (let i = 0; i < 1000; i += 1) { try { if ((await fetch(`${url}/health`)).status < 500) return; } catch { /* not yet */ } await sleep(20); } throw new Error(`timeout: ${url}`); }

const procs = {};
function start(name, cwd, script, e) {
  const log = fs.openSync(path.join(OUT, `${name}.log`), 'a');
  procs[name] = spawn(process.execPath, [script], { cwd, env: e, stdio: ['ignore', log, log] });
  fs.closeSync(log);
}
async function stop(name) { const c = procs[name]; delete procs[name]; if (!c || c.exitCode !== null) return; c.kill('SIGKILL'); await new Promise((r) => c.once('exit', r)); }
const stopAll = () => Promise.all(Object.keys(procs).map(stop));

/**
 * TCP proxy. set('open' | 'refuse' | 'drop'): refuse closes connections, drop
 * accepts and never answers (packets lost). Connections made while dropping
 * stay dead after 'open', as on a real network. `requests` counts the paths.
 */
async function proxy(port, target) {
  let mode = 'open';
  const sockets = new Set();
  const requests = new Map();
  const server = net.createServer((a) => {
    if (mode === 'refuse') return a.destroy();
    sockets.add(a);
    a.on('close', () => sockets.delete(a)).on('error', () => {});
    a.dead = mode === 'drop';
    if (a.dead) return a.resume();
    const b = net.connect(target, '127.0.0.1');
    b.on('error', () => a.destroy()).on('close', () => a.destroy());
    a.on('close', () => b.destroy());
    a.on('data', (d) => {
      const m = /^(GET|POST) ([^ ?]+)/.exec(d.toString('latin1', 0, 200));
      if (m) requests.set(m[2], (requests.get(m[2]) || 0) + 1);
      if (!a.dead) b.write(d);
    });
    b.on('data', (d) => { if (!a.dead) a.write(d); });
    return undefined;
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    requests,
    set(next) {
      if (next === 'refuse') for (const s of sockets) s.destroy();
      if (next === 'drop') for (const s of sockets) s.dead = true;
      mode = next;
    },
    close: () => { for (const s of sockets) s.destroy(); return new Promise((r) => server.close(r)); },
  };
}

module.exports = { REG, RES, OUT, DB, mysql, crypto, sleep, stats, env, resolverEnv, run, call, up, start, stop, stopAll, proxy };
