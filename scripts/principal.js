#!/usr/bin/env node
// scripts/principal.js — operator CLI for principal governance (ANR-006,
// docs/REGISTRATION_CONTRACT.md). Reads DB_* and subscriber secrets from .env.
//
//   npm run principal -- --suspend   --owner-slug <slug> --reason-code <code> --operator <ref>
//   npm run principal -- --reinstate --owner-slug <slug> --reason-code <code> --operator <ref>
//   npm run principal -- --retire    --owner-slug <slug> --reason-code <code> --operator <ref>
//   npm run principal -- --revoke-key <key id> --owner-slug <slug> --reason-code <code> --operator <ref>
//
// A status change is pushed to subscribed resolvers before the command exits.
// If a push fails it says so: the running Registrar retries it, and resolvers
// also pull the feed.
'use strict';

require('dotenv').config({ quiet: true });
const db = require('../src/db');
const { setPrincipalStatus, revokeApprovalKey } = require('../src/services/principalService');
const notifier = require('../src/services/lifecycleNotifier');

const arg = (name) => { const i = process.argv.indexOf(name); const v = i >= 0 ? process.argv[i + 1] : undefined; return v && !v.startsWith('--') ? v : undefined; };
const STATUS = { '--suspend': 'suspended', '--reinstate': 'active', '--retire': 'retired' };
const fail = (m) => { throw Object.assign(new Error(m), { code: 'INVALID_ARGUMENT' }); };

async function main() {
  const modes = [...Object.keys(STATUS), '--revoke-key'].filter((m) => process.argv.includes(m));
  if (modes.length !== 1) fail('use exactly one of --suspend, --reinstate, --retire, --revoke-key');
  const operator = arg('--operator');
  if (!/^[A-Za-z0-9._@-]{2,64}$/.test(operator || '')) fail('--operator <ref> is required: it is recorded in the audit log');
  const [rows] = await db.getPool().query('SELECT owner_id FROM owners WHERE owner_slug = ?', [arg('--owner-slug') || '']);
  if (!rows.length) fail('--owner-slug names no owner');
  const common = { ownerId: rows[0].owner_id, actor: { method: 'operator_cli', keyId: operator }, reasonCode: arg('--reason-code'), reason: arg('--reason') };
  if (modes[0] === '--revoke-key') {
    console.log(JSON.stringify(await revokeApprovalKey({ ...common, keyId: arg('--revoke-key') })));
    return;
  }
  console.log(JSON.stringify(await setPrincipalStatus({ ...common, status: STATUS[modes[0]] })));
  if (process.env.LIFECYCLE_PUSH_ENABLED !== 'false') for (const r of await notifier.deliverDue()) console.log(`push ${r.subscription}: ${r.ok ? 'delivered' : `FAILED ${r.error} (will be retried)`}`);
}

main().then(() => 0, (e) => { console.error(`[principal] ${e.code || 'ERROR'}: ${e.message}`); return 1; })
  .then(async (code) => { await db.getPool().end().catch(() => {}); process.exit(code); });
