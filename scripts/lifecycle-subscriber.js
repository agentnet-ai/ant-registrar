#!/usr/bin/env node
// scripts/lifecycle-subscriber.js — operator CLI for lifecycle push subscribers (ANR-003).
//
//   node scripts/lifecycle-subscriber.js --add --name resolver-public \
//        --url https://resolver.example/v1/registrar/lifecycle-events \
//        --secret-ref LIFECYCLE_SECRET_RESOLVER_PUBLIC
//   node scripts/lifecycle-subscriber.js --list
//   node scripts/lifecycle-subscriber.js --disable resolver-public
//   node scripts/lifecycle-subscriber.js --enable  resolver-public
//
// The shared HMAC secret is NEVER stored or printed. --secret-ref names the
// environment variable that holds it on the registrar; the subscribing
// resolver holds the same value in REGISTRAR_LIFECYCLE_SECRET. Generate one
// per subscriber in your secret store (at least 32 characters). Reads DB_*
// from .env.

'use strict';

require('dotenv').config({ quiet: true });
const { getPool } = require('../src/db');

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const fail = (msg) => { throw Object.assign(new Error(msg), { code: 'INVALID_ARGUMENT' }); };

async function main() {
  const pool = getPool();
  try {
    if (process.argv.includes('--list')) {
      const [rows] = await pool.query(
        `SELECT name, endpoint_url, secret_ref, status, delivered_seq, attempts, next_attempt_at,
                last_success_at, last_pull_at, last_error
           FROM lifecycle_subscriptions ORDER BY id`);
      const [[head]] = await pool.query('SELECT last_seq FROM lifecycle_feed_head WHERE id = 1');
      console.log(`feed head seq: ${head ? head.last_seq : 'uninitialized'}`);
      console.table(rows.map((r) => ({ ...r, secret_present: Boolean(process.env[r.secret_ref]) })));
    } else if (process.argv.includes('--add')) {
      const name = arg('--name'); const url = arg('--url'); const ref = arg('--secret-ref');
      if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(name || '')) fail('--name must be a lowercase slug');
      let parsed; try { parsed = new URL(url); } catch { fail('--url must be an absolute URL'); }
      if (!['http:', 'https:'].includes(parsed.protocol)) fail('--url must be http(s)');
      if (!/^[A-Z][A-Z0-9_]{2,127}$/.test(ref || '')) fail('--secret-ref must be an environment variable name');
      await pool.query(
        'INSERT INTO lifecycle_subscriptions (name, endpoint_url, secret_ref) VALUES (?, ?, ?)', [name, url, ref]);
      console.log(`added subscriber ${name}; delivery starts from seq 0 (full replay)`);
      if (!process.env[ref]) console.error(`warning: ${ref} is not set in this environment; delivery will fail until it is`);
    } else if (process.argv.includes('--disable') || process.argv.includes('--enable')) {
      const enable = process.argv.includes('--enable');
      const name = arg(enable ? '--enable' : '--disable');
      const [r] = await pool.query('UPDATE lifecycle_subscriptions SET status = ? WHERE name = ?', [enable ? 'active' : 'disabled', name]);
      console.log(r.affectedRows ? `${enable ? 'enabled' : 'disabled'} ${name}` : `no subscriber named ${name}`);
    } else {
      fail('use --add, --list, --enable or --disable');
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`[lifecycle-subscriber] ${err.code || 'ERROR'}: ${err.message}`);
  process.exit(1);
});
