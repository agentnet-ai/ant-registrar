const test = require('node:test');
const assert = require('node:assert/strict');
const lc = require('../src/services/lifecycle');

const ALLOWED = new Set([
  'Active>Inactive', 'Active>Retired', 'Active>Revoked',
  'Inactive>Active', 'Inactive>Retired', 'Inactive>Revoked',
  'Retired>Revoked',
]);

test('the four ANS lifecycle states, and only those', () => {
  assert.deepEqual([...lc.STATES], ['Active', 'Inactive', 'Retired', 'Revoked']);
});

test('exhaustive transition matrix (16 pairs)', () => {
  for (const from of lc.STATES) {
    for (const to of lc.STATES) {
      const expected = ALLOWED.has(`${from}>${to}`);
      assert.equal(lc.canTransition(from, to), expected, `${from} -> ${to}`);
      if (expected) assert.doesNotThrow(() => lc.assertTransition(from, to));
      else assert.throws(() => lc.assertTransition(from, to), { code: 'INVALID_TRANSITION' });
    }
  }
});

test('Revoked is terminal and Retired can never become Active again', () => {
  assert.equal(lc.isTerminal('Revoked'), true);
  for (const to of lc.STATES) assert.equal(lc.canTransition('Revoked', to), false);
  assert.equal(lc.canTransition('Retired', 'Active'), false);
  assert.equal(lc.canTransition('Retired', 'Inactive'), false);
});

test('same-state requests are rejected, not treated as silent no-ops', () => {
  for (const s of lc.STATES) assert.throws(() => lc.assertTransition(s, s), { code: 'INVALID_TRANSITION' });
});

test('unknown target state is INVALID_STATE', () => {
  for (const bad of ['active', 'Deleted', '', null, undefined, 'Suspended']) {
    assert.throws(() => lc.assertTransition('Active', bad), { code: 'INVALID_STATE' });
  }
});

test('policy tables are frozen', () => {
  assert.throws(() => { 'use strict'; lc.TRANSITIONS.Revoked.push('Active'); });
  assert.throws(() => { 'use strict'; lc.TRANSITIONS.Revoked = ['Active']; });
});

test('reason code is required and validated; reason text is optional and bounded', () => {
  assert.throws(() => lc.normalizeReason(undefined, 'x'), { code: 'REASON_CODE_REQUIRED' });
  assert.throws(() => lc.normalizeReason('  ', 'x'), { code: 'REASON_CODE_REQUIRED' });
  for (const bad of ['Fraud', '1abc', 'a', 'has space', 'x'.repeat(65), 'drop;table']) {
    assert.throws(() => lc.normalizeReason(bad), { code: 'INVALID_REASON' }, bad);
  }
  assert.throws(() => lc.normalizeReason('ok_code', 'y'.repeat(256)), { code: 'INVALID_REASON' });
  assert.deepEqual(lc.normalizeReason(' key_compromise ', '  '), { reasonCode: 'key_compromise', reason: null });
  assert.deepEqual(lc.normalizeReason('owner.request', 'closing site'), { reasonCode: 'owner.request', reason: 'closing site' });
});
