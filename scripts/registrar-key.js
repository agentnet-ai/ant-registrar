#!/usr/bin/env node
// scripts/registrar-key.js — operator CLI for owner-bound registrar keys.
//
//   node scripts/registrar-key.js --owner-slug ant-worker --label "capsulizer worker"
//   node scripts/registrar-key.js --owner-id 1 --label "..."
//   node scripts/registrar-key.js --list [--owner-id 1]
//   node scripts/registrar-key.js --revoke <key_id>
//
// Issuance prints the full credential ONCE, to stdout only. Store it in the
// caller's secret store immediately; only its hash is kept. --list and
// --revoke never print secret material. Reads DB_* from .env.

'use strict';

require('dotenv').config({ quiet: true });
const { getPool } = require('../src/db');
const keys = require('../src/services/registrarKeyService');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const pool = getPool();
  const q = (sql, params) => pool.query(sql, params);
  try {
    if (process.argv.includes('--list')) {
      const rows = await keys.listKeys(q, { ownerId: arg('--owner-id') });
      console.table(rows);
    } else if (process.argv.includes('--revoke')) {
      const r = await keys.revokeKey(q, arg('--revoke'));
      console.log(r.alreadyRevoked ? `key ${r.keyId} was already revoked` : `revoked key ${r.keyId} (owner ${r.ownerId})`);
    } else {
      const issued = await keys.issueKey(q, {
        ownerId: arg('--owner-id'),
        ownerSlug: arg('--owner-slug'),
        label: arg('--label'),
      });
      console.error(`Issued registrar key ${issued.keyId} for owner ${issued.ownerSlug} (${issued.ownerId}).`);
      console.error('The credential below is shown ONCE and cannot be recovered:');
      console.log(issued.credential);
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`[registrar-key] ${err.code || 'ERROR'}: ${err.message}`);
  process.exit(1);
});
