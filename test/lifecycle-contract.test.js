// ANR-003: the registrar implements the shared lifecycle contract vectors
// (test/fixtures/lifecycle-contract-vectors.json, byte-identical in the
// resolvers).
const test = require('node:test');
const assert = require('node:assert/strict');
const vectors = require('./fixtures/lifecycle-contract-vectors.json');
const lifecycle = require('../src/services/lifecycle');

test('contract: state vocabulary and terminal states', () => {
  assert.deepEqual([...lifecycle.STATES], vectors.states);
  for (const s of vectors.states) assert.equal(lifecycle.isTerminal(s), vectors.terminal.includes(s), s);
});

test('contract: transition table (every pair)', () => {
  for (const from of vectors.states) {
    for (const to of [...vectors.states, 'Suspended']) {
      assert.equal(lifecycle.canTransition(from, to), (vectors.transitions[from] || []).includes(to), `${from} -> ${to}`);
    }
  }
});
