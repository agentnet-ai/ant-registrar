#!/usr/bin/env node
// scripts/ledger.js — operator CLI for execution ledger governance (ANR-007,
// docs/LEDGER_GOVERNANCE.md). Reads DB_* and subscriber secrets from .env.
//
//   npm run ledger -- --list
//   npm run ledger -- --register <ledger id> --label <text> [--default] --operator <ref>
//   npm run ledger -- --set-default <ledger id> --operator <ref>
//   npm run ledger -- --retire <ledger id> --operator <ref>
//   npm run ledger -- --assign-unassigned --reason-code <code> --operator <ref>
//   npm run ledger -- --close-agent <agent id> --reason-code <code> --operator <ref>
//   npm run ledger -- --assign-agent <agent id> --ledger <ledger id>
//                     [--handover-digest <sha-256>] --reason-code <code> --operator <ref>
//
// Only eligible agents are assigned (active Node and principal, verified identity, a
// valid execution key). --assign-unassigned reports the others and exits 2 if any
// could not be resolved.
//
// Assignments are pushed to subscribed resolvers before the command exits.
'use strict';

require('dotenv').config({ quiet: true });
const db = require('../src/db');
const ledgers = require('../src/services/ledgerService');
const notifier = require('../src/services/lifecycleNotifier');

const arg = (name) => { const i = process.argv.indexOf(name); const v = i >= 0 ? process.argv[i + 1] : undefined; return v && !v.startsWith('--') ? v : undefined; };
const fail = (m) => { throw Object.assign(new Error(m), { code: 'INVALID_ARGUMENT' }); };
const MODES = ['--list', '--register', '--set-default', '--retire', '--assign-unassigned', '--close-agent', '--assign-agent'];

async function main() {
  const modes = MODES.filter((m) => process.argv.includes(m));
  if (modes.length !== 1) fail(`use exactly one of ${MODES.join(', ')}`);
  const [mode] = modes; const target = arg(mode); const operator = arg('--operator');
  if (mode === '--list') { console.log(JSON.stringify(await ledgers.listLedgers(), null, 2)); return; }
  if (!/^[A-Za-z0-9._@-]{2,64}$/.test(operator || '')) fail('--operator <ref> is required: it is recorded');
  if (mode !== '--assign-unassigned' && !target) fail(`${mode} needs an id`);
  const why = { actor: { method: 'operator_cli', keyId: operator }, reasonCode: arg('--reason-code'), reason: arg('--reason') };
  const out = await {
    '--register': () => ledgers.registerLedger({ ledgerId: target, label: arg('--label'), makeDefault: process.argv.includes('--default'), operator }),
    '--set-default': async () => { await ledgers.setDefaultLedger(target); return { ledgerId: target, isDefault: true }; },
    '--retire': () => ledgers.retireLedger(target),
    '--assign-unassigned': () => ledgers.assignUnassigned(why),
    '--close-agent': () => ledgers.closeAssignment({ agentId: target, ...why }),
    '--assign-agent': () => ledgers.assignLedger({ agentId: target, ledgerId: arg('--ledger') || fail('--ledger is required'), handoverDigest: arg('--handover-digest') || null, ...why }),
  }[mode]();
  if (mode === '--assign-unassigned') {
    const count = (list) => list.reduce((n, x) => ({ ...n, [x.reason]: (n[x.reason] || 0) + 1 }), {});
    console.log(JSON.stringify({ ...out, counts: { assigned: out.assigned.length, alreadyAssigned: out.alreadyAssigned, excluded: out.excluded.length, unresolved: out.unresolved.length }, excludedBy: count(out.excluded), unresolvedBy: count(out.unresolved) }, null, 2));
    if (out.unresolved.length) process.exitCode = 2;
  } else console.log(JSON.stringify(out));
  if (/assign|close/.test(mode) && process.env.LIFECYCLE_PUSH_ENABLED !== 'false') for (const r of await notifier.deliverDue()) console.error(`push ${r.subscription}: ${r.ok ? 'delivered' : `FAILED ${r.error} (will be retried)`}`);
}

main().then(() => process.exitCode || 0, (e) => { console.error(`[ledger] ${e.code || 'ERROR'}: ${e.message}`); return 1; })
  .then(async (code) => { await db.getPool().end().catch(() => {}); process.exit(code); });
