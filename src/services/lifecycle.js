// src/services/lifecycle.js
//
// Governed Node lifecycle (ANS Core v2.0 §5.8, §8.6, §8.7).
//
// Pure policy: no I/O. The database enforces the most important rules a second
// time (migration 004 triggers), so a bug here or a direct SQL write still
// cannot reactivate a revoked node, reassign a node, or delete one.
//
//   Active   -> Inactive | Retired | Revoked
//   Inactive -> Active   | Retired | Revoked
//   Retired  -> Revoked            (Retired is permanently closed; it can
//                                   still be revoked if later found invalid)
//   Revoked  -> (none)             (terminal: never reactivated, silently or
//                                   otherwise; a replacement needs a new Node)
//
// Same-state "transitions" are rejected rather than treated as no-ops, so every
// accepted request corresponds to exactly one real, audited change.

'use strict';

const STATES = Object.freeze(['Active', 'Inactive', 'Retired', 'Revoked']);

const TRANSITIONS = Object.freeze({
  Active: Object.freeze(['Inactive', 'Retired', 'Revoked']),
  Inactive: Object.freeze(['Active', 'Retired', 'Revoked']),
  Retired: Object.freeze(['Revoked']),
  Revoked: Object.freeze([]),
});

// Reason codes are machine-readable tokens (ANS §8.7 "reason code"); free-text
// explanation goes in `reason`. A controlled vocabulary is deferred.
const REASON_CODE_RE = /^[a-z][a-z0-9_.-]{1,63}$/;
const REASON_MAX = 255;

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function isState(value) {
  return STATES.includes(value);
}

function isTerminal(state) {
  return TRANSITIONS[state] !== undefined && TRANSITIONS[state].length === 0;
}

function canTransition(from, to) {
  return isState(from) && isState(to) && TRANSITIONS[from].includes(to);
}

/** Throws INVALID_STATE (400) or INVALID_TRANSITION (409). */
function assertTransition(from, to) {
  if (!isState(to)) {
    throw fail('INVALID_STATE', `state must be one of ${STATES.join(', ')}`);
  }
  if (!canTransition(from, to)) {
    const detail = isTerminal(from)
      ? `${from} is terminal`
      : `allowed from ${from}: ${TRANSITIONS[from].join(', ') || 'none'}`;
    throw fail('INVALID_TRANSITION', `cannot transition node from ${from} to ${to} (${detail})`);
  }
}

/** Validate and normalize { reasonCode, reason }. Throws REASON_CODE_REQUIRED / INVALID_REASON. */
function normalizeReason(reasonCode, reason) {
  const code = reasonCode == null ? '' : String(reasonCode).trim();
  if (code === '') {
    throw fail('REASON_CODE_REQUIRED', 'reason_code is required for every lifecycle transition');
  }
  if (!REASON_CODE_RE.test(code)) {
    throw fail('INVALID_REASON', 'reason_code must be 2-64 chars: a lowercase letter then [a-z0-9_.-]');
  }
  let text = reason == null ? null : String(reason).trim();
  if (text === '') text = null;
  if (text != null && text.length > REASON_MAX) {
    throw fail('INVALID_REASON', `reason must be at most ${REASON_MAX} characters`);
  }
  return { reasonCode: code, reason: text };
}

module.exports = {
  STATES,
  TRANSITIONS,
  isState,
  isTerminal,
  canTransition,
  assertTransition,
  normalizeReason,
};
