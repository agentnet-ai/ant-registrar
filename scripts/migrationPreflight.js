// scripts/migrationPreflight.js
//
// Mandatory migration preflight (docs/DATABASE_MIGRATION_PREFLIGHT.md in
// ant-registrar). Called by the migration commands themselves, so the normal
// path cannot skip it: any failure throws and nothing is migrated.
//
//   local database with tables   back up, restore to a temporary database,
//                                compare the two dumps, triggers included
//   empty database               nothing to lose; allowed
//   any other host               a managed database is backed up by its
//                                provider: refused unless
//                                MIGRATION_VERIFIED_BACKUP names the backup
//                                whose restore was verified
//
// SHARED: byte-identical in ant-registrar and ant-resolver-public.
// Needs the mysql and mysqldump clients. Never prints credentials.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const MAX_DUMP_BYTES = 1024 ** 3;
const LOOPBACK = ['localhost', '127.0.0.1', '::1'];
const fail = (why) => Object.assign(new Error(`${why}. NOTHING WAS MIGRATED.`), { code: 'MIGRATION_PREFLIGHT_FAILED' });

function client(program, args, s, options = {}) {
  const r = spawnSync(program, ['-h', s.host, '-P', String(s.port || 3306), '-u', s.user, ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, MYSQL_PWD: s.password || '' }, maxBuffer: MAX_DUMP_BYTES, ...options,
  });
  if (r.error) throw fail(`${program} could not run (${r.error.code})`);
  if (r.status !== 0) throw fail(`${program} failed: ${String(r.stderr).trim().split('\n').pop().slice(0, 300)}`);
  return r.stdout;
}

// mysqldump writes a single-statement trigger as "...; */;;", which MySQL
// cannot parse. Remove that ";".
function correctTriggers(dump) {
  return Buffer.from(dump.toString('latin1').replace(/(\/\*!50003 TRIGGER (?:(?!\*\/;;)[\s\S])*?);(\s*\*\/;;)/g, '$1$2'), 'latin1');
}

const dump = (s, database) => correctTriggers(client('mysqldump', [
  '--single-transaction', '--routines', '--triggers', '--events', '--hex-blob', '--set-gtid-purged=OFF', '--skip-comments', database,
], s));

/**
 * Back up `s.database`, restore the backup and compare. Returns the backup
 * file. `afterRestore(copyName)` exists for tests.
 */
async function verifiedBackup(s, { directory, log = () => {}, afterRestore = null } = {}) {
  if (!/^[A-Za-z0-9_]{1,40}$/.test(s.database || '')) throw fail('invalid database name');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const dir = directory || path.join(os.homedir(), 'db-backups', `${s.database}-${stamp}-${crypto.randomBytes(2).toString('hex')}`);
  const file = path.join(dir, `${s.database}.sql`);
  if (fs.existsSync(file)) throw fail(`${file} already exists`);

  const original = dump(s, s.database);
  if (original.length === 0) throw fail('the backup is empty');
  // Two dumps cut short at the same place are equal. A complete one ends like this.
  if (!original.toString('latin1').trimEnd().endsWith('SET SQL_NOTES=@OLD_SQL_NOTES */;')) throw fail('the backup is incomplete');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, original, { mode: 0o600, flag: 'wx' });
  log(`backup written: ${file}`);

  const copy = `${s.database}_pf${crypto.randomBytes(3).toString('hex')}_test`;
  const onServer = (sql) => client('mysql', ['-e', sql], s);
  onServer(`CREATE DATABASE \`${copy}\``);
  try {
    client('mysql', [copy], s, { input: fs.readFileSync(file) }); // what is on disk, not what is in memory
    if (afterRestore) await afterRestore(copy);
    if (!dump(s, copy).equals(original)) throw fail('the restored copy differs from the backup');
  } finally {
    onServer(`DROP DATABASE IF EXISTS \`${copy}\``);
  }
  fs.writeFileSync(`${file}.sha256`, `${crypto.createHash('sha256').update(original).digest('hex')}  ${path.basename(file)}\n`, { mode: 0o600 });
  log('backup restored and compared: identical');
  return file;
}

/** The gate. `conn` is an open mysql2 promise connection to the database. */
async function requireVerifiedBackup(conn, s, { env = process.env, log = () => {} } = {}) {
  const [rows] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()');
  if (Number(rows[0].n) === 0) { log('empty database: no backup needed'); return null; }
  if (!LOOPBACK.includes(String(s.host))) {
    const ref = String(env.MIGRATION_VERIFIED_BACKUP || '').trim();
    if (ref.length < 8) throw fail('this is not a local database: set MIGRATION_VERIFIED_BACKUP to the reference of a managed backup whose restore was verified');
    log(`operator states a verified managed backup: ${ref}`);
    return ref;
  }
  return verifiedBackup(s, { directory: env.MIGRATION_BACKUP_DIR || undefined, log });
}

module.exports = { requireVerifiedBackup, verifiedBackup, correctTriggers };
