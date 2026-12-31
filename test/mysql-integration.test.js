// Live MySQL integration (opt-in).
//
//   REGISTRAR_IT_DB=ant_registrar_it_test npm test
//
// Uses DB_HOST/DB_PORT/DB_USER/DB_PASSWORD from .env. Refuses to run unless the
// host is loopback and the database name ends in "_test", because it DROPS and
// recreates that database. Skipped when REGISTRAR_IT_DB is unset.
//
// Proves what the in-memory fake cannot: the real SQL, the migration baseline
// on a fresh and on a legacy-shaped database, and the database-level integrity
// triggers.

'use strict';

require('dotenv').config({ quiet: true });
const test = require('node:test');
const assert = require('node:assert/strict');

const IT_DB = process.env.REGISTRAR_IT_DB;
const LOOPBACK = ['localhost', '127.0.0.1', '::1'];
const enabled = Boolean(IT_DB);
const skip = !enabled
  ? 'set REGISTRAR_IT_DB=<name>_test to run against local MySQL'
  : !/_test$/.test(IT_DB) || !LOOPBACK.includes(process.env.DB_HOST)
    ? 'REGISTRAR_IT_DB must end in _test and DB_HOST must be loopback'
    : false;

// The pre-ANR-002 production shape, exactly as found in the deployed dev
// database (SHOW CREATE TABLE, 2026-12-29), minus collation noise.
const LEGACY_DDL = `
CREATE TABLE owners (
  owner_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, owner_slug VARCHAR(64) NOT NULL,
  display_name VARCHAR(128) DEFAULT NULL,
  status ENUM('active','suspended','retired') NOT NULL DEFAULT 'active',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (owner_id), UNIQUE KEY owner_slug (owner_slug)) ENGINE=InnoDB;
CREATE TABLE owner_aliases (
  alias_slug VARCHAR(64) NOT NULL, owner_id BIGINT UNSIGNED NOT NULL,
  status ENUM('active','retired') NOT NULL DEFAULT 'active',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), PRIMARY KEY (alias_slug),
  CONSTRAINT fk_owner_aliases_owner FOREIGN KEY (owner_id) REFERENCES owners (owner_id)) ENGINE=InnoDB;
CREATE TABLE nodes (
  id CHAR(36) NOT NULL, owner_id BIGINT UNSIGNED NOT NULL, created_at DATETIME NOT NULL,
  state ENUM('Active','Inactive','Retired') NOT NULL DEFAULT 'Active',
  state_reason VARCHAR(255) DEFAULT NULL, state_changed_at DATETIME DEFAULT NULL,
  PRIMARY KEY (id), KEY idx_nodes_owner_id (owner_id),
  CONSTRAINT fk_nodes_owner FOREIGN KEY (owner_id) REFERENCES owners (owner_id)) ENGINE=InnoDB;
CREATE TABLE audit_log (
  id CHAR(36) NOT NULL, node_id CHAR(36) NOT NULL, event_type VARCHAR(50) NOT NULL,
  event_payload JSON DEFAULT NULL, timestamp DATETIME NOT NULL,
  PRIMARY KEY (id), KEY node_id (node_id)) ENGINE=InnoDB;
INSERT INTO owners (owner_id, owner_slug, display_name) VALUES (1, 'ant-worker', 'ANT Worker');
INSERT INTO owner_aliases (alias_slug, owner_id) VALUES ('ant-worker', 1);
INSERT INTO nodes (id, owner_id, created_at, state) VALUES
  ('11111111-1111-4111-8111-111111111111', 1, NOW(), 'Active'),
  ('22222222-2222-4222-8222-222222222222', 1, NOW(), 'Retired');
INSERT INTO audit_log (id, node_id, event_type, event_payload, timestamp) VALUES
  (UUID(), '11111111-1111-4111-8111-111111111111', 'ISSUED', '{"state":"Active"}', NOW()),
  (UUID(), '22222222-2222-4222-8222-222222222222', 'ISSUED', '{"state":"Active"}', NOW());
`;

let mysql;
let runMigrations;
const base = () => ({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  multipleStatements: true,
});

async function freshDatabase() {
  const admin = await mysql.createConnection(base());
  await admin.query(`DROP DATABASE IF EXISTS \`${IT_DB}\``);
  await admin.query(`CREATE DATABASE \`${IT_DB}\``);
  await admin.end();
  return mysql.createConnection({ ...base(), database: IT_DB });
}

const count = async (c, table) => Number((await c.query(`SELECT COUNT(*) AS n FROM \`${table}\``))[0][0].n);
const blocked = async (c, sql) => {
  await assert.rejects(c.query(sql), (e) => e.sqlState === '45000', sql);
};

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('live MySQL: migration baseline, upgrade path and integrity triggers', { skip }, async (t) => {
  mysql = require('mysql2/promise');
  ({ runMigrations } = require('../scripts/migrate'));

  await t.test('fresh database builds entirely from migrations, idempotently', async () => {
    const c = await freshDatabase();
    try {
      const first = await runMigrations(c);
      assert.ok(first.every((r) => r.status === 'applied'));
      const second = await runMigrations(c);
      assert.equal(second.find((r) => r.file.includes('001_')).status, 'skipped');
      const [tables] = await c.query('SHOW TABLES');
      assert.deepEqual(tables.map((r) => Object.values(r)[0]).sort(), [
        'agent_ledger_assignments', 'agent_registrations', 'audit_log', 'execution_ledgers', 'lifecycle_events', 'lifecycle_feed_head', 'lifecycle_subscriptions',
        'nodes', 'owner_aliases', 'owners', 'principal_registrations', 'registrar_keys', 'registration_keys',
      ]);
      const [triggers] = await c.query('SHOW TRIGGERS');
      assert.equal(triggers.length, 20);
      const [[head]] = await c.query('SELECT last_seq FROM lifecycle_feed_head WHERE id = 1');
      assert.equal(Number(head.last_seq), 1, '009: the seeded owner is on the feed, once');
      // 007: the seeded owner has a Registrar-issued v4 principal id.
      const [[seed]] = await c.query('SELECT owner_principal_id AS p FROM owners LIMIT 1');
      assert.match(seed.p, UUID_V4);
    } finally {
      await c.end();
    }
  });

  await t.test('legacy database upgrades without losing or rewriting data', async () => {
    const c = await freshDatabase();
    try {
      await c.query(LEGACY_DDL);
      const [[before]] = await c.query('SELECT state, state_reason FROM nodes WHERE id = "22222222-2222-4222-8222-222222222222"');
      const res = await runMigrations(c);
      assert.equal(res.find((r) => r.file.includes('001_')).status, 'skipped');
      await runMigrations(c);
      assert.equal(await count(c, 'nodes'), 2);
      assert.equal(await count(c, 'audit_log'), 2);
      assert.equal(await count(c, 'owners'), 1, '001 must not re-seed owners on upgrade');
      const [[after]] = await c.query('SELECT state, state_reason FROM nodes WHERE id = "22222222-2222-4222-8222-222222222222"');
      assert.deepEqual(after, before);
      const [[legacy]] = await c.query('SELECT COUNT(*) AS n FROM audit_log WHERE actor_type IS NULL AND seq IS NOT NULL');
      assert.equal(Number(legacy.n), 2, 'legacy events kept, sequenced, unattributed');
      // ANR-003: every existing node is in the feed exactly once, as a v1 SNAPSHOT,
      // even though migrations ran twice.
      const [snap] = await c.query('SELECT feed_seq, node_id, event_type, lifecycle_state, lifecycle_version FROM lifecycle_events ORDER BY feed_seq');
      assert.deepEqual(snap.map((r) => [Number(r.feed_seq), r.event_type, r.lifecycle_state, r.lifecycle_version]).map((r) => r.slice(1)).sort(),
        [['PRINCIPAL_STATE', 'Active', 1], ['SNAPSHOT', 'Active', 1], ['SNAPSHOT', 'Retired', 1]]);
      assert.deepEqual(snap.map((r) => Number(r.feed_seq)), [1, 2, 3]);
      const [[head]] = await c.query('SELECT last_seq FROM lifecycle_feed_head WHERE id = 1');
      assert.equal(Number(head.last_seq), 3);
      // 007 (reconciliation): existing owners keep owner_id and gain a stable
      // principal id; re-running migrations never re-issues it.
      const [[own]] = await c.query('SELECT owner_id, owner_principal_id AS p FROM owners');
      assert.equal(Number(own.owner_id), 1);
      assert.match(own.p, UUID_V4);
      await runMigrations(c);
      const [[again]] = await c.query('SELECT owner_principal_id AS p FROM owners WHERE owner_id = 1');
      assert.equal(again.p, own.p, 'principal id is stable across migration re-runs');
      await c.query("INSERT INTO owners (owner_slug) VALUES ('second-owner')");
      const [ps] = await c.query('SELECT owner_principal_id AS p FROM owners');
      assert.equal(new Set(ps.map((r) => r.p)).size, 2, 'new owners are issued a distinct principal id');
      ps.forEach((r) => assert.match(r.p, UUID_V4));
      await assert.rejects(c.query('UPDATE owners SET owner_principal_id = ? WHERE owner_id = 1', ['00000000-0000-4000-8000-000000000000']), /immutable/);
      await assert.rejects(c.query('UPDATE owners SET owner_principal_id = NULL WHERE owner_id = 1'), /immutable|cannot be null/i);
      await c.query("UPDATE owners SET display_name = 'renamed' WHERE owner_id = 1");
    } finally {
      await c.end();
    }
  });

  await t.test('database rejects audit tampering, node deletion, reassignment and reactivation', async () => {
    const c = await freshDatabase();
    try {
      await c.query(LEGACY_DDL);
      await runMigrations(c);
      await blocked(c, 'UPDATE audit_log SET event_type = "X"');
      await blocked(c, 'DELETE FROM audit_log');
      await blocked(c, 'DELETE FROM nodes');
      await c.query("INSERT INTO owners (owner_id, owner_slug) VALUES (2, 'rival')");
      await blocked(c, 'UPDATE nodes SET owner_id = 2');
      await c.query("UPDATE nodes SET state = 'Revoked' WHERE id = '11111111-1111-4111-8111-111111111111'");
      await blocked(c, "UPDATE nodes SET state = 'Active' WHERE id = '11111111-1111-4111-8111-111111111111'");
      await blocked(c, "UPDATE nodes SET state = 'Inactive' WHERE id = '11111111-1111-4111-8111-111111111111'");
      assert.equal(await count(c, 'audit_log'), 2);
      // ANR-003 feed guards.
      await blocked(c, 'UPDATE lifecycle_events SET lifecycle_state = "Active"');
      await blocked(c, 'DELETE FROM lifecycle_events');
      await c.query("UPDATE nodes SET lifecycle_version = 3 WHERE id = '22222222-2222-4222-8222-222222222222'");
      await blocked(c, "UPDATE nodes SET lifecycle_version = 2 WHERE id = '22222222-2222-4222-8222-222222222222'");
      await assert.rejects(c.query(
        "INSERT INTO lifecycle_events (feed_seq, node_id, owner_id, event_type, lifecycle_state, lifecycle_version, changed_at) " +
        "VALUES (99, '22222222-2222-4222-8222-222222222222', 1, 'X', 'Active', 1, NOW(3))"),
        (e) => e.code === 'ER_DUP_ENTRY', 'one event per node version');
      assert.equal(await count(c, 'lifecycle_events'), 3);
      // ANR-006: a status change nobody would be told about is refused.
      await blocked(c, "UPDATE owners SET status = 'suspended' WHERE owner_id = 2");
      await c.query("UPDATE owners SET status = 'retired', principal_version = principal_version + 1 WHERE owner_id = 2");
      await blocked(c, "UPDATE owners SET status = 'active', principal_version = principal_version + 1 WHERE owner_id = 2");
      await blocked(c, 'UPDATE owners SET principal_version = 0 WHERE owner_id = 2');
    } finally {
      await c.end();
    }
  });

  await t.test('end to end over HTTP with a real pool', async () => {
    const setup = await freshDatabase();
    await setup.query(LEGACY_DDL);
    await runMigrations(setup);
    await setup.query("INSERT INTO owners (owner_id, owner_slug) VALUES (2, 'rival')");
    await setup.end();

    const db = require('../src/db');
    const app = require('../src/app');
    const keys = require('../src/services/registrarKeyService');
    const pool = mysql.createPool({ ...base(), multipleStatements: false, database: IT_DB, connectionLimit: 4 });
    db.setPool(pool);
    const q = (sql, params) => pool.query(sql, params);
    const keyA = await keys.issueKey(q, { ownerSlug: 'ant-worker', label: 'it' });
    const keyB = await keys.issueKey(q, { ownerSlug: 'rival', label: 'it' });

    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const url = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, body, token) => {
      const res = await fetch(url + path, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json() };
    };

    try {
      assert.equal((await call('POST', '/nodes', {})).status, 401);
      const issued = await call('POST', '/nodes', {}, keyA.credential);
      assert.equal(issued.status, 201);
      const id = issued.body.nodeId;

      assert.equal((await call('POST', `/nodes/${id}/state`, { state: 'Revoked', reason_code: 'x_y' }, keyB.credential)).status, 404);
      assert.equal((await call('POST', `/nodes/${id}/state`, { state: 'Revoked', reason_code: 'key_compromise' }, keyA.credential)).status, 200);
      const again = await call('POST', `/nodes/${id}/state`, { state: 'Active', reason_code: 'oops' }, keyA.credential);
      assert.equal(again.status, 409);

      const [rows] = await pool.query(
        'SELECT event_type, prior_state, new_state, actor_ref, reason_code FROM audit_log WHERE node_id = ? ORDER BY seq', [id]);
      assert.deepEqual(rows.map((r) => r.event_type), ['ISSUED', 'REVOKED']);
      assert.equal(rows[1].prior_state, 'Active');
      assert.equal(rows[1].actor_ref, keyA.keyId);
      assert.equal(rows[1].reason_code, 'key_compromise');

      const [[stored]] = await pool.query('SELECT secret_hash FROM registrar_keys WHERE key_id = ?', [keyA.keyId]);
      assert.ok(!keyA.credential.includes(stored.secret_hash.split('$')[1]), 'only the hash is stored');

      await keys.revokeKey(q, keyA.keyId);
      assert.equal((await call('POST', '/nodes', {}, keyA.credential)).status, 401);

      const audit = await call('GET', `/nodes/${id}/audit`);
      assert.equal(audit.body.events[0].eventType, 'REVOKED');

      // ANR-003: the feed recorded issuance + revocation after the 2 legacy snapshots and the principal.
      const [feedRows] = await pool.query('SELECT feed_seq, event_type, lifecycle_state, lifecycle_version FROM lifecycle_events WHERE node_id = ? ORDER BY feed_seq', [id]);
      assert.deepEqual(feedRows.map((r) => [Number(r.feed_seq), r.event_type, r.lifecycle_state, r.lifecycle_version]),
        [[4, 'ISSUED', 'Active', 1], [5, 'REVOKED', 'Revoked', 2]]);

      // Concurrent writers across many nodes: the feed stays gapless, unique,
      // commit-ordered, and every node's versions are 1..n in seq order.
      const keyC = await keys.issueKey(q, { ownerSlug: 'rival', label: 'it' });
      const ids = [];
      for (let i = 0; i < 12; i += 1) ids.push((await call('POST', '/nodes', {}, keyC.credential)).body.nodeId);
      const plan = ['Inactive', 'Active', 'Retired', 'Revoked', 'Active'];
      const results = await Promise.all(ids.flatMap((nid) => plan.map((state) =>
        call('POST', `/nodes/${nid}/state`, { state, reason_code: 'concurrency_test' }, keyC.credential))));
      for (const r of results) assert.ok([200, 409].includes(r.status), JSON.stringify(r.body));
      const [all] = await pool.query('SELECT feed_seq, node_id, lifecycle_state, lifecycle_version FROM lifecycle_events ORDER BY feed_seq');
      assert.deepEqual(all.map((r) => Number(r.feed_seq)), all.map((_, i) => i + 1), 'gapless');
      const [[headRow]] = await pool.query('SELECT last_seq FROM lifecycle_feed_head WHERE id = 1');
      assert.equal(Number(headRow.last_seq), all.length);
      const ok = results.filter((r) => r.status === 200).length;
      assert.equal(all.length, 5 + 12 + ok, 'exactly one event per committed change');
      for (const nid of ids) {
        const mine = all.filter((r) => r.node_id === nid);
        assert.deepEqual(mine.map((r) => r.lifecycle_version), mine.map((_, i) => i + 1), `versions of ${nid}`);
        const [[n]] = await pool.query('SELECT state, lifecycle_version FROM nodes WHERE id = ?', [nid]);
        assert.deepEqual([n.state, n.lifecycle_version], [mine.at(-1).lifecycle_state, mine.at(-1).lifecycle_version]);
        const revokedAt = mine.findIndex((r) => r.lifecycle_state === 'Revoked');
        if (revokedAt >= 0) assert.equal(revokedAt, mine.length - 1, 'nothing after Revoked');
      }
    } finally {
      await new Promise((r) => server.close(r));
      db.setPool(null);
      await pool.end();
    }
  });

  await t.test('cleanup', async () => {
    const admin = await mysql.createConnection(base());
    await admin.query(`DROP DATABASE IF EXISTS \`${IT_DB}\``);
    await admin.end();
  });
});
