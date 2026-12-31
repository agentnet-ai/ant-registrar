// Migration preflight (ANR-006, docs/DATABASE_MIGRATION_PREFLIGHT.md).
// The live part runs the real `scripts/migrate.js` against a scratch database:
//   REGISTRAR_IT_DB=ant_registrar_it_test npm test
'use strict';

require('dotenv').config({ quiet: true });
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { requireVerifiedBackup, verifiedBackup, correctTriggers } = require('../scripts/migrationPreflight');

const IT = process.env.REGISTRAR_IT_DB;
const IT_DB = IT && IT.replace(/_test$/, '_pre_test');
const skip = !IT ? 'set REGISTRAR_IT_DB=<name>_test to run against local MySQL'
  : !/_test$/.test(IT) || !['localhost', '127.0.0.1', '::1'].includes(process.env.DB_HOST) ? 'REGISTRAR_IT_DB must end in _test and DB_HOST must be loopback' : false;
const blockedError = { code: 'MIGRATION_PREFLIGHT_FAILED', message: /NOTHING WAS MIGRATED/ };
const connWith = (n) => ({ query: async () => [[{ n }]] });

test('an empty database needs no backup; any other host needs a stated, verified backup', async () => {
  const remote = { host: 'db.example.invalid', database: 'x' };
  assert.equal(await requireVerifiedBackup(connWith(0), remote, { env: {} }), null);
  for (const env of [{}, { MIGRATION_VERIFIED_BACKUP: '' }, { MIGRATION_VERIFIED_BACKUP: 'yes' }]) {
    await assert.rejects(requireVerifiedBackup(connWith(3), remote, { env }), blockedError);
  }
  assert.equal(await requireVerifiedBackup(connWith(3), remote, { env: { MIGRATION_VERIFIED_BACKUP: 'managed-2026-12-30-a' } }), 'managed-2026-12-30-a');
});

test('trigger correction touches only the trailing ";" of a trigger body', () => {
  const fix = (s) => correctTriggers(Buffer.from(s)).toString();
  assert.equal(fix("/*!50003 TRIGGER `t` BEFORE UPDATE ON `x` FOR EACH ROW SIGNAL SQLSTATE '45000'; */;;"), "/*!50003 TRIGGER `t` BEFORE UPDATE ON `x` FOR EACH ROW SIGNAL SQLSTATE '45000' */;;");
  for (const same of ['/*!50003 TRIGGER `t` BEGIN SET @a = 1; END */;;', "INSERT INTO `x` VALUES ('a; */;;');"]) assert.equal(fix(same), same);
});

test('live MySQL: the migration command is blocked unless the backup restores exactly', { skip }, async (t) => {
  const mysql = require('mysql2/promise');
  const { runMigrations } = require('../scripts/migrate');
  const base = { host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anr-preflight-'));
  const admin = await mysql.createConnection({ ...base, multipleStatements: true });
  const migrate = (env = {}) => {
    const r = spawnSync(process.execPath, ['scripts/migrate.js'], {
      cwd: path.resolve(__dirname, '..'), encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: tmp, DB_HOST: base.host, DB_PORT: String(base.port), DB_USER: base.user, DB_PASSWORD: base.password, DB_NAME: IT_DB, ...env },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  /** A PATH whose `program` is replaced by a shell script. */
  const withProgram = (program, script) => {
    const dir = fs.mkdtempSync(path.join(tmp, 'bin-'));
    const real = execFileSync('/usr/bin/which', [program], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(dir, program), `#!/bin/bash\nREAL='${real}'\n${script}\n`, { mode: 0o755 });
    return { PATH: `${dir}:${process.env.PATH}` };
  };
  const leftovers = async () => (await admin.query("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME LIKE ?", [`${IT_DB}\\_pf%`]))[0].length;
  const migrated = async () => (await admin.query(`SHOW COLUMNS FROM \`${IT_DB}\`.registration_keys LIKE 'revoked_at'`))[0].length === 1;
  const rows = async () => (await admin.query(`SELECT owner_id, owner_slug, owner_principal_id FROM \`${IT_DB}\`.owners ORDER BY owner_id`))[0];
  try {
    await admin.query(`DROP DATABASE IF EXISTS \`${IT_DB}\`; CREATE DATABASE \`${IT_DB}\`; USE \`${IT_DB}\``);
    await runMigrations(admin);
    await admin.query("INSERT INTO owners (owner_slug) VALUES ('kept')");
    await admin.query('ALTER TABLE registration_keys DROP COLUMN revoked_at'); // one pending migration
    const before = await rows();

    await t.test('blocked: failed backup, truncated backup, missing trigger, missing row, missing database', async () => {
      const cases = {
        'mysqldump fails': withProgram('mysqldump', 'echo "mysqldump: Got error: 2013" >&2; exit 2'),
        'mysqldump writes nothing': withProgram('mysqldump', 'exit 0'),
        'dump cut short': withProgram('mysqldump', '"$REAL" "$@" | head -c 4000'),
        'restore fails': withProgram('mysql', 'for a in "$@"; do [ "$a" = -e ] && exec "$REAL" "$@"; done; cat >/dev/null; echo "ERROR 1064 (42000)" >&2; exit 1'),
        'trigger missing after restore': withProgram('mysql', 'for a in "$@"; do [ "$a" = -e ] && exec "$REAL" "$@"; done; "$REAL" "$@" && exec "$REAL" "$@" -e "DROP TRIGGER nodes_no_delete"'),
        'row missing after restore': withProgram('mysql', 'for a in "$@"; do [ "$a" = -e ] && exec "$REAL" "$@"; done; "$REAL" "$@" && exec "$REAL" "$@" -e "DELETE FROM owners WHERE owner_slug = \'kept\'"'),
        'no client installed': { PATH: '/nonexistent' },
        'missing database': { DB_NAME: `${IT_DB}_absent` },
      };
      for (const [name, env] of Object.entries(cases)) {
        const r = migrate(env);
        assert.notEqual(r.status, 0, `${name}: ${r.out}`);
        assert.equal(await migrated(), false, `${name}: must migrate nothing`);
        assert.equal(await leftovers(), 0, `${name}: temporary database removed`);
        assert.ok(!base.password || !r.out.includes(base.password), 'no credential in output');
      }
      assert.deepEqual(await rows(), before);
    });

    await t.test('an existing backup is never overwritten', async () => {
      const directory = path.join(tmp, 'taken');
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, `${IT_DB}.sql`), 'older backup');
      await assert.rejects(verifiedBackup({ ...base, database: IT_DB }, { directory }), blockedError);
      assert.equal(fs.readFileSync(path.join(directory, `${IT_DB}.sql`), 'utf8'), 'older backup');
    });

    await t.test('succeeds: backup verified, migrated, data kept, files private', async () => {
      const dir = path.join(tmp, 'good');
      const r = migrate({ MIGRATION_BACKUP_DIR: dir });
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /restored and compared: identical/);
      assert.equal(await migrated(), true);
      assert.deepEqual(await rows(), before);
      assert.equal(await leftovers(), 0);
      const file = path.join(dir, `${IT_DB}.sql`);
      assert.match(fs.readFileSync(file, 'utf8'), /nodes_no_delete/);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    });
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS \`${IT_DB}\``);
    await admin.end();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
