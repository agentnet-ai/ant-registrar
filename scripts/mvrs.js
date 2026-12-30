#!/usr/bin/env node
// scripts/mvrs.js — MVRS v0.1 tooling (docs/MVRS_v0.1.md). Offline; no DB.
//
//   node scripts/mvrs.js validate [dir]   validate a registration set (default:
//                                         mvrs/v0.1/fixtures/acme-poc) and run
//                                         the coherence checks
//   node scripts/mvrs.js fields           print the field classification table
//                                         (markdown) generated from the schemas;
//                                         save it as mvrs/v0.1/FIELDS.md
//   node scripts/mvrs.js contract         rewrite mvrs/v0.1/CONTRACT.sha256, the
//                                         digests of the files shared with
//                                         ant-resolver-public
'use strict';

const fs = require('fs');
const path = require('path');
const mvrs = require('../src/mvrs');

function validate(dir = path.join(mvrs.MVRS_DIR, 'fixtures', 'acme-poc')) {
  const all = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
  let ok = true;
  for (const r of all) {
    const res = mvrs.validateRecord(r);
    ok = ok && res.valid;
    console.log(`${res.valid ? 'VALID  ' : 'INVALID'} ${r.recordType}`);
    for (const e of res.errors) console.log(`        ${e.path || '/'} ${e.message}`);
  }
  const one = (t) => all.filter((r) => r.recordType === t);
  const set = {
    principal: one('principal')[0], agent: one('agent')[0], node: one('node')[0], fiPermission: one('fi-permission')[0],
    consents: one('consent-disclosure'), scope: one('scope-capsule')[0], eac: one('execution-authorization-capsule')[0],
  };
  if (ok && Object.values(set).every(Boolean)) {
    const results = mvrs.checkCoherence(set);
    for (const c of results) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.check}${c.detail ? `  (${c.detail})` : ''}`);
    ok = results.every((c) => c.ok);
    console.log(`coherence: ${results.filter((c) => c.ok).length}/${results.length}`);
  }
  return ok;
}

function fields() {
  process.stdout.write(mvrs.fieldsMarkdown());
  return true;
}

function contract() {
  fs.writeFileSync(mvrs.CONTRACT_FILE, mvrs.contractManifest());
  console.log(`wrote ${path.relative(process.cwd(), mvrs.CONTRACT_FILE)}`);
  return true;
}

const [cmd, arg] = process.argv.slice(2);
const ok = cmd === 'contract' ? contract() : cmd === 'fields' ? fields() : cmd === 'validate' ? validate(arg) : (console.error('usage: mvrs.js validate [dir] | fields | contract'), false);
process.exit(ok ? 0 : 1);
