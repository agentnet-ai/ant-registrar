#!/usr/bin/env node
// scripts/migrate.js
//
// Applies the registrar migration sequence in order. Safe to re-run.
//
// Pattern ported from ant-resolver-public (scripts/migrate.js +
// scripts/migrationSequence.js): one ordered list, a dedicated connection with
// multipleStatements, migrations that are idempotent where they can be.
//
// Migration 001 predates this runner and is NOT idempotent (ALTER TABLE nodes
// ADD COLUMN owner_id). It is preserved unchanged and skipped when its effect
// is already present (nodes.owner_id exists), so existing databases upgrade
// without replaying it and fresh databases replay it exactly once.
//
// Usage:  npm run db:migrate          (reads DB_* from .env)
// A database that already has tables is backed up first and the backup is
// restored and compared; if that fails, nothing is migrated
// (migrationPreflight.js, docs/DATABASE_MIGRATION_PREFLIGHT.md).
// Never prints credentials.

'use strict';

const fs = require('fs');
const path = require('path');
const { requireVerifiedBackup } = require('./migrationPreflight');

const MIGRATION_SEQUENCE = [
  { file: 'migrations/000_baseline_nodes_and_audit_log.sql' },
  {
    file: 'migrations/001_create_owners_and_link_nodes.sql',
    // Applied already if nodes.owner_id exists.
    alreadyApplied: (conn) => columnExists(conn, 'nodes', 'owner_id'),
  },
  // 002 was never committed to this repository; the number is intentionally unused.
  { file: 'migrations/003_create_owner_aliases.sql' },
  { file: 'migrations/004_governed_node_lifecycle.sql' },
  { file: 'migrations/005_add_registrar_keys.sql' },
  { file: 'migrations/006_lifecycle_feed.sql' },
  { file: 'migrations/007_owner_principal_id.sql' },
  { file: 'migrations/008_mvrs_registrations.sql' },
  { file: 'migrations/009_authority_governance.sql' },
  { file: 'migrations/010_ledger_governance.sql' },
];

async function columnExists(conn, table, column) {
  const [rows] = await conn.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column],
  );
  return Number(rows[0].n) > 0;
}

/**
 * Apply every migration on an open connection created with
 * multipleStatements: true. Returns [{ file, status: 'applied'|'skipped' }].
 */
async function runMigrations(conn, { log = () => {} } = {}) {
  const results = [];
  for (const entry of MIGRATION_SEQUENCE) {
    if (entry.alreadyApplied && (await entry.alreadyApplied(conn))) {
      log(`[migrate] SKIP   ${entry.file} (already in effect)`);
      results.push({ file: entry.file, status: 'skipped' });
      continue;
    }
    const sql = fs.readFileSync(path.resolve(__dirname, '..', entry.file), 'utf8');
    log(`[migrate] APPLY  ${entry.file}`);
    await conn.query(sql);
    results.push({ file: entry.file, status: 'applied' });
  }
  return results;
}

async function main() {
  require('dotenv').config({ quiet: true });
  const mysql = require('mysql2/promise');
  const { DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME } = process.env;
  if (!DB_NAME) {
    console.error('[migrate] DB_NAME is not set');
    process.exit(1);
  }
  const conn = await mysql.createConnection({
    host: DB_HOST,
    port: Number(DB_PORT) || 3306,
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
    multipleStatements: true,
  });
  console.log(`[migrate] ${DB_NAME}@${DB_HOST}`);
  try {
    await requireVerifiedBackup(conn, { host: DB_HOST, port: DB_PORT, user: DB_USER, password: DB_PASSWORD, database: DB_NAME }, { log: (m) => console.log(`[preflight] ${m}`) });
    await runMigrations(conn, { log: console.log });
    console.log('[migrate] complete');
  } finally {
    await conn.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[migrate] FAILED:', err.message);
    process.exit(1);
  });
}

module.exports = { MIGRATION_SEQUENCE, runMigrations };
