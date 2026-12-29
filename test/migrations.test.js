// Static checks on the migration baseline: reproducible order, every file
// present, new migrations non-destructive. Live behaviour is covered by
// mysql-integration.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { MIGRATION_SEQUENCE } = require('../scripts/migrate');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const stripComments = (sql) => sql.replace(/--.*$/gm, '');

test('sequence is ordered and covers every migration file in the repo', () => {
  const files = MIGRATION_SEQUENCE.map((m) => m.file);
  assert.deepEqual(files, [...files].sort());
  const onDisk = fs.readdirSync(path.join(root, 'migrations')).filter((f) => f.endsWith('.sql')).map((f) => `migrations/${f}`);
  assert.deepEqual([...onDisk].sort(), [...files].sort());
});

test('the non-idempotent legacy 001 is guarded by an already-applied probe', () => {
  const m001 = MIGRATION_SEQUENCE.find((m) => m.file.includes('001_'));
  assert.equal(typeof m001.alreadyApplied, 'function');
});

test('the baseline creates the tables 001 assumes, before 001 runs', () => {
  const sql = stripComments(read(MIGRATION_SEQUENCE[0].file));
  assert.match(sql, /CREATE TABLE IF NOT EXISTS nodes/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS audit_log/);
  assert.doesNotMatch(sql, /owner_id/, '000 must be the pre-001 shape so 001 can add owner_id');
});

test('ANR-002 migrations are non-destructive', () => {
  for (const f of ['000', '004', '005']) {
    const file = MIGRATION_SEQUENCE.find((m) => m.file.includes(`/${f}_`)).file;
    const sql = stripComments(read(file));
    assert.doesNotMatch(sql, /DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE|DELETE\s+FROM|DROP\s+DATABASE/i, file);
    assert.doesNotMatch(sql, /^\s*UPDATE\s/im, `${file} must not rewrite existing rows`);
  }
});

test('004 widens the state enum with Revoked and installs the integrity triggers', () => {
  const sql = read('migrations/004_governed_node_lifecycle.sql');
  assert.match(sql, /ENUM\('Active','Inactive','Retired','Revoked'\)/);
  for (const t of ['audit_log_append_only_update', 'audit_log_append_only_delete', 'nodes_no_delete', 'nodes_identity_and_revocation_guard']) {
    assert.match(sql, new RegExp(`CREATE TRIGGER ${t}`));
  }
});

test('every migration in the sequence is tracked by git', () => {
  const { execFileSync } = require('child_process');
  let tracked;
  try {
    tracked = execFileSync('git', ['ls-files', 'migrations'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  } catch {
    return; // not a git checkout (e.g. packaged); nothing to assert
  }
  for (const m of MIGRATION_SEQUENCE) assert.ok(tracked.includes(m.file), `${m.file} is not tracked by git`);
});
