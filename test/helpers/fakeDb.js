// test/helpers/fakeDb.js
//
// In-memory stand-in for the mysql2 pool, covering exactly the statements the
// registrar issues. Unknown SQL throws, so an unexpected query fails the test
// rather than silently succeeding.
//
// Transactions are real: beginTransaction() snapshots state, rollback()
// restores it. `failOn(regex)` makes the next matching statement throw, to
// prove a change never commits without its audit row.
//
// Database-level guarantees (append-only triggers, terminal Revoked, no node
// deletion) are exercised against real MySQL in mysql-integration.test.js.

'use strict';

const { scheme } = require('../../src/services/registrarKeyService');

const norm = (sql) => sql.replace(/\s+/g, ' ').trim();
const clone = (v) => JSON.parse(JSON.stringify(v));

function createFakeDb() {
  let state = { owners: [], owner_aliases: [], nodes: [], audit_log: [], registrar_keys: [], seq: 0 };
  const statements = [];
  let pendingFailure = null;
  let unavailable = false;

  const ownerById = (id) => state.owners.find((o) => Number(o.owner_id) === Number(id));

  function run(rawSql, params = []) {
    const sql = norm(rawSql);
    statements.push({ sql, params });
    if (unavailable) {
      const e = new Error('connect ECONNREFUSED');
      e.code = 'ECONNREFUSED';
      throw e;
    }
    if (pendingFailure && pendingFailure.test(sql)) {
      pendingFailure = null;
      const e = new Error('injected failure');
      e.code = 'ER_INJECTED';
      throw e;
    }

    if (sql === 'SELECT 1') return [[{ 1: 1 }]];

    // ── owners / aliases (ownerService, registrarKeyService) ──
    let m;
    if ((m = /^SELECT owner_id(, owner_slug)? FROM owners WHERE owner_slug = \?( LIMIT 1)?$/.exec(sql))) {
      return [state.owners.filter((o) => o.owner_slug === params[0]).map(clone)];
    }
    if (/^SELECT owner_id FROM owner_aliases WHERE alias_slug = \? AND status = 'active'$/.test(sql)) {
      return [state.owner_aliases.filter((a) => a.alias_slug === params[0] && a.status === 'active').map(clone)];
    }
    if (/^SELECT owner_id, owner_slug(, display_name, status)? FROM owners WHERE owner_id = \?( LIMIT 1)?$/.test(sql)) {
      const o = ownerById(params[0]);
      return [o ? [clone(o)] : []];
    }

    // ── registrar_keys ──
    if (sql.startsWith('SELECT k.key_id, k.secret_hash, k.status, k.owner_id, o.owner_slug, o.status AS owner_status')) {
      const k = state.registrar_keys.find((r) => r.key_id === params[0]);
      if (!k) return [[]];
      const o = ownerById(k.owner_id);
      return [[{ ...clone(k), owner_slug: o.owner_slug, owner_status: o.status }]];
    }
    if (sql === 'UPDATE registrar_keys SET last_used_at = NOW() WHERE key_id = ?') {
      const k = state.registrar_keys.find((r) => r.key_id === params[0]);
      if (k) k.last_used_at = new Date().toISOString();
      return [{ affectedRows: k ? 1 : 0 }];
    }
    if (sql.startsWith('INSERT INTO registrar_keys')) {
      const [key_id, secret_hash, owner_id, label] = params;
      state.registrar_keys.push({ key_id, secret_hash, owner_id, label, status: 'active', last_used_at: null });
      return [{ affectedRows: 1 }];
    }
    if (sql === 'SELECT key_id, owner_id FROM registrar_keys WHERE key_id = ? LIMIT 1') {
      return [state.registrar_keys.filter((r) => r.key_id === params[0]).map(clone)];
    }
    if (sql.startsWith("UPDATE registrar_keys SET status = 'revoked'")) {
      const k = state.registrar_keys.find((r) => r.key_id === params[0] && r.status !== 'revoked');
      if (k) k.status = 'revoked';
      return [{ affectedRows: k ? 1 : 0 }];
    }

    // ── nodes ──
    if (sql === "INSERT INTO nodes (id, owner_id, state, created_at) VALUES (?, ?, 'Active', NOW())") {
      const [id, owner_id] = params;
      if (state.nodes.some((n) => n.id === id)) throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
      state.nodes.push({ id, owner_id, state: 'Active', state_reason: null, created_at: new Date().toISOString(), state_changed_at: null });
      return [{ affectedRows: 1 }];
    }
    if (sql === 'SELECT id, owner_id, state FROM nodes WHERE id = ? AND owner_id = ? FOR UPDATE') {
      return [state.nodes.filter((n) => n.id === params[0] && Number(n.owner_id) === Number(params[1])).map(clone)];
    }
    if (sql.startsWith('UPDATE nodes SET state = ?, state_reason = ?, state_changed_at = NOW() WHERE id = ? AND owner_id = ? AND state = ?')) {
      const [newState, reason, id, owner, prior] = params;
      const n = state.nodes.find((r) => r.id === id && Number(r.owner_id) === Number(owner) && r.state === prior);
      if (n) Object.assign(n, { state: newState, state_reason: reason, state_changed_at: new Date().toISOString() });
      return [{ affectedRows: n ? 1 : 0 }];
    }
    if (sql.startsWith('SELECT n.id,') && sql.includes('FROM nodes n JOIN owners o ON o.owner_id = n.owner_id')) {
      const ids = sql.includes('WHERE n.id IN') ? params : [params[0]];
      return [state.nodes.filter((n) => ids.includes(n.id)).map((n) => ({ ...clone(n), owner_slug: ownerById(n.owner_id).owner_slug }))];
    }

    // ── audit_log (insert + select only, as in production) ──
    if (sql.startsWith('INSERT INTO audit_log')) {
      const [id, node_id, event_type, event_payload, owner_id, actor_type, actor_ref, prior_state, new_state, reason_code, reason] = params;
      state.seq += 1;
      state.audit_log.push({
        seq: state.seq, id, node_id, event_type, event_payload, timestamp: new Date().toISOString(),
        owner_id, actor_type, actor_ref, prior_state, new_state, reason_code, reason,
      });
      return [{ affectedRows: 1 }];
    }
    if ((m = /^SELECT seq, event_type, .* FROM audit_log WHERE node_id = \? ORDER BY seq DESC LIMIT (\d+)$/.exec(sql))) {
      return [state.audit_log.filter((a) => a.node_id === params[0]).sort((a, b) => b.seq - a.seq).slice(0, Number(m[1])).map(clone)];
    }

    throw new Error(`fakeDb: unrecognized SQL: ${sql}`);
  }

  const exec = async (sql, params) => run(sql, params);

  const pool = {
    execute: exec,
    query: exec,
    async getConnection() {
      let snapshot = null;
      return {
        execute: exec,
        query: exec,
        async beginTransaction() { snapshot = clone(state); },
        async commit() { snapshot = null; },
        async rollback() { if (snapshot) state = snapshot; snapshot = null; },
        release() {},
      };
    },
    async end() {},
  };

  return {
    pool,
    statements,
    get state() { return state; },
    failOn(re) { pendingFailure = re; },
    setUnavailable(v) { unavailable = v; },
    addOwner(owner_id, owner_slug, status = 'active') {
      state.owners.push({ owner_id, owner_slug, display_name: owner_slug, status });
    },
    addAlias(alias_slug, owner_id) {
      state.owner_aliases.push({ alias_slug, owner_id, status: 'active' });
    },
    /** Create an active key for owner_id; returns the full credential. */
    addKey(owner_id, { status = 'active' } = {}) {
      const g = scheme.generate();
      state.registrar_keys.push({ key_id: g.keyId, secret_hash: g.secretHash, owner_id, label: null, status, last_used_at: null });
      return { credential: g.credential, keyId: g.keyId };
    },
  };
}

module.exports = { createFakeDb };
